// Shared by Bridge and both webhook paths. The current mode (`on`) must not
// silently authorize a new Bot API write when upgrading the binaries.
import { isRecord } from "../../packages/guards/index.ts";
import { named, scope, type Bot } from "./topic-scope.ts";
import { chatKeyOf, getChatStatus } from "./run-status.ts";

export const generalEnabled = (env: NodeJS.ProcessEnv) =>
  env.TELEGRAM_GENERAL_ROUTING === "on" ||
  env.TELEGRAM_GENERAL_ROUTING === "topics";

export const WHERE =
  "В какую тему направить запрос? Открой нужную тему и напиши там.";

// Run AFTER physical resolution: a Reply without an outer thread may already
// have a confirmed named address. Ineligible content is not a fallback turn.
export function generalInbox(
  msg: unknown,
  bot: Bot | null,
  env: NodeJS.ProcessEnv,
) {
  if (
    !generalEnabled(env) ||
    !isRecord(msg) ||
    !isRecord(msg.chat) ||
    msg.chat.type !== "private" ||
    named(msg.message_thread_id)
  )
    return;
  return scope(bot, msg.chat.id, env);
}

// Only a continuation, never an escape hatch for starting a fresh turn.
export function generalQuestion(chatId: string) {
  const state = getChatStatus(chatKeyOf(chatId));
  if (
    !state?.pendingInputSessionId ||
    state.pendingInputRequestIds?.length !== 1
  )
    return;
  return {
    sessionId: state.pendingInputSessionId,
    requestId: state.pendingInputRequestIds[0],
  };
}
