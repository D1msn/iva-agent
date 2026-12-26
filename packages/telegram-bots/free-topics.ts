import { isRecord, isSafeInteger } from "../guards/index.ts";
import { forumAnchor, mentionTokens, telegramCommand } from "./address.ts";
import { TELEGRAM_PEER_BOT_FROM_FIELD } from "./index.ts";

type Raw = Record<string, unknown>;
type Topic = number | "general";
const positive = (id: unknown): id is number => isSafeInteger(id) && id > 0;

// Parse the whole setting before matching. Never silently drop a malformed
// exclusion, or let a second rule for the same chat override the first one.
function includesTopic(config: string, chatId: number, topic: Topic) {
  const seen = new Set<number>();
  let selected = false;
  for (const entry of config.split(";")) {
    const [chat, mode, list, extra] = entry.trim().split(":");
    const id = Number(chat);
    if (
      !/^-[1-9]\d*$/u.test(chat) ||
      !isSafeInteger(id) ||
      seen.has(id) ||
      (mode !== "allow" && mode !== "deny") ||
      !list ||
      extra !== undefined
    )
      return false;
    seen.add(id);
    const topics = list.split(",");
    if (
      topics.some(
        (t) =>
          t !== "general" && (!/^[1-9]\d*$/u.test(t) || !positive(Number(t))),
      )
    )
      return false;
    if (id === chatId) {
      const listed = topics.includes(String(topic));
      selected = mode === "allow" ? listed : !listed;
    }
  }
  return selected;
}

// A forum post can look like a reply to the topic creation service message,
// even if a bot created the topic. Real replies retain their original audience.
function topicOf(message: Raw): Topic | undefined {
  const chat = message.chat;
  if (!isRecord(chat) || chat.type !== "supergroup" || chat.is_forum !== true)
    return;
  const thread = message.message_thread_id;
  if (message.reply_to_message !== undefined) return forumAnchor(message);
  if (thread === undefined) return "general";
  return positive(thread) ? thread : undefined;
}

// This is an address, NOT authorization. Require ordinary human text
// throughout the batch; no implicit assignment of a quote, forward or button.
export function freeTopicFor(
  message: Raw,
  userId: string | undefined,
): Topic | undefined {
  const config = process.env.TELEGRAM_FREE_TOPICS;
  if (
    !config ||
    !userId ||
    !isRecord(message.chat) ||
    !isSafeInteger(message.chat.id)
  )
    return;
  const chatId = message.chat.id;
  const topic = topicOf(message);
  if (topic === undefined || !includesTopic(config, chatId, topic)) return;
  const eligible = (part: unknown) =>
    isRecord(part) &&
    isRecord(part.chat) &&
    part.chat.id === chatId &&
    topicOf(part) === topic &&
    isRecord(part.from) &&
    part.from.is_bot === false &&
    positive(part.from.id) &&
    String(part.from.id) === userId &&
    part.sender_chat === undefined &&
    part.via_bot === undefined &&
    part[TELEGRAM_PEER_BOT_FROM_FIELD] === undefined &&
    part.iva_button_tap === undefined &&
    part.forward_origin === undefined &&
    part.forward_from === undefined &&
    part.forward_from_chat === undefined &&
    part.external_reply === undefined &&
    part.is_automatic_forward !== true &&
    typeof part.text === "string" &&
    part.text.trim().length > 0 &&
    !telegramCommand(part) &&
    !mentionTokens(part).length;
  if (!eligible(message)) return;
  const parts = message.iva_parts;
  if (
    parts !== undefined &&
    (!Array.isArray(parts) || !parts.length || !parts.every(eligible))
  )
    return;
  return topic;
}
