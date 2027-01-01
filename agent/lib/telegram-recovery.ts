// A delivery wake is not an incoming command. Never derive its destination or
// permission to answer from the diagnostic text or from a session alias.
import type {
  TelegramChannelState,
  TelegramHandle,
} from "eve/channels/telegram";
import { isRecord } from "../../packages/guards/index.ts";
import {
  botIdFromToken,
  type TelegramBotConfig,
} from "../../packages/telegram-bots/index.ts";
import {
  validTelegramOrigin,
  type TelegramOrigin,
} from "./agent-wake-store.ts";
import { generalEnabled } from "./general-policy.ts";
import { snapshot, unique } from "./general-selection.ts";
import type { OutboxResult } from "./outbox.ts";
import { edit, named, positive, scope } from "./private-topic-book.ts";
import { active } from "./topic-records.ts";

export type Recovery = {
  origin: TelegramOrigin;
  message: number;
  binding?: string;
  mode: "reply" | "audit";
};

type Destination = Pick<TelegramHandle, "chatId" | "messageThreadId">;
type Attributes = Readonly<Record<string, unknown>>;

export function outboxKey({ origin }: Recovery) {
  return `outbox:${origin.botId}:${origin.chatId}:${origin.threadId}`;
}

export function validRecovery(r: unknown): r is Recovery {
  return (
    isRecord(r) &&
    validTelegramOrigin(r.origin) &&
    r.origin.isPrimary &&
    named(r.origin.threadId) &&
    positive(r.message) &&
    (r.mode === "audit" || r.mode === "reply") &&
    (r.binding === undefined ||
      (typeof r.binding === "string" && /^[a-f0-9]{64}$/u.test(r.binding)))
  );
}

// Check at creation, Bridge admission, FIFO consumption and just before a
// recovery reply. The original owner message stays in General when routed.
export async function recoveryAvailable(
  r: Recovery,
  bot: TelegramBotConfig | null,
  env: NodeJS.ProcessEnv,
  claim = false,
) {
  if (!validRecovery(r)) return false;
  const { chatId, threadId, botId } = r.origin;
  const addr = scope(bot, chatId, env);
  if (
    !addr ||
    !named(threadId) ||
    addr.botId !== botId ||
    botIdFromToken(bot?.token) !== botId
  )
    return false;
  try {
    return await edit(
      addr,
      (book) => {
        if (
          !active(book, threadId) ||
          book.deletion?.id === threadId ||
          book.recovered?.[r.message]
        )
          return false;
        if (r.binding !== undefined) {
          const route = book.generalRoutes?.[r.message];
          const selection = snapshot(book);
          if (
            !generalEnabled(env) ||
            !selection ||
            unique(selection, threadId)?.binding !== r.binding ||
            book.messages[r.message] !== null ||
            !route?.publishing ||
            route.thread !== threadId
          )
            return false;
        } else if (book.messages[r.message] !== threadId) return false;
        // Claim before the one permitted new reply, even across a crash. Never
        // touch publishing, transfer, summary or helper delivery receipts.
        if (claim) {
          if (r.mode !== "reply") return false;
          (book.recovered ??= {})[r.message] = true;
        }
        return true;
      },
      true,
    );
  } catch {
    return false;
  }
}

function destination(
  state: TelegramChannelState,
  tg: Destination,
  a: Attributes,
) {
  return (
    state.chatType === "private" &&
    state.chatId === tg.chatId &&
    state.messageThreadId === tg.messageThreadId &&
    named(tg.messageThreadId) &&
    a.chat_type === "private" &&
    a.chat_id === tg.chatId &&
    a.user_id === tg.chatId &&
    a.bot_id === undefined &&
    a.peer_bot_id === undefined
  );
}

export async function recoveryForReply(
  bot: TelegramBotConfig | null,
  state: TelegramChannelState,
  tg: Destination,
  current:
    | {
        authenticator: string;
        principalType?: string;
        principalId: string;
        attributes: Attributes;
      }
    | null
    | undefined,
  result: OutboxResult,
  env: NodeJS.ProcessEnv,
): Promise<Recovery | undefined> {
  const a = current?.attributes;
  if (
    !bot?.isPrimary ||
    !bot.botId ||
    !a ||
    !destination(state, tg, a) ||
    current?.authenticator !== "telegram-webhook" ||
    current.principalType !== "user" ||
    current.principalId !== `telegram:${tg.chatId}` ||
    a.iva_receiver_bot !== bot.botId ||
    a.iva_turn !== undefined ||
    typeof a.message_id !== "string" ||
    String(Number(a.message_id)) !== a.message_id ||
    !named(tg.messageThreadId)
  )
    return;
  const routed = a.iva_execution_thread !== undefined;
  if (
    routed
      ? a.message_thread_id !== undefined ||
        a.iva_execution_thread !== String(tg.messageThreadId) ||
        typeof a.iva_execution_binding !== "string"
      : a.message_thread_id !== String(tg.messageThreadId) ||
        a.iva_execution_binding !== undefined
  )
    return;
  const r: Recovery = {
    origin: {
      botId: bot.botId,
      isPrimary: true,
      chatId: tg.chatId,
      threadId: tg.messageThreadId,
    },
    message: Number(a.message_id),
    ...(routed ? { binding: String(a.iva_execution_binding) } : {}),
    mode: result.outcomeUnknown || result.delivered > 0 ? "audit" : "reply",
  };
  return (await recoveryAvailable(r, bot, env)) ? r : undefined;
}

export async function currentRecovery(
  bot: TelegramBotConfig | null,
  state: TelegramChannelState,
  tg: Destination,
  attrs: Attributes,
  env: NodeJS.ProcessEnv,
) {
  if (!destination(state, tg, attrs) || typeof attrs.iva_recovery !== "string")
    return false;
  try {
    const r: unknown = JSON.parse(attrs.iva_recovery);
    return (
      validRecovery(r) &&
      r.origin.chatId === tg.chatId &&
      r.origin.threadId === tg.messageThreadId &&
      attrs.message_thread_id === String(tg.messageThreadId) &&
      recoveryAvailable(r, bot, env, true)
    );
  } catch {
    return false;
  }
}
