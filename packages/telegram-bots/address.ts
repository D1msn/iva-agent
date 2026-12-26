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

export function replyBotId(message: Raw): string | null {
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

export function mentionTokens(message: Raw): string[] {
  const useText = typeof message.text === "string" && message.text.length > 0;
  const value = useText ? message.text : message.caption;
  if (typeof value !== "string") return [];
  const entities = useText ? message.entities : message.caption_entities;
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
    if (entities === undefined || ranges.has(`${m.index}:${m[0].length}`))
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
    typeof message.text !== "string" ||
    message.forward_origin !== undefined ||
    message.forward_from !== undefined ||
    message.forward_from_chat !== undefined
  )
    return null;
  const text = message.text.trimStart();
  const offset = message.text.length - text.length;
  const match = /^(\/[A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?=\s|$)/u.exec(text);
  if (!match) return null;
  const entities = message.entities;
  if (
    entities !== undefined &&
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
