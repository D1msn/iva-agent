// ba0e87db joined consecutive text updates across audiences. Its ledger
// remembers only the last id; that id by itself proves nothing about the head.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../packages/guards/index.ts";
import {
  botIdFromUpdate,
  resolveTelegramBot,
  liveTelegramEnv,
} from "../../packages/telegram-bots/index.ts";
import { contentKeyNames } from "#lib/telegram-parts.ts";
import { readTrace } from "../lib/turn-failures.ts";
import {
  COLLECT_MAX_CHARS,
  COLLECT_MAX_PARTS,
  deliveredAlone,
  collectorKeyFor,
} from "../lib/telegram-collect.ts";
import type { TelegramQueueItem } from "../lib/telegram-queue.ts";
import { chatKey } from "./offset.ts";
import { DATA_DIR } from "./config.ts";

// Upgrade only: require BOTH the bot's durable completion and the old Channel's
// exact carrier and context, recorded since enqueue. Never guess from id order,
// message lengths or the current end of the queue. Missing evidence => replay.
export function completedLegacyPrefix(
  key: string,
  items: readonly TelegramQueueItem[],
  boundary: number,
): number {
  const head = items[0]?.update;
  const first = head?.message;
  if (
    !head ||
    !first?.text ||
    !first.from?.id ||
    first.from?.is_bot ||
    !first.message_id ||
    (first.chat?.type !== "group" && first.chat?.type !== "supergroup") ||
    boundary >= items.length ||
    boundary >= COLLECT_MAX_PARTS ||
    items[0].addressed === true
  )
    return 0;
  const batch = [];
  let chars = 0;
  let since = 0;
  for (const item of items.slice(0, COLLECT_MAX_PARTS)) {
    const u = item.update;
    const msg = u?.message;
    if (
      !u ||
      typeof msg?.text !== "string" ||
      !msg.text.trim() ||
      msg.chat?.type !== first.chat.type ||
      contentKeyNames([msg]).length > 0 ||
      msg.forward_origin ||
      msg.iva_buffered ||
      msg.caption ||
      item.updateId >= 2 ** 52 ||
      !msg.message_id ||
      msg.iva_parts ||
      msg.from?.is_bot ||
      item.addressed === true ||
      typeof item.enqueuedAt !== "number" ||
      item.resetFence !== items[0].resetFence ||
      chatKey(u) !== key ||
      collectorKeyFor(u) !== collectorKeyFor(head) ||
      deliveredAlone(u) ||
      (chars += msg.text.length) > COLLECT_MAX_CHARS
    )
      break;
    since = Math.max(since, item.enqueuedAt);
    batch.push({
      id: item.updateId,
      messageId: msg.message_id,
      text: msg.text,
      since,
    });
  }
  if (batch.length <= boundary) return 0;
  const id = botIdFromUpdate(head);
  const bot = resolveTelegramBot(id, liveTelegramEnv(process.env));
  if (!bot?.botId) return 0;
  try {
    const file = join(
      DATA_DIR,
      id ? `completed-updates.${id}.json` : "completed-updates.json",
    );
    const ledger: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      !isRecord(ledger) ||
      ledger.botId !== bot.botId ||
      !Array.isArray(ledger.updates)
    )
      return 0;
    const completed = new Set<unknown>(ledger.updates);
    const end = batch.findIndex((item) => completed.has(item.id));
    if (end < boundary) return 0;
    const prefix = batch.slice(0, end + 1);
    const last = prefix[end];
    const chatId = first.chat.id;
    const turn = `tg:${chatId}:${first.message_id}`;
    const { lines, unreadable } = readTrace(DATA_DIR, 2, 1024 * 1024);
    if (unreadable) return 0;
    const tailTurns = new Set(
      prefix.slice(1).map((item) => `tg:${chatId}:${item.messageId}`),
    );
    let received = false;
    let matched = false;
    for (const line of lines) {
      if (
        line.kind !== "inbound" ||
        line.source !== "telegram" ||
        !isRecord(line.data) ||
        Date.parse(String(line.ts)) < last.since
      )
        continue;
      const data = line.data;
      if (
        line.name === "accepted" &&
        data.chatKey === key &&
        typeof line.turn === "string" &&
        tailTurns.has(line.turn)
      )
        return 0;
      if (line.turn !== turn) continue;
      if (line.name === "received")
        received =
          data.chatId === String(chatId) &&
          data.messageId === String(first.message_id) &&
          data.text === first.text &&
          data.userId === String(first.from?.id) &&
          data.textChars === first.text.length;
      if (line.name !== "accepted" || data.chatKey !== key) continue;
      if (!received || matched) return 0;
      const context = data.context;
      if (
        !Array.isArray(context) ||
        data.parts !== context.length ||
        !Array.isArray(data.partChars) ||
        data.partChars.length !== context.length ||
        // Beta sometimes prepended a single discussion notice. Do not
        // accept a matching suffix of an unrelated, longer context.
        !(
          context.length === end ||
          (context.length === end + 1 &&
            typeof context[0] === "string" &&
            /^\[(?:Group message without @mention\.|Сообщение в группе без @упоминания\.)/u.test(
              context[0],
            ))
        )
      )
        return 0;
      const parts = context.slice(-end);
      const sizes = data.partChars.slice(-end);
      matched = parts.every(
        (text, i) =>
          text === prefix[i + 1].text.trim() &&
          sizes[i] === prefix[i + 1].text.trim().length,
      );
      if (!matched) return 0;
    }
    return matched ? prefix.length : 0;
  } catch {
    return 0;
  }
}
