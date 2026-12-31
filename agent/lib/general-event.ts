// Both sides of the Bridge must recognize exactly the same fresh original.
import { isRecord, isSafeInteger } from "../../packages/guards/index.ts";
import {
  positive,
  scope,
  type Address,
  type Bot,
} from "./private-topic-book.ts";
import { deletionTarget, digestValue, topicSource } from "./topic-request.ts";
import { generalText } from "./private-topics.ts";

export const MAX_AGE = 300;
const digest = (value: unknown) => digestValue(JSON.stringify(value));
type Raw = Record<string, unknown>;
export type Event = {
  address: Address;
  id: number;
  update: number;
  date: number;
  text: string;
  fingerprint: string;
};

// Called after physical topic resolution, never on a reply or on a synthetic
// envelope. Also used to recheck the *same* body at authenticated acceptance.
export function eventOf(
  update: Raw,
  bot: Bot | null,
  env: NodeJS.ProcessEnv,
): Event | undefined {
  const msg = update.message;
  if (!isRecord(msg) || !isRecord(msg.chat) || !isRecord(msg.from)) return;
  const address = scope(bot, msg.chat.id, env);
  if (!address) return;
  const text = generalText(msg);
  // Formatting is not a principal. Validate the original envelope through the
  // same strict provenance gate, without granting formatted text tool rights.
  const body = { ...msg, text };
  for (const field of [
    "entities",
    "link_preview_options",
    "rich_message",
    "effect_id",
  ])
    Reflect.deleteProperty(body, field);
  if (
    !isSafeInteger(update.update_id) ||
    update.update_id < 0 ||
    update.update_id >= 2 ** 52 ||
    !Object.keys(update).every((k) => k === "message" || k === "update_id") ||
    !positive(msg.message_id) ||
    !positive(msg.date) ||
    msg.message_thread_id !== undefined ||
    msg.reply_to_message !== undefined ||
    msg.has_protected_content !== undefined ||
    !text ||
    !topicSource(body, address.botId) ||
    text.trimStart().startsWith("/") ||
    deletionTarget(text)
  )
    return;
  const { message_id: id, date } = msg;
  return {
    address,
    id,
    update: update.update_id,
    date,
    text,
    fingerprint: digest([
      address.botId,
      address.chatId,
      update.update_id,
      id,
      date,
      text,
      msg.entities,
      msg.is_topic_message,
      ...([msg.link_preview_options, msg.rich_message, msg.effect_id].some(
        (v) => v !== undefined,
      )
        ? [msg.link_preview_options, msg.rich_message, msg.effect_id, msg.text]
        : []),
    ]),
  };
}
export function fresh(event: Event) {
  const age = Math.floor(Date.now() / 1000) - event.date;
  return age >= -15 && age <= MAX_AGE;
}
