import { generalNotice } from "./general-notices.ts";
import { isDeliveryUpdate } from "./agent-wake-store.ts";
import { recoveryAvailable, validRecovery, type Recovery } from "./telegram-recovery.ts";
import { traceGeneralRoute } from "./trace.ts";
import { generalInbox, generalQuestion, WHERE } from "./general-policy.ts";
import {
  claimGeneral,
  pendingAnswer,
  type ProjectExecution,
} from "./general-route.ts";
import { normalizeGroupThread } from "../../packages/telegram-bots/address.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type {
  TelegramChannelState,
  TelegramContext,
  TelegramInboundResultOrPromise,
  TelegramMessage,
} from "eve/channels/telegram";
import {
  type TopicChoice,
  privateTopicService,
  rememberPrivatePost,
  routePrivateTopic,
} from "./private-topics.ts";
import { callTelegramApi, parseTelegramUpdate } from "eve/channels/telegram";
import type { ChannelSource, RouteHandlerArgs } from "eve/channels";
import {
  acquireLock,
  loadJsonStrict,
  releaseLock,
  saveJsonAtomic,
} from "./json-store.ts";
import { dataDir } from "./data-dir.ts";
import { quarantineDamagedRecord } from "./damaged-record.ts";
import { chatKeyOf, hasTelegramPendingInputRequests } from "./run-status.ts";
import { traceInboundOutcome } from "./trace.ts";
import { readTelegramMessageText } from "./telegram-rich-message.ts";
import { TELEGRAM_QUEUE_RECEIPT_FIELD } from "./telegram-parts.ts";
import { isRecord } from "../../packages/guards/index.ts";
import {
  botIdFromUpdate,
  botScopedKey,
  isConfiguredPeerBot,
  liveTelegramEnv,
  resolveTelegramBot,
  TELEGRAM_BOT_ID_FIELD,
  TELEGRAM_BOT_ID_HEADER,
  TELEGRAM_PEER_BOT_FROM_FIELD,
  validTelegramBotId,
  type TelegramBotConfig,
} from "../../packages/telegram-bots/index.ts";
import {
  claimInboundPeerAssignment,
  completeInboundPeerAssignment,
} from "./colleague-assignments.ts";
import { colleagueBotIdOf, withTelegramBot } from "./telegram-bot-context.ts";
import { isColleaguesEnabled } from "./colleagues.ts";
import {
  addTelegramQueueReceipt,
  TELEGRAM_ACCEPTANCE_KIND_HEADER,
  TELEGRAM_ACCEPTANCE_ROUTE,
  TELEGRAM_CLOSED_SESSION_KIND,
  telegramTurnPolicy,
  validReceipt,
} from "./telegram-acceptance-wire.ts";

export {
  addTelegramQueueReceipt,
  TELEGRAM_ACCEPTANCE_KIND_HEADER,
  TELEGRAM_ACCEPTANCE_ROUTE,
  TELEGRAM_CLOSED_SESSION_KIND,
  telegramTurnPolicy,
};

type ReceiptContext = {
  receipt: string | null;
  handled: boolean;
  execution?: ProjectExecution;
  recovery?: Recovery;
};
export const acceptedRecovery = () => receiptContext.getStore()?.recovery;
export const acceptedProject = () => receiptContext.getStore()?.execution;
// A saved mixed item has one Telegram id. Prefixes use a separate namespace;
// the final slice records the ordinary id, covering all prefixes on replay.
type CompletionId = number | `part:${number}:${number}`;
type CompletedLedger = { botId: string; updates: CompletionId[] };
type AcceptedWebhookOptions = {
  completedUpdatesFile?: string;
  assignmentsFile?: string;
  settingsFile?: string;
  env?: NodeJS.ProcessEnv;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
};
type AcceptedWebhookHandler<TState> = (
  request: Request,
  args: RouteHandlerArgs<TState>,
) => Promise<Response>;
type TelegramReroute = {
  message: string;
  state: TelegramChannelState & { chatId: string };
};
type RequestMetadata = {
  routed?: Record<string, unknown>;
  botId: string | null;
  receipt: string | null;
  reroute: TelegramReroute | null;
  updateId: number | null;
  replayPart?: number;
  isBatchedPeerDm: boolean;
};

const receiptContext = new AsyncLocalStorage<ReceiptContext>();
const BOT_ID_PATTERN = /^(?<id>[1-9]\d*):/u;
const COMPLETED_UPDATES_LIMIT = 200;
// Process-local fence for bridge retries while one acceptance is still running.
// Remove with vercel/eve#2876, when replay can no longer outlive the 90 s acceptance window.
const inFlightUpdates = new Map<string, Promise<Response>>();
let missingWebhookSecretReported = false;

function telegramReroute(
  body: unknown,
  receiver: TelegramBotConfig | null,
): TelegramReroute | null {
  const update = parseTelegramUpdate(body);
  if (update?.kind !== "message") return null;
  const message = update.message;
  if (
    message.replyToMessage?.from?.isBot !== true ||
    message.replyToMessage.from.id !== receiver?.botId
  )
    return null;
  const text = readTelegramMessageText(message.raw).text;
  if (text.trim().length === 0 && message.attachments.length === 0) return null;
  const privateChat = message.chat.type === "private";
  return {
    message: text,
    state: {
      botUsername: receiver?.username ?? null,
      chatId: message.chat.id,
      chatType: message.chat.type,
      conversationId: privateChat ? null : message.replyToMessage.messageId,
      hitlCallbacks: {},
      messageThreadId: message.messageThreadId ?? null,
      nextHitlCallbackId: 0,
      pendingAuthMessageIds: {},
      pendingFreeformReplies: {},
      triggeringUserId: message.from?.id ?? null,
      ...(privateChat ? {} : { triggeringMessageId: message.messageId }),
    },
  };
}

function hasValidWebhookSecret(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const expected = env.TELEGRAM_WEBHOOK_SECRET_TOKEN;
  if (!expected) {
    if (!missingWebhookSecretReported) {
      console.error(
        "[telegram] TELEGRAM_WEBHOOK_SECRET_TOKEN не задан: durable deduplication отключена",
      );
      missingWebhookSecretReported = true;
    }
    return false;
  }
  const supplied = request.headers.get("x-telegram-bot-api-secret-token");
  if (!supplied) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface PreparedPeerBotWebhookRequest {
  readonly request: Request;
  readonly peerBot: TelegramBotConfig | null;
  readonly assignmentId: string | null;
  readonly assignmentIds: readonly string[];
  readonly duplicateAssignment: boolean;
  readonly topicHandled?: boolean;
  readonly answer?: NonNullable<ReturnType<typeof pendingAnswer>>;
}

function stripPeerField(msg: Record<string, unknown>): {
  readonly cleaned: Record<string, unknown>;
  readonly stripped: boolean;
} {
  let stripped = false;
  const cleaned: Record<string, unknown> = { ...msg };
  if (TELEGRAM_PEER_BOT_FROM_FIELD in cleaned) {
    Reflect.deleteProperty(cleaned, TELEGRAM_PEER_BOT_FROM_FIELD);
    stripped = true;
  }
  if (Array.isArray(cleaned.iva_parts)) {
    cleaned.iva_parts = cleaned.iva_parts.map((part: unknown): unknown => {
      if (!isRecord(part) || !(TELEGRAM_PEER_BOT_FROM_FIELD in part)) {
        return part;
      }
      stripped = true;
      const copy = { ...part };
      Reflect.deleteProperty(copy, TELEGRAM_PEER_BOT_FROM_FIELD);
      return copy;
    });
  }
  return { cleaned, stripped };
}

function rebuildJsonRequest(request: Request, body: unknown): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify(body),
  });
}

async function clarifyTopic(
  bot: TelegramBotConfig,
  pick: TopicChoice,
  options: Pick<AcceptedWebhookOptions, "apiBaseUrl" | "fetchImpl">,
  env: NodeJS.ProcessEnv,
) {
  try {
    const response = await callTelegramApi({
      apiBaseUrl: options.apiBaseUrl,
      botToken: bot.token,
      fetch: (url, init) =>
        (options.fetchImpl ?? fetch)(url, {
          ...init,
          signal: AbortSignal.timeout(10000),
        }),
      method: pick.callbackId ? "answerCallbackQuery" : "sendMessage",
      body: pick.callbackId
        ? {
            callback_query_id: pick.callbackId,
            text: pick.text,
            show_alert: true,
          }
        : {
            chat_id: pick.chatId,
            text: pick.text,
          },
    });
    if (!pick.callbackId && response.ok)
      await rememberPrivatePost(bot, pick.chatId, null, response.body, env);
  } catch {
    console.warn("[telegram] private clarification unavailable");
  }
}

/**
 * Готовит входящий webhook-запрос для eve, не изменяя код eve/:
 *   1) всегда удаляет внешнее поле `iva_peer_bot_from` (защита от подделки);
 *   2) если запрос аутентифицирован, опция коллег включена и отправитель `from.is_bot=true`
 *      является другим настроенным ботом этой установки (can_communicate_with_bots),
 *      переписывает `from.is_bot=false` и ставит доверенную метку `iva_peer_bot_from`,
 *      чтобы eve передала сообщение в runTelegramInbound;
 *   3) для личного поручения бота другому боту (private DM) регистрирует его в ledger
 *      поручений (дедупликация и однократная видимая строка владельцу в чате коллеги).
 */
export async function preparePeerBotWebhookRequest(
  request: Request,
  options: {
    readonly resolvedBot: TelegramBotConfig | null;
    readonly authenticated?: boolean;
    readonly internalRoute?: boolean;
    readonly internalQueue?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    readonly settingsFile?: string;
    readonly assignmentsFile?: string;
    readonly apiBaseUrl?: string;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<PreparedPeerBotWebhookRequest> {
  const env = liveTelegramEnv(options.env ?? process.env);
  const authenticated =
    options.authenticated ?? hasValidWebhookSecret(request, env);
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return {
      request,
      peerBot: null,
      assignmentId: null,
      assignmentIds: [],
      duplicateAssignment: false,
    };
  }
  if (
    isRecord(body) &&
    (Object.hasOwn(body, "iva_execution_thread") ||
      Object.hasOwn(body, "iva_general_context")) &&
    !options.internalRoute
  )
    return {
      request,
      peerBot: null,
      assignmentId: null,
      assignmentIds: [],
      duplicateAssignment: false,
      topicHandled: true,
    };
  // A queued update is already bound to a FIFO / stop key. Never reevaluate
  // it using newer observations (including a later switch to topic mode).
  if (
    authenticated &&
    options.resolvedBot?.isPrimary &&
    isRecord(body) &&
    !(
      isRecord(body.message) &&
      validReceipt(body.message[TELEGRAM_QUEUE_RECEIPT_FIELD])
    ) &&
    request.headers.get("x-iva-queued-address") !== "1"
  ) {
    const bot = options.resolvedBot;
    const message = isRecord(body.callback_query)
      ? body.callback_query.message
      : body.message;
    const before = isRecord(message) ? message.message_thread_id : undefined;
    const pick = await routePrivateTopic(body, bot, env, options.fetchImpl);
    const general = generalInbox(body.message, bot, env);
    if (
      pick && !pick.silent &&
      (!general || (await generalNotice(general, body)))
    ) {
      await clarifyTopic(bot, pick, options, env);
    }
    if (pick || privateTopicService(body.message, bot, env)) {
      return {
        request,
        peerBot: null,
        assignmentId: null,
        assignmentIds: [],
        duplicateAssignment: false,
        topicHandled: true,
      };
    }
    if (isRecord(message) && before !== message.message_thread_id) {
      // Continue through normal peer-field sanitation below.
      request = rebuildJsonRequest(request, body);
    }
  }
  // Defense in depth: no direct webhook, old FIFO entry, stripped execution
  // field, generic button-as-text or invalid Reply may open a General turn.
  if (isRecord(body) && !options.internalRoute) {
    const addr = generalInbox(body.message, options.resolvedBot, env);
    if (addr) {
      const queued =
        options.internalQueue &&
        authenticated &&
        request.headers.get("x-iva-queued-address") === "1" &&
        isRecord(body.message) &&
        validReceipt(body.message[TELEGRAM_QUEUE_RECEIPT_FIELD]);
      const { iva_general_answer: stamp, ...original } = body;
      const system =
        queued &&
        typeof body.update_id === "number" &&
        Number.isSafeInteger(body.update_id) &&
        (body.update_id < 0 || body.update_id >= 2 ** 52) &&
        isRecord(body.message) &&
        body.message.message_id === Math.abs(body.update_id);
      if (!system) {
        const answer =
          queued &&
          typeof stamp === "string" &&
          pendingAnswer(original, options.resolvedBot, env);
        const base = {
          request,
          peerBot: null,
          assignmentId: null,
          assignmentIds: [],
          duplicateAssignment: false,
        };
        if (answer && answer.stamp === stamp) return { ...base, answer };
        traceGeneralRoute("blocked");
        if (authenticated && options.resolvedBot && (await generalNotice(addr, body)))
          await clarifyTopic(
            options.resolvedBot,
            { chatId: addr.chatId, text: WHERE },
            options,
            env,
          );
        return { ...base, topicHandled: true };
      }
    }
  }
  if (!isRecord(body) || !isRecord(body.message)) {
    const callback = isRecord(body) ? body.callback_query : null;
    const changed =
      isRecord(callback) &&
      isRecord(callback.message) &&
      normalizeGroupThread(callback.message);
    return {
      request: changed ? rebuildJsonRequest(request, body) : request,
      peerBot: null,
      assignmentId: null,
      assignmentIds: [],
      duplicateAssignment: false,
    };
  }
  const { cleaned: cleanMessage, stripped } = stripPeerField(body.message);
  // Resolve the shared topic before choosing a bot or a continuation.
  const normalized = normalizeGroupThread(cleanMessage);
  const from = isRecord(cleanMessage.from) ? cleanMessage.from : null;
  const peerBot =
    authenticated &&
    isColleaguesEnabled(options.settingsFile) &&
    from !== null &&
    from.is_bot === true
      ? isConfiguredPeerBot(
          from.id as string | number | null | undefined,
          options.resolvedBot?.botId,
          env,
        )
      : null;

  if (peerBot === null) {
    return {
      request:
        stripped || normalized
          ? rebuildJsonRequest(request, { ...body, message: cleanMessage })
          : request,
      peerBot: null,
      assignmentId: null,
      assignmentIds: [],
      duplicateAssignment: false,
    };
  }

  const origin = {
    botId: peerBot.botId as string,
    ...(peerBot.username ? { username: peerBot.username } : {}),
  };
  const nextMessage: Record<string, unknown> = {
    ...cleanMessage,
    from: { ...from, is_bot: false },
    [TELEGRAM_PEER_BOT_FROM_FIELD]: origin,
  };
  if (Array.isArray(nextMessage.iva_parts)) {
    nextMessage.iva_parts = nextMessage.iva_parts.map(
      (part: unknown): unknown => {
        if (
          !isRecord(part) ||
          !isRecord(part.from) ||
          part.from.is_bot !== true
        ) {
          return part;
        }
        const partFromId =
          typeof part.from.id === "string" || typeof part.from.id === "number"
            ? String(part.from.id)
            : "";
        if (partFromId !== peerBot.botId) return part;
        return {
          ...part,
          from: { ...part.from, is_bot: false },
          [TELEGRAM_PEER_BOT_FROM_FIELD]: origin,
        };
      },
    );
  }

  let finalMessage: Record<string, unknown> = nextMessage;
  const assignmentIds: string[] = [];
  const chat = isRecord(nextMessage.chat) ? nextMessage.chat : null;
  if (chat?.type === "private" && options.resolvedBot?.botId) {
    const hasPartsArray =
      Array.isArray(nextMessage.iva_parts) && nextMessage.iva_parts.length > 0;
    const candidateParts: Record<string, unknown>[] = hasPartsArray
      ? (nextMessage.iva_parts as unknown[]).filter(isRecord)
      : [nextMessage];
    const freshParts: Record<string, unknown>[] = [];
    const seenFreshIds = new Set<string>();
    let lastClaimedId: string | null = null;
    const fallbackId =
      typeof nextMessage.message_id === "number" ||
      typeof nextMessage.message_id === "string"
        ? nextMessage.message_id
        : typeof body.update_id === "number"
          ? body.update_id
          : 0;

    for (const part of candidateParts) {
      // Do not attribute a foreign batch part to the authenticated carrier.
      if (
        !isRecord(part.chat) ||
        part.chat.type !== "private" ||
        String(part.chat.id) !== peerBot.botId ||
        part[TELEGRAM_PEER_BOT_FROM_FIELD] !== origin
      )
        continue;
      const partText =
        typeof part.text === "string"
          ? part.text
          : typeof part.caption === "string"
            ? part.caption
            : "";
      const partMessageId =
        typeof part.message_id === "number" ||
        typeof part.message_id === "string"
          ? part.message_id
          : fallbackId;
      const claimed = await claimInboundPeerAssignment({
        fromBotId: peerBot.botId,
        toBotId: options.resolvedBot.botId,
        messageId: partMessageId,
        text: partText,
        env,
        settingsFile: options.settingsFile,
        storeFile: options.assignmentsFile,
        apiBaseUrl: options.apiBaseUrl,
        fetchImpl: options.fetchImpl,
      });
      lastClaimedId = claimed.assignmentId;
      if (!claimed.duplicate && !seenFreshIds.has(claimed.assignmentId)) {
        seenFreshIds.add(claimed.assignmentId);
        assignmentIds.push(claimed.assignmentId);
        freshParts.push(part);
      }
    }

    if (freshParts.length === 0) {
      return {
        request,
        peerBot,
        assignmentId: lastClaimedId,
        assignmentIds: [],
        duplicateAssignment: true,
      };
    }

    if (hasPartsArray) {
      const carrier: Record<string, unknown> = { ...freshParts[0] };
      Reflect.deleteProperty(carrier, "iva_parts");
      if (
        TELEGRAM_QUEUE_RECEIPT_FIELD in nextMessage &&
        !(TELEGRAM_QUEUE_RECEIPT_FIELD in carrier)
      ) {
        carrier[TELEGRAM_QUEUE_RECEIPT_FIELD] =
          nextMessage[TELEGRAM_QUEUE_RECEIPT_FIELD];
      }
      if (
        TELEGRAM_BOT_ID_FIELD in nextMessage &&
        !(TELEGRAM_BOT_ID_FIELD in carrier)
      ) {
        carrier[TELEGRAM_BOT_ID_FIELD] = nextMessage[TELEGRAM_BOT_ID_FIELD];
      }
      finalMessage =
        freshParts.length === 1
          ? carrier
          : { ...carrier, iva_parts: freshParts };
    }
  }

  return {
    request: rebuildJsonRequest(request, { ...body, message: finalMessage }),
    peerBot,
    assignmentId: assignmentIds[0] ?? null,
    assignmentIds,
    duplicateAssignment: false,
  };
}

function configuredBotId(): string | null {
  return (
    BOT_ID_PATTERN.exec(process.env.TELEGRAM_BOT_TOKEN ?? "")?.groups?.id ??
    null
  );
}

export function wrapTelegramQueueOnMessage(
  onMessage: (
    context: TelegramContext,
    message: TelegramMessage,
  ) => TelegramInboundResultOrPromise,
): (
  context: TelegramContext,
  message: TelegramMessage,
) => Promise<Awaited<TelegramInboundResultOrPromise>> {
  return async (context, message) => {
    const raw = message?.raw;
    const receipt =
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      validReceipt(raw[TELEGRAM_QUEUE_RECEIPT_FIELD])
        ? raw[TELEGRAM_QUEUE_RECEIPT_FIELD]
        : null;
    if (typeof raw === "object" && raw !== null) {
      Reflect.deleteProperty(raw, TELEGRAM_QUEUE_RECEIPT_FIELD);
    }

    const result = await onMessage(context, message);
    // Trace: чем кончился inbound-пайплайн и каким апдейтом вызван начинающийся ход.
    // Место выбрано снаружи пайплайна: только здесь видны и сообщение, и его результат,
    // а сам пайплайн остаётся с одной точкой журнала (ADR-0010).
    const colleagueId = botIdFromUpdate({ message: raw });
    traceInboundOutcome(
      message,
      chatKeyOf(
        message.chat.id,
        acceptedProject()?.thread ?? message.messageThreadId,
        colleagueId,
      ),
      result?.context,
      result !== null && result !== undefined,
    );
    const active = receiptContext.getStore();
    if (result === null && receipt !== null && active?.receipt === receipt) {
      active.handled = true;
    }
    return result;
  };
}

async function metadataFromRequest(
  request: Request,
  env: NodeJS.ProcessEnv,
): Promise<RequestMetadata> {
  const headerBotId = request.headers.get(TELEGRAM_BOT_ID_HEADER)?.trim();
  const validHeaderBotId = validTelegramBotId(headerBotId) ? headerBotId : null;
  try {
    const body: unknown = await request.clone().json();
    const message =
      isRecord(body) && isRecord(body.message) ? body.message : null;
    const receipt = message?.[TELEGRAM_QUEUE_RECEIPT_FIELD];
    const chat = message && isRecord(message.chat) ? message.chat : null;
    const from = message && isRecord(message.from) ? message.from : null;
    const isBatchedPeerDm =
      chat?.type === "private" &&
      from?.is_bot === true &&
      Array.isArray(message?.iva_parts) &&
      message.iva_parts.length > 1;
    const botId = validHeaderBotId ?? botIdFromUpdate(body);
    return {
      botId,
      ...(isRecord(body) && Object.hasOwn(body, "iva_execution_thread")
        ? { routed: body }
        : {}),
      receipt: validReceipt(receipt) ? receipt : null,
      replayPart:
        validReceipt(receipt) &&
        isRecord(body) &&
        typeof body.iva_replay_part === "number" &&
        Number.isSafeInteger(body.iva_replay_part) &&
        body.iva_replay_part >= 0
          ? body.iva_replay_part
          : undefined,
      reroute: telegramReroute(body, resolveTelegramBot(botId, env)),
      updateId:
        isRecord(body) &&
        typeof body.update_id === "number" &&
        Number.isSafeInteger(body.update_id) &&
        body.update_id >= 0
          ? body.update_id
          : null,
      isBatchedPeerDm,
    };
  } catch (error) {
    console.error(
      `[telegram] не разобрал тело входящего запроса, dedup по update_id выключен: ${String(error)}`,
    );
    return {
      botId: validHeaderBotId,
      receipt: null,
      reroute: null,
      updateId: null,
      isBatchedPeerDm: false,
    };
  }
}

function validCompletedLedger(value: unknown): CompletedLedger {
  if (
    !isRecord(value) ||
    typeof value.botId !== "string" ||
    !Array.isArray(value.updates)
  ) {
    throw new Error("completed Telegram update ledger has invalid schema");
  }
  return value as CompletedLedger;
}

async function loadCompletedLedger(
  file: string,
  botId: string,
): Promise<{ ledger: CompletedLedger; recovered: boolean }> {
  try {
    const ledger = validCompletedLedger(
      await loadJsonStrict(file, { botId, updates: [] }),
    );
    const updates = ledger.updates.filter((id) => {
      if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0)
        return true;
      if (typeof id === "string" && /^part:\d+:\d+$/u.test(id)) return true;
      quarantineDamagedRecord(file, {
        reason: "invalid update id",
        record: id,
        label: "completed updates",
      });
      return false;
    });
    const recovered = updates.length !== ledger.updates.length;
    return { ledger: { ...ledger, updates }, recovered };
  } catch (error) {
    const message =
      error !== null && typeof error === "object" && "message" in error
        ? String(error.message)
        : String(error);
    if (
      !message.includes("damaged (invalid JSON)") &&
      !message.includes("ledger has invalid schema")
    ) {
      throw error;
    }
    console.error(
      `[telegram] ledger завершённых update пересоздан: ${message}`,
    );
    return { ledger: { botId, updates: [] }, recovered: true };
  }
}

async function withCompletedLedger<T>(
  file: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = `${file}.lock`;
  const token = await acquireLock(lock);
  try {
    return await fn();
  } finally {
    releaseLock(lock, token);
  }
}

async function hasCompletedUpdate(
  file: string,
  botId: string,
  updateId: number,
  completionId: CompletionId,
): Promise<boolean> {
  return withCompletedLedger(file, async () => {
    const { ledger, recovered } = await loadCompletedLedger(file, botId);
    if (recovered) await saveJsonAtomic(file, ledger);
    return (
      ledger.botId === botId &&
      (ledger.updates.includes(updateId) ||
        ledger.updates.includes(completionId))
    );
  });
}

async function recordCompletedUpdate(
  file: string,
  botId: string,
  updateId: CompletionId,
): Promise<void> {
  return withCompletedLedger(file, async () => {
    const { ledger, recovered } = await loadCompletedLedger(file, botId);
    const current = ledger.botId === botId ? ledger.updates : [];
    const updates = current.includes(updateId)
      ? current
      : [...current, updateId].slice(-COMPLETED_UPDATES_LIMIT);
    if (recovered || ledger.botId !== botId || updates !== current) {
      await saveJsonAtomic(file, { botId, updates });
    }
  });
}

// telegramChannel acknowledges webhooks before its waitUntil dispatch has called
// send(). The polling bridge needs a stronger receipt for durable FIFO replay:
// this wrapper runs the authored channel handler unchanged, but waits until its
// real Eve send has resolved before returning success.
export async function handleAcceptedTelegramWebhook<TState>(
  handler: AcceptedWebhookHandler<TState>,
  request: Request,
  args: RouteHandlerArgs<TState>,
  options: AcceptedWebhookOptions = {},
): Promise<Response> {
  const env = options.env ?? process.env;
  const {
    botId: requestedBotId,
    routed,
    receipt,
    reroute: originalReroute,
    updateId,
    replayPart,
    isBatchedPeerDm,
  } = await metadataFromRequest(request, env);
  const completionId: CompletionId | null =
    updateId !== null && replayPart !== undefined
      ? `part:${updateId}:${replayPart}`
      : updateId;
  const authenticated = hasValidWebhookSecret(request, env);
  const resolvedBot = resolveTelegramBot(requestedBotId, env);
  if (
    routed &&
    (!authenticated ||
      !receipt ||
      !resolvedBot?.isPrimary ||
      requestedBotId !== null ||
      request.headers.get("x-iva-queued-address") !== "1")
  )
    return new Response("unauthorized", { status: 401 });
  if (requestedBotId !== null && authenticated && resolvedBot === null) {
    return new Response(`unknown Telegram bot ${requestedBotId}`, {
      status: 404,
    });
  }
  const colleagueId = colleagueBotIdOf(resolvedBot);
  if (colleagueId !== null && !isColleaguesEnabled(options.settingsFile)) {
    return new Response(null, {
      status: 204,
      headers: { [TELEGRAM_ACCEPTANCE_KIND_HEADER]: "handled" },
    });
  }
  const botId = resolvedBot?.botId ?? configuredBotId();
  const completedFile =
    options.completedUpdatesFile ??
    join(
      dataDir(),
      colleagueId !== null
        ? `completed-updates.${colleagueId}.json`
        : "completed-updates.json",
    );
  // Старые/нестандартные payload без update_id сохраняют прежний путь обработки.
  // Для склеенной пачки межоботовых DM (iva_parts > 1) ранний выход по одному update_id
  // пропускается: preparePeerBotWebhookRequest проверяет каждую часть пачки по ledger
  // поручений, чтобы свежее поручение рядом с повтором не потерялось (specs/GroupAndAssignments.tla).
  if (
    !isBatchedPeerDm &&
    updateId !== null &&
    completionId !== null &&
    authenticated &&
    botId !== null &&
    (await hasCompletedUpdate(completedFile, botId, updateId, completionId))
  ) {
    return new Response(null, {
      status: 204,
      headers: { [TELEGRAM_ACCEPTANCE_KIND_HEADER]: "handled" },
    });
  }
  let recovery: Recovery | undefined;
  if (isDeliveryUpdate(updateId)) {
    const body: unknown = await request.clone().json();
    const r = isRecord(body) && body.iva_recovery;
    const m = isRecord(body) && body.message;
    if (!authenticated || !receipt || routed || requestedBotId !== null ||
        request.headers.get("x-iva-queued-address") !== "1" || !validRecovery(r) ||
        !isRecord(m) || m.message_id !== updateId || m.message_thread_id !== r.origin.threadId ||
        !isRecord(m.chat) || m.chat.type !== "private" || m.chat.id !== Number(r.origin.chatId) ||
        !isRecord(m.from) || m.from.id !== m.chat.id || m.from.is_bot !== false ||
        m.iva_parts !== undefined || m.reply_to_message !== undefined ||
        !(await recoveryAvailable(r, resolvedBot, env)))
      return new Response(null, {status:204, headers: {[TELEGRAM_ACCEPTANCE_KIND_HEADER]: "handled"}});
    recovery = r;
  }
  const prepared = await preparePeerBotWebhookRequest(request, {
    resolvedBot,
    authenticated,
    env,
    settingsFile: options.settingsFile,
    internalRoute: !!routed,
    internalQueue: true,
    assignmentsFile: options.assignmentsFile,
    apiBaseUrl: options.apiBaseUrl,
    fetchImpl: options.fetchImpl,
  });
  if (prepared.duplicateAssignment || prepared.topicHandled) {
    return new Response(null, {
      status: 204,
      headers: { [TELEGRAM_ACCEPTANCE_KIND_HEADER]: "handled" },
    });
  }
  const effectiveRequest = prepared.request;
  const reroute =
    originalReroute &&
    effectiveRequest !== request &&
    resolvedBot?.isPrimary &&
    originalReroute.state.chatType === "private"
      ? telegramReroute(await effectiveRequest.clone().json(), resolvedBot)
      : originalReroute;
  const inFlightKey =
    updateId !== null && authenticated && botId !== null
      ? `${botId}:${completionId}`
      : null;
  const existing =
    inFlightKey === null ? undefined : inFlightUpdates.get(inFlightKey);
  if (existing) return (await existing).clone();

  const stateWithBot = (state: TState | undefined): TState | undefined => {
    if (state === undefined || !isRecord(state)) return state;
    if (prepared.assignmentIds.length && state.chatType === "private") {
      return {
        ...state,
        ...(colleagueId ? { botId: colleagueId } : {}),
        peerAssignmentIds: prepared.assignmentIds,
      };
    }
    if (colleagueId === null) {
      return state;
    }
    return {
      ...state,
      botId: colleagueId,
      ...(resolvedBot?.username ? { botUsername: resolvedBot.username } : {}),
    };
  };
  const scopedAddress = (address: string): string =>
    botScopedKey(address, colleagueId);

  const processing = receiptContext.run(
    { receipt, handled: false, recovery },
    async () => {
      if (routed) {
        const route = await claimGeneral(routed, resolvedBot, env);
        if (!route || "stale" in route) {
          if (
            route && resolvedBot?.botId &&
            (await generalNotice({botId: resolvedBot.botId, chatId: route.chatId}, routed))
          ) {
            // Claimed before sending: no retry after an uncertain delivery.
            await clarifyTopic(
              resolvedBot,
              {
                chatId: route.chatId,
                text: WHERE,
              },
              options,
              env,
            );
          }
          return new Response(null, {
            status: 204,
            headers: { [TELEGRAM_ACCEPTANCE_KIND_HEADER]: "handled" },
          });
        }
        receiptContext.getStore()!.execution = route;
      }
      const background: Promise<unknown>[] = [];
      let accepted = false;
      let closedSession = false;
      const updateLabel = updateId === null ? "unknown" : String(updateId);

      const wrappedFrom: RouteHandlerArgs<TState>["from"] = (address) => {
        const source = args.from(scopedAddress(address));
        const answer = prepared.answer;
        // A pending question may consume only its own answer. Never fall
        // through to .send() on a close, rejection or reply-alias mismatch.
        const resumeOnly: ChannelSource<TState>["respond"] = async (
          responses,
          opts,
        ) => {
          const active = await args.resolveSession(scopedAddress(address));
          if (
            answer &&
            responses.length === 1 &&
            generalQuestion(answer.chatId)?.requestId === answer.requestId &&
            active?.id === answer.sessionId &&
            hasTelegramPendingInputRequests(chatKeyOf(answer.chatId), active.id)
          ) {
            const result = await active.respond(responses, { auth: opts.auth });
            if (result.status === "accepted") {
              accepted = true;
              return args.attachSession(result.sessionId);
            }
          }
          receiptContext.getStore()!.handled = true;
          if (answer && resolvedBot && (await answer.notice()))
            await clarifyTopic(
              resolvedBot,
              { chatId: answer.chatId, text: WHERE },
              options,
              env,
            );
          throw new Error("inactive General question");
        };
        const send: ChannelSource<TState>["send"] = async (
          message,
          options,
        ) => {
          if (answer)
            return resumeOnly(
              !answer.reply && typeof message === "string"
                ? [{ requestId: answer.requestId, text: message }]
                : [],
              options ?? {},
            );
          const nextOptions =
            options && "state" in options && options.state !== undefined
              ? {
                  ...options,
                  state: stateWithBot(options.state),
                  turnPolicy: routed || recovery
                    ? ("queue" as const)
                    : telegramTurnPolicy(),
                }
              : {
                  ...options,
                  turnPolicy: telegramTurnPolicy(),
                };
          const active = await source.send(message, nextOptions);
          accepted = true;
          return active;
        };
        const respond: ChannelSource<TState>["respond"] = async (
          inputResponses,
          options,
        ) => {
          if (answer) return resumeOnly(inputResponses, options);
          // Group aliases are for answering a specific pending question ONLY.
          // Let Core fall through to the stable worker on ignored/closed;
          // never reroute a new message into a stale reply alias.
          if (
            isRecord(options.state) &&
            (options.state.publicTopic === true ||
              (reroute === null &&
                (options.state.chatType === "group" ||
                  options.state.chatType === "supergroup")))
          ) {
            const result = await source.respond(inputResponses, options);
            if (result.status === "accepted") accepted = true;
            else if (!options.state.publicTopic) closedSession = true;
            return result;
          }
          const active = await args.resolveSession(scopedAddress(address));
          if (active !== undefined) {
            if (reroute !== null) {
              const scanStartedAt = Date.now();
              let pendingInput = false;
              let scanError: unknown;
              try {
                pendingInput = hasTelegramPendingInputRequests(
                  chatKeyOf(
                    reroute.state.chatId,
                    reroute.state.messageThreadId,
                    colleagueId,
                  ),
                  active.id,
                );
              } catch (error) {
                scanError = error;
              }
              const scanElapsedMs = Date.now() - scanStartedAt;
              if (!pendingInput) {
                if (scanError === undefined) {
                  console.error(
                    `[telegram] reply has no pending input after ${scanElapsedMs}ms; delivering as a new message (update ${updateLabel})`,
                  );
                } else {
                  const reason =
                    scanError instanceof Error
                      ? scanError.message
                      : typeof scanError === "string"
                        ? scanError
                        : "unknown error";
                  console.error(
                    `[telegram] pending input scan failed after ${scanElapsedMs}ms; delivering reply as a new message (update ${updateLabel}): ${reason}`,
                  );
                }
                return send(reroute.message, {
                  ...options,
                  state: stateWithBot(reroute.state as TState),
                });
              }
            }

            let result;
            try {
              result = await active.respond(inputResponses, {
                auth: options.auth,
                ...(options.context === undefined
                  ? {}
                  : { context: options.context }),
                ...(options.outputSchema === undefined
                  ? {}
                  : { outputSchema: options.outputSchema }),
              });
            } catch (error) {
              if (reroute === null) throw error;
              const reason =
                error instanceof Error ? error.message : String(error);
              console.error(
                `[telegram] reply response failed; delivering as a new message (update ${updateLabel}): ${reason}`,
              );
              return send(reroute.message, {
                ...options,
                state: stateWithBot(reroute.state as TState),
              });
            }
            if (result.status === "accepted") {
              accepted = true;
              return args.attachSession(result.sessionId);
            }
          }

          if (reroute === null) {
            closedSession = true;
            throw new Error("Telegram response targeted an inactive session");
          }
          console.error(
            `[telegram] reply to a closed session; delivering as a new message (update ${updateLabel})`,
          );
          return send(reroute.message, {
            ...options,
            state: stateWithBot(reroute.state as TState),
          });
        };
        return {
          cancel: source.cancel.bind(source),
          clear: source.clear.bind(source),
          compact: source.compact.bind(source),
          reset: source.reset.bind(source),
          respond,
          send,
        };
      };

      const wrappedArgs: RouteHandlerArgs<TState> = {
        ...args,
        from: wrappedFrom,
        resolveSession: (address) =>
          args.resolveSession(scopedAddress(address)),
        waitUntil: (task: Promise<unknown>) => {
          background.push(Promise.resolve(task));
        },
      };
      const invoke = () => handler(effectiveRequest, wrappedArgs);
      const response = await (resolvedBot
        ? withTelegramBot(resolvedBot, invoke)
        : invoke());

      if (!response.ok) return response;
      await Promise.allSettled(background);
      const handled = receiptContext.getStore()?.handled === true;
      if (accepted || handled) {
        if (accepted && prepared.assignmentIds.length > 0) {
          for (const assignmentId of prepared.assignmentIds) {
            try {
              await completeInboundPeerAssignment(assignmentId, {
                storeFile: options.assignmentsFile,
              });
            } catch (error) {
              console.error(
                "[telegram] не смог завершить запись поручения:",
                error,
              );
            }
          }
        }
        if (completionId !== null && authenticated && botId !== null) {
          try {
            await recordCompletedUpdate(completedFile, botId, completionId);
          } catch (error) {
            // Ход уже принят: ошибка ledger не должна вернуть 5xx и запустить тот же ход снова.
            console.error(
              "[telegram] не смог записать завершённый update:",
              error,
            );
          }
        }
        return new Response(null, {
          status: 204,
          headers: {
            [TELEGRAM_ACCEPTANCE_KIND_HEADER]: accepted ? "turn" : "handled",
          },
        });
      }
      if (closedSession) {
        return new Response("Telegram reply targeted a closed session", {
          status: 409,
          headers: {
            [TELEGRAM_ACCEPTANCE_KIND_HEADER]: TELEGRAM_CLOSED_SESSION_KIND,
          },
        });
      }
      return new Response("Telegram update was not accepted by Eve", {
        status: 503,
      });
    },
  );
  if (inFlightKey !== null) inFlightUpdates.set(inFlightKey, processing);
  try {
    return await processing;
  } finally {
    if (inFlightKey !== null && inFlightUpdates.get(inFlightKey) === processing)
      inFlightUpdates.delete(inFlightKey);
  }
}
