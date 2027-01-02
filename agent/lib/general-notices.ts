// A clarification or material placement is itself a write. Reserve it before IO across the physical
// resolver, semantic route and webhook. The physical resolver may have no
// usable address book: never add invented bindings to it to deduplicate a send.
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "./data-dir.ts";
import { acquireLock, releaseLock, saveJsonAtomic } from "./json-store.ts";
import { positive, type Address } from "./topic-scope.ts";
import { z } from "zod";

const identity = z.object({
  update_id: z
    .number()
    .int()
    .nonnegative()
    .lt(2 ** 52),
  message: z.object({
    message_id: z.number().refine(positive),
    from: z.object({
      id: z.number().refine(positive),
      is_bot: z.literal(false),
    }),
    chat: z.object({
      id: z.number().refine(positive),
      type: z.literal("private"),
    }),
  }),
});
const ledger = z
  .array(z.tuple([z.number().refine(positive), identity.shape.update_id]))
  .max(2048);

export async function generalNotice(
  address: Address,
  update: unknown,
  reserve = true,
) {
  const parsed = identity.safeParse(update);
  if (!parsed.success) return false;
  const { message, update_id } = parsed.data;
  if (
    message.from.id !== message.chat.id ||
    String(message.chat.id) !== address.chatId
  )
    return false;
  const dir = join(dataDir(), "private-topics");
  const file = join(dir, `${address.botId}-${address.chatId}.notices.json`);
  const lock = file + ".lock";
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const held = await acquireLock(lock);
  try {
    // A damaged record must remain a stop, never an empty ledger on retry.
    const raw = await readFile(file, "utf8").catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return "[]";
        throw err;
      },
    );
    const seen = ledger.parse(JSON.parse(raw));
    if (seen.some(([id, u]) => id === message.message_id || u === update_id))
      return false;
    if (reserve) {
      seen.push([message.message_id, update_id]);
      await saveJsonAtomic(file, seen.slice(-2048), { mode: 0o600 });
    }
    return true;
  } finally {
    releaseLock(lock, held);
  }
}
