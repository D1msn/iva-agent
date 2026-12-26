// Telegram addressing, independent of credentials and transport. All offsets are
// UTF-16 (Bot API and JS). Never scan a quote, attachment or callback payload.
import { isRecord, isSafeInteger } from "../guards/index.ts";

export type BotIdentity = {
  botId: string | null;
  username?: string;
  isPrimary: boolean;
};

type Raw = Record<string, unknown>;
const normalized = (name: string | undefined) =>
  name?.replace(/^@/u, "").toLowerCase();
const numericId = (id: unknown) =>
  (typeof id === "string" || isSafeInteger(id)) &&
  /^[1-9]\d*$/u.test(String(id))
    ? String(id)
    : null;

// A forum's creation event identifies the topic, never the recipient.
// This must work for all bot tokens and for stop/resume before admission.
export function forumAnchor(message: Raw): number | undefined {
  const { chat, reply_to_message: reply } = message;
  if (
    !isRecord(chat) ||
    chat.type !== "supergroup" ||
    chat.is_forum !== true ||
    !isRecord(reply) ||
    !isRecord(reply.forum_topic_created) ||
    !isSafeInteger(reply.message_id) ||
    reply.message_id <= 0 ||
    (reply.chat !== undefined &&
      (!isRecord(reply.chat) || reply.chat.id !== chat.id)) ||
    (message.message_thread_id !== undefined &&
      message.message_thread_id !== reply.message_id)
  )
    return;
  return reply.message_id;
}

export function replyBotId(message: Raw): string | null {
  if (forumAnchor(message) !== undefined) return null;
  const reply = message.reply_to_message;
  if (!isRecord(reply) || !isRecord(reply.from) || reply.from.is_bot !== true)
    return null;
  return numericId(reply.from.id);
}

// Inline callbacks have no message. An inaccessible message may omit the author;
// the receiving poll loop remains authoritative, never a username or callback.data.
export function foreignButton(author: unknown, receiverId: string | null) {
  return (
    isRecord(author) &&
    (author.is_bot === false ||
      !receiverId ||
      numericId(author.id) !== receiverId)
  );
}

const excluded = new Set([
  "pre",
  "code",
  "blockquote",
  "expandable_blockquote",
  "pullquote",
]);

// Read visible rich text, not the Markdown rendering (which also contains
// quotes, code, link destinations and injected punctuation). Keep a non-space
// boundary for excluded content: deleting it could manufacture a leading slash.
function richAddressText(value: unknown): string | null {
  const out: string[] = [];
  let budget = 50_000;
  let chars = 0;
  function visit(node: unknown, depth: number) {
    if (--budget < 0 || depth > 64 || chars > 400_000) {
      budget = -1;
      return;
    }
    if (typeof node === "string") {
      chars += node.length;
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) {
        visit(child, depth + 1);
        if (budget < 0) break;
      }
      return;
    }
    if (!isRecord(node)) return;
    const type = node.type;
    if (
      typeof type === "string" &&
      (excluded.has(type) ||
        type === "buttons" ||
        type === "custom_emoji" ||
        type === "mathematical_expression" ||
        type === "url")
    ) {
      out.push("\uFFFC");
      return;
    }
    if (
      type === "mention" &&
      typeof node.username === "string" &&
      /^@?\w{1,32}$/u.test(node.username)
    ) {
      const handle = `@${normalized(node.username)}`;
      chars += handle.length;
      out.push(handle);
      return;
    }
    // A visible leaf without text (including future Bot API types) is not
    // transparent: neither 🎁/new nor /ne🎁w is a control command.
    if (node.text !== undefined) visit(node.text, depth + 1);
    else if (node.blocks === undefined) out.push("\uFFFC");
    // Only the body can carry commands. Captions are mention-only, just
    // like a plain caption. Never descend into media or callback payloads.
    for (const key of ["summary", "blocks", "items", "cells", "caption"]) {
      if (node[key] === undefined) continue;
      if (key !== "blocks") out.push("\uFFFC");
      visit(node[key], depth + 1);
    }
    if (type === "paragraph" || type === "heading" || type === "footer")
      out.push("\n");
  }
  visit(value, 0);
  return budget < 0 || chars > 400_000 ? null : out.join("");
}

function addressText(message: Raw) {
  if (typeof message.text === "string" && message.text.trim())
    return { value: message.text, entities: message.entities };
  if (typeof message.caption === "string" && message.caption.trim())
    return {
      value: message.caption,
      entities: message.caption_entities,
      caption: true,
    };
  const rich =
    message.rich_message === undefined
      ? ""
      : richAddressText(message.rich_message);
  return { value: rich ?? "", entities: undefined, uncertain: rich === null };
}

// Telegram permits nested entities in a blockquote. An inner mention or
// bot_command is not an address, even when its own UTF-16 range is valid.
function visibleEntities(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const entities: unknown[] = value;
  const hidden = entities.flatMap((e) =>
    isRecord(e) &&
    typeof e.type === "string" &&
    excluded.has(e.type) &&
    isSafeInteger(e.offset) &&
    isSafeInteger(e.length)
      ? [{ start: e.offset, end: e.offset + e.length }]
      : [],
  );
  if (!hidden.length) return entities;
  return entities.filter((e) => {
    if (!isRecord(e) || !isSafeInteger(e.offset) || !isSafeInteger(e.length))
      return false;
    const start = e.offset;
    const end = start + e.length;
    return !hidden.some((h) => start < h.end && h.start < end);
  });
}

export function mentionTokens(message: Raw): string[] {
  if (message.iva_button_tap === true) return [];
  const source = addressText(message);
  const value = source.value;
  const entities = visibleEntities(source.entities);
  if (entities !== undefined && !Array.isArray(entities)) return [];
  const tokens = new Set<string>();
  const ranges = new Set<string>();
  if (Array.isArray(entities)) {
    for (const e of entities) {
      if (
        !isRecord(e) ||
        !isSafeInteger(e.offset) ||
        !isSafeInteger(e.length) ||
        e.offset < 0 ||
        e.length <= 0 ||
        e.offset + e.length > value.length
      )
        continue;
      if (e.type === "mention") ranges.add(`${e.offset}:${e.length}`);
      if (e.type === "text_mention" && isRecord(e.user)) {
        const id = numericId(e.user.id);
        if (id) tokens.add(id);
      }
    }
  }
  for (const m of value.matchAll(
    /(?<![\p{L}\p{N}_@])@[a-zA-Z0-9_]{1,32}(?![\p{L}\p{N}_])/gu,
  )) {
    // An explicitly empty list carries no metadata. Never use the filtered
    // list for this test: a blockquote full of mentions also filters to [].
    if (
      entities === undefined ||
      (Array.isArray(source.entities) && !source.entities.length) ||
      ranges.has(`${m.index}:${m[0].length}`)
    )
      tokens.add(m[0].toLowerCase());
  }
  return [...tokens].sort();
}

export const OUT_OF_BAND_COMMANDS = [
  "/menu",
  "/help",
  "/start",
  "/stop",
  "/usage",
  "/restart",
  "/new",
  "/compact",
  "/update",
  "/model",
  "/think",
] as const;

export function telegramCommand(message: Raw) {
  if (
    message.forward_origin !== undefined ||
    message.forward_from !== undefined ||
    message.forward_from_chat !== undefined
  )
    return null;
  const source = addressText(message);
  if (source.caption) return null;
  const text = source.value.trimStart();
  const offset = source.value.length - text.length;
  const match = /^(\/[A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?=\s|$)/u.exec(text);
  if (!match) return null;
  const entities = visibleEntities(source.entities);
  if (
    entities !== undefined &&
    !(Array.isArray(source.entities) && source.entities.length === 0) &&
    !(
      Array.isArray(entities) &&
      entities.some(
        (e: unknown) =>
          isRecord(e) &&
          e.type === "bot_command" &&
          e.offset === offset &&
          e.length === match[0].length,
      )
    )
  )
    return null;
  const name = match[1].toLowerCase();
  // Model-written private buttons keep their existing local /task, /tasks,
  // /digest shortcuts. Their text never invokes a Bridge control or another bot.
  if (
    message.iva_button_tap === true &&
    (match[2] || !["/task", "/tasks", "/digest"].includes(name))
  )
    return null;
  return {
    name,
    token: match[0],
    target: match[2]?.toLowerCase(),
    control: (OUT_OF_BAND_COMMANDS as readonly string[]).includes(name),
  };
}

// Slash commands are never shared discussion. An explicit, contradictory bot
// reply on a control must not change either bot's state.
export function ownsCommand(
  message: Raw,
  receiver: BotIdentity,
  command: NonNullable<ReturnType<typeof telegramCommand>>,
) {
  const reply = replyBotId(message);
  if (command.target)
    return (
      command.target === normalized(receiver.username) &&
      (!command.control || !reply || reply === receiver.botId)
    );
  if (isRecord(message.chat) && message.chat.type === "private") return true;
  return reply ? reply === receiver.botId : receiver.isPrimary;
}

// Do not treat an incomplete rich projection as an unambiguous answer.
export function canUseBotReply(
  message: Raw,
  address: { replyToSelf: boolean; role: TurnRole },
) {
  return (
    address.replyToSelf &&
    ((isRecord(message.chat) && message.chat.type === "private") ||
      (address.role === "executor" && !addressText(message).uncertain))
  );
}

export type TurnRole = "executor" | "observer" | "discussion";

export function resolveAddress(
  parts: readonly Raw[],
  receiver: BotIdentity,
  team: readonly BotIdentity[],
) {
  const tokens = new Set(parts.flatMap(mentionTokens));
  const mentioned = (bot: BotIdentity) =>
    Boolean(
      (bot.botId && tokens.has(bot.botId)) ||
      (bot.username && tokens.has(`@${normalized(bot.username)}`)),
    );
  const targets = new Set<string>();
  for (const bot of team)
    if (bot.botId && mentioned(bot)) targets.add(bot.botId);
  const isMentioned = mentioned(receiver);
  if (isMentioned && receiver.botId) targets.add(receiver.botId);
  const replyId = replyBotId(parts[0] ?? {});
  const replyToSelf = replyId !== null && replyId === receiver.botId;
  const command = telegramCommand(parts[0] ?? {});
  let role: TurnRole = "discussion";
  if (command) {
    targets.clear();
    if (receiver.botId) targets.add(receiver.botId);
    role = "executor";
  } else if (targets.size || isMentioned) {
    role = isMentioned ? "executor" : "observer";
  } else if (replyId) {
    targets.add(replyId);
    role = replyToSelf ? "executor" : "observer";
  }
  return {
    role,
    targetIds: [...targets].sort(),
    isMentioned,
    replyId,
    replyToSelf,
  };
}

// A non-forum reply can carry its root message id as message_thread_id.
// This is an address, NOT a new forum. Preserve explicit forum topics and
// legacy topic envelopes without a reply, as well as private chat threads.
export function normalizeGroupThread(raw: Raw): boolean {
  const anchor = forumAnchor(raw);
  if (anchor !== undefined) {
    if (raw.message_thread_id === anchor) return false;
    raw.message_thread_id = anchor;
    return true;
  }
  const chat = raw.chat;
  if (
    !isRecord(chat) ||
    (chat.type !== "group" && chat.type !== "supergroup") ||
    raw.message_thread_id == null ||
    raw.is_topic_message === true
  )
    return false;
  if (
    chat.type === "group" ||
    chat.is_forum === false ||
    raw.is_topic_message === false ||
    (isRecord(raw.reply_to_message) &&
      (raw.reply_to_message.message_id === raw.message_thread_id ||
        raw.reply_to_message.message_thread_id === raw.message_thread_id) &&
      raw.reply_to_message.is_topic_message !== true &&
      !raw.reply_to_message.forum_topic_created)
  ) {
    Reflect.deleteProperty(raw, "message_thread_id");
    return true;
  }
  return false;
}
