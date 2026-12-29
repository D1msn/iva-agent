import { constants, type Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import {
  isSecretValue,
  secretEntriesFromEnv,
} from "../../packages/secret-redaction/index.ts";
import {
  allTelegramBotTokens,
  liveTelegramEnv,
} from "../../packages/telegram-bots/index.ts";
import secretKeyInventory from "../skills/security-defense/outbound-sensitive-keys.json" with { type: "json" };
import { vaultDirErrorText } from "./vault-error.ts";
import {
  resolveVaultToolPath,
  resolveVaultToolRoot,
} from "./vault-file-search.ts";
// Предел Bot API на sendDocument.
export const MAX_BYTES = 50 * 1024 * 1024;
export type SendFileFailure = { readonly ok: false; readonly error: string };
export type Readable = {
  readonly name: string;
  readonly data: Buffer<ArrayBuffer>;
};

const fail = (error: string): SendFileFailure => ({ ok: false, error });

const OUTSIDE =
  "отправлять можно только файлы из Vault и временного каталога: положи файл в " +
  "vault/attachments/<дата>/ и вызови send_file ещё раз";

// Во временном каталоге лежат копии .env установщика и мастера и system.md Claude CLI:
// такие имена не уходят, где бы ни лежали.
const SECRET_PART = /^(?:\.env|iva-env|iva-config-|iva-claude-)/;

function carriesSecret(file: string): boolean {
  return file
    .split(sep)
    .some((part) => part !== ".env.example" && SECRET_PART.test(part));
}

// Exact installation values in either byte encoding, regardless of the file's encoding or suffix.
// Overlap retains a value crossing a chunk boundary; each chunk yields to cancellation and the loop.
export async function secretInFile(
  data: Buffer,
  signal?: AbortSignal,
): Promise<string | null> {
  const liveEnv = liveTelegramEnv(process.env);
  const entries = [
    ...secretEntriesFromEnv(liveEnv, secretKeyInventory),
    ...allTelegramBotTokens(liveEnv)
      .filter(isSecretValue)
      .map((value) => ({ name: "TELEGRAM_COLLEAGUE_BOT_TOKENS", value })),
  ];
  const needles = entries.flatMap(({ name, value }) =>
    ["utf8", "utf16le"].map((encoding) => ({
      name,
      bytes: Buffer.from(value, encoding as BufferEncoding),
    })),
  );
  const overlap = Math.max(0, ...needles.map(({ bytes }) => bytes.length - 1));
  const chunkBytes = 64 * 1024;
  for (let start = 0; start < data.length; start += chunkBytes) {
    if (signal?.aborted) throw new Error("отправка отменена");
    const chunk = data.subarray(
      Math.max(0, start - overlap),
      start + chunkBytes,
    );
    for (const { name, bytes } of needles)
      if (chunk.includes(bytes)) return name;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return null;
}

function inside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// Корни и как заданы, и после симлинков: несуществующий путь судим по записи, чтобы
// отказ «не найден» не выдавал, есть ли файл снаружи.
async function allowedRoots(): Promise<string[]> {
  const roots: string[] = [];
  for (const dir of [resolveVaultToolRoot(), tmpdir()]) {
    // Нет каталога — нет и файлов в нём: остаётся корень как задан.
    const real = await realpath(dir).catch(() => null);
    roots.push(dir, ...(real === null ? [] : [real]));
  }
  return roots;
}

// Что не уходит даже из разрешённого каталога: не файл, жёсткая ссылка, сверх предела.
function refuseFile(
  info: Stats,
  path: string,
  maxBytes: number,
): SendFileFailure | null {
  if (info.isDirectory())
    return fail(`${path} - это каталог, а не файл; укажи файл`);
  if (!info.isFile()) return fail(`${path} - не обычный файл`);
  // Жёсткая ссылка - тот же файл под другим именем: .env, связанный в Vault, не уходит.
  if (info.nlink > 1)
    return fail(
      `${path} - жёсткая ссылка на другой файл; скопируй его в vault/attachments/<дата>/`,
    );
  if (info.size > maxBytes)
    return fail(
      `файл ${info.size} байт больше предела Telegram в 50 МБ; сожми или разбей его`,
    );
  return null;
}

export async function readAllowed(
  path: string,
  maxBytes: number,
  exactPath?: string,
): Promise<Readable | SendFileFailure> {
  let resolved: string;
  try {
    resolved = resolveVaultToolPath(path);
  } catch (error) {
    const text = vaultDirErrorText(error);
    if (text !== null) return fail(text);
    throw error;
  }
  const roots = await allowedRoots();
  let real: string;
  try {
    real = await realpath(resolved);
  } catch {
    return fail(
      roots.some((root) => inside(root, resolved))
        ? `файл не найден: ${path}`
        : OUTSIDE,
    );
  }
  // Реальный путь без симлинков лежит под корнем, только если корень сам без них:
  // симлинк из Vault наружу не проходит.
  if (!roots.some((root) => inside(root, real)) || carriesSecret(real))
    return fail(OUTSIDE);
  if (exactPath !== undefined && real !== exactPath) return fail(OUTSIDE);
  const initial = await stat(real);
  const refusal = refuseFile(initial, path, maxBytes);
  if (refusal !== null) return refusal;
  const handle = await open(
    real,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (
      info.dev !== initial.dev ||
      info.ino !== initial.ino ||
      refuseFile(info, path, maxBytes) ||
      (exactPath !== undefined && (await realpath(real)) !== exactPath)
    )
      return fail(OUTSIDE);
    const data = await handle.readFile();
    if (data.length !== info.size || data.length > maxBytes)
      return fail(OUTSIDE);
    return { name: basename(real), data };
  } finally {
    await handle.close();
  }
}
