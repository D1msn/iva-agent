import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { dataDir } from "./data-dir.ts";
import { acquireLock, releaseLock, saveJsonAtomic } from "./json-store.ts";
import {
  type Address,
  positive,
  revision,
  named,
} from "./private-topic-book.ts";
import { handoffNote } from "./topic-request.ts";

// One slot per *address*, outside the routing index. Only an acknowledged
// Telegram post carries data; consumption leaves just a replay fence.
const request = z.number().refine(revision);
const slot = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ready"),
    request,
    post: z.number().refine(positive),
    note: handoffNote,
  }),
  z.strictObject({
    status: z.enum(["uncertain", "rejected", "consumed"]),
    request,
  }),
]);
type Slot = z.infer<typeof slot>;
async function update<T>(
  address: Address,
  id: number,
  mutate: (old?: Slot) => { save?: Slot; result: T },
  readOnlyIfAbsent = false,
) {
  if (!named(id)) throw new Error("Invalid target");
  const dir = join(dataDir(), "private-topics", "handoff");
  const file = join(dir, `${address.botId}-${address.chatId}-${id}.json`);
  if (readOnlyIfAbsent && !existsSync(file)) return mutate().result;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = file + ".lock";
  const held = await acquireLock(lock);
  try {
    const raw = await readFile(file, "utf8").catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      },
    );
    const { save, result } = mutate(
      raw === null ? undefined : slot.parse(JSON.parse(raw)),
    );
    if (save) await saveJsonAtomic(file, slot.parse(save), { mode: 0o600 });
    return result;
  } finally {
    releaseLock(lock, held);
  }
}
export function reserveNote(
  address: Address,
  id: number,
  request: number,
  replay: boolean,
) {
  return update<"send" | "conflict" | Slot["status"]>(address, id, (old) => {
    if (old?.request === request) return { result: old.status };
    if (replay) return { result: "uncertain" };
    if (old && (old.request > request || old.status === "ready"))
      return { result: "conflict" };
    return { save: { request, status: "uncertain" }, result: "send" };
  });
}
export function settleNote(address: Address, id: number, save: Slot) {
  return update(address, id, (old) => {
    if (old?.status !== "uncertain" || old.request !== save.request)
      throw new Error("Reservation lost");
    return { save, result: undefined };
  });
}
export function consumeNote(
  address: Address,
  id: number,
  message: number,
  projectEvent = 0,
) {
  return update(
    address,
    id,
    (old) => {
      if (
        old?.status !== "ready" ||
        message <= old.post ||
        message <= old.request
      )
        return { result: undefined };
      return {
        save: { request: old.request, status: "consumed" },
        result: projectEvent > old.request ? undefined : old.note,
      };
    },
    true,
  );
}
