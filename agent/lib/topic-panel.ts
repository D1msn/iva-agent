// Local authenticated Mini App RPC. No Telegram updates, user prompts or chat grants.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import { resolveTelegramBot } from "../../packages/telegram-bots/index.ts";
import { dataDir } from "./data-dir.ts";
import {
  edit,
  named,
  scope,
  topicsRelease,
  type Book,
} from "./private-topic-book.ts";
import { active } from "./topic-records.ts";
import {
  api,
  conflict,
  manage,
  uncertain,
  type Receiver,
} from "./topic-api.ts";
import { topicInput } from "./topic-request.ts";
import { icons, mutate } from "./topics-tool.ts";

const packet = z.strictObject({
  release: z.literal(topicsRelease),
  bot: z.string(),
  owner: z.string(),
  nonce: z.string().regex(/^[a-f0-9]{32}$/u),
  expires: z.number().int(),
  snapshot: z.string().regex(/^[a-f0-9]{64}$/u),
  source: z.number().int().refine(named).optional(),
  // This global setting is available only through the signed owner UI.
  input: z.union([
    topicInput,
    z.strictObject({ action: z.literal("sidebar"), enabled: z.boolean() }),
  ]),
});
const invalid = { ok: false, status: "invalid" } as const;
function addressed(
  book: Book,
  v: z.infer<typeof packet>["input"],
  source?: number,
) {
  if (v.action === "copy" || v.action === "forward") {
    if (
      !source ||
      !active(book, source) ||
      source === v.id ||
      !v.messages?.every((n) => book.messages[n] === source) ||
      v.album !== undefined
    )
      return false;
  } else if (source !== undefined) return false;
  switch (v.action) {
    case "create":
    case "sidebar":
    case "icons":
      return true;
    case "restore":
      return !!book.labels?.[v.id!]?.archived && !book.removed?.[v.id!];
    case "rename":
      return v.items?.length === 1 && active(book, v.items[0].id);
    case "edit":
    case "pin":
    case "unpin":
      if (!v.messages) return false;
      return active(book, v.id!);
    case "copy":
    case "forward":
    case "profile":
    case "send":
    case "handoff":
    case "file":
    case "delete":
    case "bind":
    case "icon":
    case "archive":
      return active(book, v.id!);
    default:
      return false;
  }
}
// Reserve a catalogue revision between real Telegram events. Never bind it as
// a post or advance latestOwner. Stop if no representable revision remains.
function reserve(b: Book, p: z.infer<typeof packet>) {
  const hash = createHash("sha256")
    .update(JSON.stringify(b, null, 2))
    .digest("hex");
  if (
    b.topicsRelease !== topicsRelease ||
    hash !== p.snapshot ||
    !addressed(b, p.input, p.source)
  )
    return;
  const used = b.panel?.used ?? {};
  if (used[p.nonce]) return;
  for (const [key, expiry] of Object.entries(used))
    if (expiry <= Date.now()) delete used[key];
  if (Object.keys(used).length >= 256) return;
  let high = Math.max(
    b.panel?.clock ?? 0,
    b.latestOwner ?? 0,
    ...Object.keys(b.messages).map(Number),
    ...Object.keys(b.writes ?? {}).map(Number),
  );
  for (const row of Object.values(b.labels ?? {}))
    high = Math.max(
      high,
      row.event ?? 0,
      row.iconEvent ?? 0,
      row.profileEvent ?? 0,
      row.archiveEvent ?? 0,
      row.closeEvent ?? 0,
      row.projectEvent ?? 0,
      row.sendAttempt?.request ?? 0,
      row.renameAttempt?.request ?? 0,
      row.iconAttempt?.request ?? 0,
    );
  const clock = high + 1 / 65536;
  if (!(clock > high) || Math.floor(clock) !== Math.floor(high)) return;
  used[p.nonce] = p.expires;
  b.panel = { clock, used };
  delete b.deletion;
  return clock;
}
export async function panelRequest(
  line: string,
  env = process.env,
  fetchImpl: typeof fetch = fetch,
) {
  const bot = resolveTelegramBot(null, env);
  const address = scope(bot, ownerChat(env), env);
  if (
    !bot ||
    !address ||
    !/^([a-f0-9]{64}) /u.test(line) ||
    line.length > 65536
  )
    return invalid;
  const raw = line.slice(65);
  const mac = createHmac("sha256", bot.token)
    .update("iva-topic-panel/v1\n")
    .update(raw)
    .digest();
  if (!timingSafeEqual(mac, Buffer.from(line.slice(0, 64), "hex")))
    return invalid;
  const parsed = packet.safeParse(JSON.parse(raw));
  if (!parsed.success) return invalid;
  const p = parsed.data;
  const live = () => p.expires > Date.now() && p.expires <= Date.now() + 120000;
  if (!live() || p.bot !== address.botId || p.owner !== address.chatId)
    return invalid;
  return manage(address, async () => {
    if (!live()) return conflict;
    const input = p.input;
    const guarded: typeof fetch = (url, init) => {
      if (!live()) throw new Error("expired");
      return fetchImpl(url, init);
    };
    const r: Receiver = {
      bot,
      address,
      revision: 0,
      panel: true,
      fetchImpl: guarded,
    };
    if (input.action === "icons") return icons(r);
    const revision = await edit(address, (b) =>
      b.panel?.used[p.nonce] ? "duplicate" : live() ? reserve(b, p) : undefined,
    );
    if (revision === "duplicate") return conflict;
    if (!revision || !live()) return { ok: false, status: "stale" } as const;
    if (input.action === "sidebar") {
      const res = await api(r, "setMySettings", {
        has_topic_sidebar: input.enabled,
      });
      if (!res.ok) return res;
      return res.result === true
        ? { ok: true, scope: "all_private_chats", enabled: input.enabled }
        : uncertain;
    }
    const result = await mutate(
      { ...r, revision, live, replay: false },
      input,
      input.action === "delete" ? String(input.id) : undefined,
    );
    if ("results" in result) return result.results[0] ?? uncertain;
    return result;
  });
}
// Start only under the bridge's exclusive process lease, never on import.
export async function startTopicPanel(
  env = process.env,
  fetchImpl: typeof fetch = fetch,
) {
  const address = scope(resolveTelegramBot(null, env), ownerChat(env), env);
  if (!address) return;
  const dir = join(dataDir(), "private-topics");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${address.botId}-${address.chatId}.sock`);
  const old = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (old) {
    if (!old.isSocket()) throw new Error("invalid socket");
    await unlink(path);
  }
  const server = createServer((socket) => {
    let line = "",
      done = false;
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.on("data", (part: string) => {
      if (done) return;
      line += part;
      if (line.length > 65536) {
        socket.destroy();
        return;
      }
      if (!line.endsWith("\n")) return;
      done = true;
      socket.setTimeout(75000);
      socket.pause();
      void panelRequest(line.slice(0, -1), env, fetchImpl)
        .catch(() => uncertain)
        .then((result) => {
          const body = JSON.stringify(result);
          const proof = createHmac(
            "sha256",
            resolveTelegramBot(null, env)!.token,
          )
            .update("iva-topic-result/v1\n" + line.slice(0, 64) + "\n" + body)
            .digest("hex");
          socket.end(proof + " " + body + "\n");
        });
    });
  });
  server.on("error", () => console.warn("Topics panel unavailable"));
  server.listen(path);
  server.unref();
  return server;
}
