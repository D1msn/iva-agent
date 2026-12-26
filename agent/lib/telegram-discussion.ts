// A topic has one fence across all bot tokens. update_id is token-local;
// message_id is shared. Never use a wall clock or a mutable reply anchor here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord, isSafeInteger } from "../../packages/guards/index.ts";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import {
  replyBotId,
  telegramCommand,
  type BotIdentity,
} from "../../packages/telegram-bots/address.ts";
import { readColleaguesConfig, telegramTeam } from "./colleagues.ts";
import {
  hasInboundAttackSignal,
  sanitizeInbound,
  scanOutbound,
} from "./security-gate.ts";
import {
  groupCoordKeyOf,
  liveTelegramEnv,
} from "../../packages/telegram-bots/index.ts";
import { dataDir } from "./data-dir.ts";
import {
  acquireFileLockSync,
  releaseFileLock,
  writeFileAtomicSync,
} from "./fs-atomic.ts";
import { listChatStatuses } from "./run-status.ts";
import { localCancelUrl } from "./telegram-cancel-route.ts";
import {
  requestTurnCancel,
  type StopCancelRequest,
  type StopCancelResult,
} from "./telegram-stop.ts";

type Raw = Record<string, unknown>;
type Topic = { id: number; text: string };
type Discussion = {
  fence: number;
  paused: boolean;
  topic?: Topic;
  recent?: Topic[];
};

function fileOf(key: string) {
  return join(
    dataDir(),
    "telegram-discussions.d",
    `${Buffer.from(key).toString("base64url")}.json`,
  );
}

function read(key: string): Discussion {
  try {
    const value: unknown = JSON.parse(readFileSync(fileOf(key), "utf8"));
    if (
      !isRecord(value) ||
      !isSafeInteger(value.fence) ||
      value.fence < 0 ||
      typeof value.paused !== "boolean"
    )
      throw new Error("Invalid Telegram discussion fence");
    const validItem = (item: unknown): item is Topic =>
      isRecord(item) && isSafeInteger(item.id) && typeof item.text === "string";
    return {
      fence: value.fence,
      paused: value.paused,
      ...(validItem(value.topic) ? { topic: value.topic } : {}),
      ...(Array.isArray(value.recent)
        ? { recent: value.recent.filter(validItem) }
        : {}),
    };
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT")
      return { fence: 0, paused: false };
    throw error; // Never treat a damaged stop as a resume.
  }
}

function change(key: string, next: (state: Discussion) => Discussion | null) {
  const file = fileOf(key);
  const lock = acquireFileLockSync(`${file}.lock`, { mode: 0o600 });
  if (!lock) throw new Error("Telegram discussion lock timeout");
  try {
    const updated = next(read(key));
    if (!updated) return false;
    writeFileAtomicSync(file, JSON.stringify(updated), { mode: 0o600 });
    return true;
  } finally {
    releaseFileLock(lock);
  }
}

export function discussionKey(chatId: unknown, threadId: unknown) {
  if (
    (typeof chatId !== "string" && typeof chatId !== "number") ||
    (threadId != null &&
      typeof threadId !== "number" &&
      typeof threadId !== "string")
  )
    return null;
  return groupCoordKeyOf(`${chatId}:${threadId ?? ""}`);
}

export function discussionPaused(key: string) {
  return read(key).paused;
}

export function blockedByDiscussion(
  key: string | null,
  messageId: unknown,
  peer = false,
) {
  if (!key) return false;
  const state = read(key);
  const id = Number(messageId);
  return (
    state.paused ||
    (peer && state.topic !== undefined && id < state.topic.id) ||
    (state.fence > 0 && (!Number.isSafeInteger(id) || id <= state.fence))
  );
}

export function staleGroupMessage(message: Raw | undefined) {
  if (!message || !isRecord(message.chat)) return false;
  return blockedByDiscussion(
    discussionKey(message.chat.id, message.message_thread_id),
    message.message_id,
    isRecord(message.from) && message.from.is_bot === true,
  );
}

function directOwner(message: Raw) {
  const from = message.from;
  return (
    isRecord(from) &&
    from.is_bot === false &&
    isSafeInteger(from.id) &&
    from.id > 0 &&
    String(from.id) === ownerChat() &&
    !Object.keys(message).some(
      (k) =>
        k.startsWith("forward_") ||
        [
          "is_automatic_forward",
          "sender_chat",
          "sender_business_bot",
          "via_bot",
          "iva_button_tap",
          "iva_peer_bot_from",
          "iva_parts",
        ].includes(k),
    )
  );
}

// Closed grammar, whole message only. Do not remove quotes/code: doing so
// could turn an example, a negation or reported speech into an instruction.
export function discussionSignal(message: Raw, team: readonly BotIdentity[]) {
  if (
    !directOwner(message) ||
    !isRecord(message.chat) ||
    !["group", "supergroup"].includes(String(message.chat.type)) ||
    typeof message.text !== "string"
  )
    return null;
  const text = message.text.trim().toLowerCase();
  if (
    message.entities !== undefined &&
    (!Array.isArray(message.entities) ||
      message.entities.some(
        (e: unknown) =>
          !isRecord(e) ||
          !["bold", "italic", "underline", "mention", "bot_command"].includes(
            String(e.type),
          ),
      ))
  )
    return null;
  if (text.startsWith("/")) {
    const cmd = telegramCommand(message);
    if (!cmd || cmd.target || replyBotId(message) || text !== cmd.name)
      return null;
    return text === "/stop" ? "stop" : text === "/resume" ? "resume" : null;
  }
  const names = new Set(
    team.flatMap(({ username }) =>
      username ? [`@${username.replace(/^@/u, "").toLowerCase()}`] : [],
    ),
  );
  const words = text
    .replace(/[!.,:;\s]+/gu, " ")
    .trim()
    .split(" ");
  while (words.length && names.has(words[0])) words.shift();
  while (words.length && names.has(words[words.length - 1])) words.pop();
  const phrase = words.join(" ").replaceAll("ё", "е");
  if (
    /^(?:все )?(?:стоп(?: разговоры?)?|стопаемся|остановитесь|заканчиваем (?:обсуждение|разговор)(?: стопаемся)?)(?: все)?$/u.test(
      phrase,
    ) ||
    /^я (?:же )?сказал (?:с?топ разговоры?)(?: все)?$/u.test(phrase)
  )
    return "stop";
  if (
    /^(?:продолжаем|продолжайте|возобновляем|возобновите)(?: обсуждение| разговор)?$/u.test(
      phrase,
    )
  )
    return "resume";
  return null;
}

export async function controlDiscussion(
  message: Raw,
  team: readonly BotIdentity[],
  cancelImpl?: (input: StopCancelRequest) => Promise<StopCancelResult>,
) {
  const signal = discussionSignal(message, team);
  if (!signal || !isRecord(message.chat)) return false;
  const key = discussionKey(message.chat.id, message.message_thread_id);
  const id = message.message_id;
  if (!key || !isSafeInteger(id) || id <= 0) return false;
  // A resume may arrive before another token's older stop. Advance the
  // watermark even when that second poll loop has not observed the stop yet.

  const changed = change(key, (state) =>
    id <= state.fence
      ? null
      : {
          fence: id,
          paused: signal === "stop",
          // The second poll loop may already have seen a newer owner instruction.
          ...(state.topic && state.topic.id > id ? { topic: state.topic } : {}),
        },
  );
  if (changed && signal === "stop") {
    // Pin the pair before any await. The other bot may already see a resume.
    const active = listChatStatuses().filter(
      ({ chatKey, status }) =>
        groupCoordKeyOf(chatKey) === key && status.sessionId && status.turnId,
    );
    await Promise.all(
      active.map(({ chatKey, status }) =>
        requestTurnCancel(chatKey, {
          url: localCancelUrl(),
          secret: process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN,
          cancelImpl,
          getStatusImpl: () => status,
        }),
      ),
    );
  }
  return true;
}

// Called only on Bot API updates or inside the verified webhook. Read the
// owner's own public text, never reply_to_message, attachments, DMs or history.
export async function groupIngress(message: Raw) {
  const chat = message.chat;
  if (!isRecord(chat) || (chat.type !== "group" && chat.type !== "supergroup"))
    return false;
  const key = discussionKey(chat.id, message.message_thread_id);
  if (!key) return false;
  const id = message.message_id;
  const cmd = telegramCommand(message);
  const bareControl =
    (cmd?.name === "/stop" || cmd?.name === "/resume") &&
    !cmd.target &&
    !replyBotId(message);
  if (!directOwner(message))
    return bareControl && readColleaguesConfig().enabled;
  const config = readColleaguesConfig();
  if (!config.enabled && !read(key).paused) return false;
  if (
    await controlDiscussion(
      message,
      telegramTeam(liveTelegramEnv(process.env), config),
    )
  )
    return true;
  if (bareControl) return true; // not an unambiguous control; don't run legacy /stop
  if (cmd || !isSafeInteger(id) || id <= 0) return false;
  const current = read(key);
  if (current.paused || id <= (current.topic?.id ?? current.fence))
    return false;
  const ownText =
    typeof message.text === "string" ? message.text : message.caption;
  const entities = message.entities ?? message.caption_entities;
  const quoted =
    Array.isArray(entities) &&
    entities.some(
      (e: unknown) =>
        isRecord(e) &&
        ["blockquote", "expandable_blockquote", "pullquote"].includes(
          String(e.type),
        ),
    );
  const safe = sanitizeInbound(
    typeof ownText === "string" && !quoted ? ownText : "",
  );
  const text = hasInboundAttackSignal(safe)
    ? ""
    : scanOutbound(safe.text).text.slice(0, 600);
  change(key, (state) =>
    state.paused || id <= (state.topic?.id ?? state.fence)
      ? null
      : { ...state, topic: { id, text }, recent: [] },
  );
  return false;
}

// Keep only fingerprints, not a second transcript of bot conversations. A
// retry of the SAME input is owned by the normal acceptance/receipt protocol.
export function peerDiscussion(
  key: string,
  id: number,
  text: string,
  discussion: boolean,
) {
  const normalized = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (
    discussion &&
    /^(?:да|ок|ok|согласен|согласна|поддерживаю|понял|поняла|спасибо|взаимно|принято|agreed|thanks|thank you)$/u.test(
      normalized,
    )
  )
    return null;
  const fingerprint = createHash("sha256").update(normalized).digest("hex");
  let context: string | null = null;
  change(key, (state) => {
    const recent = state.recent ?? [];
    if (
      !Number.isSafeInteger(id) ||
      state.paused ||
      id <= state.fence ||
      id < (state.topic?.id ?? 0)
    )
      return null;
    if (
      discussion &&
      normalized &&
      recent.some((item) => item.text === fingerprint && item.id !== id)
    )
      return null;
    context = state.topic?.text ?? "";
    if (!discussion || !normalized || recent.some((item) => item.id === id))
      return null;
    return {
      ...state,
      recent: [...recent.slice(-11), { id, text: fingerprint }],
    };
  });
  return context;
}

export async function preemptGroupStop(message: Raw) {
  if (
    !isRecord(message.chat) ||
    (message.chat.type !== "group" && message.chat.type !== "supergroup") ||
    !directOwner(message)
  )
    return;
  const config = readColleaguesConfig();
  if (!config.enabled) return;
  const team = telegramTeam(liveTelegramEnv(process.env), config);
  if (discussionSignal(message, team) === "stop")
    await controlDiscussion(message, team);
}
