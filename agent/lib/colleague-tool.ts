import { z } from "zod";
import { Client, readTurnOutcome } from "eve/client";
import { isRecord } from "../../packages/guards/index.ts";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import {
  markTurnUntrustedData,
  type TurnContextLike,
} from "./owner-action-auth.ts";
import { sanitizeInbound } from "./security-gate.ts";
import { redactNotice } from "./outbox.ts";
import { parseTelegramDelivery } from "./telegram-delivery.ts";
import { localChannelUrl } from "./telegram-cancel-route.ts";
import {
  configuredTelegramBots,
  liveTelegramEnv,
  resolveTelegramBot,
  validTelegramBotId,
} from "../../packages/telegram-bots/index.ts";
import {
  localAssignment,
  sendColleagueAssignment,
  type ColleagueAssignmentRecord,
} from "./colleague-assignments.ts";
import {
  buildColleagueHireLink,
  COLLEAGUE_ROLES,
  COLLEAGUE_ROLE_SPECS,
  currentSettingsFile,
  isColleagueRole,
  isColleaguesEnabled,
  isModelProviderName,
  parseColleaguesConfig,
  recommendedModelForProvider,
  suggestColleagueModel,
  validColleagueModelName,
  withColleague,
  withColleagueHireProposal,
  withColleagueModel,
  type ColleagueEntry,
  type SuggestedColleagueModel,
} from "./colleagues.ts";
import { colleagueBotIdOfTurn, isHelperTurn } from "./eve-auth.ts";
import { MODEL_PROVIDER_NAMES } from "./model-provider.ts";
import { readSettings, updateSettings } from "./settings.ts";

export type ColleagueToolContext = TurnContextLike;

// Плоский object на проводе — без oneOf/anyOf/allOf в корне (scripts/tool-wire-schema.test.ts).
export const colleagueInputSchema = z.object({
  action: z
    .enum([
      "list",
      "suggest_model",
      "hire",
      "configure",
      "set_model",
      "delegate",
      "outcome",
    ])
    .describe(
      "list — показать опцию и коллег; suggest_model — предложить модель под роль; hire — собрать ссылку найма t.me/newbot/... для подтверждения владельцем; configure — задать роль и модель коллеги; set_model — сменить провайдера и модель коллеги; delegate — передать поручение другому боту личным сообщением (владелец увидит строку в чате коллеги); outcome — прочитать локальный итог по assignment.id из delegate (только личный чат владельца)",
    ),
  id: z
    .string()
    .optional()
    .describe("Для outcome: assignment.id из delegate, asg_…"),
  bot_id: z
    .string()
    .optional()
    .describe(
      "Числовой bot_id коллеги или Ивы (для configure, set_model, delegate)",
    ),
  role: z
    .enum(COLLEAGUE_ROLES)
    .optional()
    .describe("Роль коллеги: critic, programmer, researcher, secretary"),
  name: z
    .string()
    .optional()
    .describe("Отображаемое имя коллеги (необязательно)"),
  username: z
    .string()
    .optional()
    .describe(
      "Желаемый Telegram-ник нового бота-коллеги (для hire, оканчивается на bot, необязательно)",
    ),
  provider: z
    .enum(MODEL_PROVIDER_NAMES)
    .optional()
    .describe("Провайдер модели из MODEL_PROVIDER_NAMES"),
  model: z.string().optional().describe("Имя модели у выбранного провайдера"),
  task: z
    .string()
    .optional()
    .describe("Текст поручения боту-коллеге (для delegate)"),
});

export interface ColleagueHireOffer {
  readonly url: string;
  readonly manager_username: string;
  readonly bot_username: string;
  readonly display_name: string;
  readonly role: string;
  readonly provider: string;
  readonly model: string;
  readonly reason: string;
}

export type ColleagueToolResult =
  | {
      readonly ok: true;
      readonly enabled?: boolean;
      readonly colleagues?: readonly ColleagueEntry[];
      readonly configured_bots?: readonly {
        readonly bot_id: string;
        readonly username?: string;
      }[];
      readonly roles?: readonly {
        readonly role: string;
        readonly label_ru: string;
        readonly label_en: string;
      }[];
      readonly suggestion?: SuggestedColleagueModel;
      readonly colleague?: ColleagueEntry;
      readonly assignment?: ColleagueAssignmentRecord;
      readonly status?: "sent" | "accepted" | "ready" | "unavailable";
      readonly untrusted_text?: string;
      readonly truncated?: boolean;
      readonly hire?: ColleagueHireOffer;
    }
  | { readonly ok: false; readonly error: string };

/** Мутации коллег разрешены только в личном чате владельца (не в группе и не в Helper-ходе). */
export function isPrivateOwnerTurn(ctx?: ColleagueToolContext | null): boolean {
  const init = ctx?.session?.auth?.initiator;
  const current = ctx?.session?.auth?.current;
  if (isHelperTurn(ctx)) return false;
  return (
    init?.authenticator === "telegram-webhook" &&
    current?.authenticator === "telegram-webhook" &&
    init.principalType === "user" &&
    current.principalType === "user" &&
    init.attributes?.chat_type === "private" &&
    current.attributes?.chat_type === "private"
  );
}

/** Поручения между ботами разрешены в любом Telegram-ходе (личка, группа, межоботовая личка), кроме Helper. */
export function isTelegramBotTurn(ctx?: ColleagueToolContext | null): boolean {
  const init = ctx?.session?.auth?.initiator;
  const current = ctx?.session?.auth?.current;
  if (isHelperTurn(ctx)) return false;
  return (
    init?.authenticator === "telegram-webhook" &&
    current?.authenticator === "telegram-webhook"
  );
}

export function colleagueExecute(
  input: unknown,
  ctx?: ColleagueToolContext | null,
  deps: {
    readonly env?: NodeJS.ProcessEnv;
    readonly settingsFile?: string;
  } = {},
): ColleagueToolResult {
  const parsed = colleagueInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.message };
  }
  const env = deps.env ?? liveTelegramEnv(process.env);
  const settingsFile = deps.settingsFile ?? currentSettingsFile();
  const data = parsed.data;

  try {
    if (data.action === "list") {
      const config = parseColleaguesConfig(
        readSettings(settingsFile),
        () => {},
      );
      const configuredBots = configuredTelegramBots(env)
        .filter((bot) => !bot.isPrimary && bot.botId !== null)
        .map((bot) => ({
          bot_id: bot.botId as string,
          ...(bot.username ? { username: bot.username } : {}),
        }));
      return {
        ok: true,
        enabled: config.enabled,
        colleagues: Object.values(config.items),
        configured_bots: configuredBots,
        roles: COLLEAGUE_ROLES.map((role) => ({
          role,
          label_ru: COLLEAGUE_ROLE_SPECS[role].labelRu,
          label_en: COLLEAGUE_ROLE_SPECS[role].labelEn,
        })),
      };
    }

    if (data.action === "suggest_model") {
      if (!isColleagueRole(data.role)) {
        return {
          ok: false,
          error: `suggest_model requires role: one of ${COLLEAGUE_ROLES.join(", ")}`,
        };
      }
      return {
        ok: true,
        suggestion: suggestColleagueModel(data.role, env),
      };
    }

    if (data.action === "delegate" || data.action === "outcome") {
      return {
        ok: false,
        error: `${data.action} requires async execution via colleagueExecuteAsync`,
      };
    }

    if (!isPrivateOwnerTurn(ctx)) {
      return {
        ok: false,
        error:
          "Changing colleague configuration is allowed only in the owner's private chat.",
      };
    }

    if (data.action === "hire") {
      if (!isColleagueRole(data.role)) {
        return {
          ok: false,
          error: `hire requires role: one of ${COLLEAGUE_ROLES.join(", ")}`,
        };
      }
      const managerBotUsername = env.TELEGRAM_BOT_USERNAME?.trim() ?? "";
      const lang =
        (env.AGENT_LANGUAGE ?? "ru").trim().toLowerCase() === "en"
          ? "en"
          : "ru";
      const link = buildColleagueHireLink({
        managerBotUsername,
        role: data.role,
        username: data.username,
        name: data.name,
        lang,
      });
      const suggestion = suggestColleagueModel(data.role, env);
      const provider = data.provider ?? suggestion.provider;
      if (!isModelProviderName(provider)) {
        return {
          ok: false,
          error: `Invalid provider; expected one of: ${MODEL_PROVIDER_NAMES.join(", ")}`,
        };
      }
      const model =
        data.model?.trim() ||
        recommendedModelForProvider(data.role, provider, env) ||
        "";
      if (!validColleagueModelName(model)) {
        return {
          ok: false,
          error: `hire requires model for provider ${provider}`,
        };
      }
      updateSettings(
        (current) =>
          withColleagueHireProposal(current, {
            botUsername: link.botUsername,
            role: data.role!,
            provider,
            model,
            name: link.displayName,
          }),
        settingsFile,
      );
      return {
        ok: true,
        suggestion,
        hire: {
          url: link.url,
          manager_username: link.managerUsername,
          bot_username: link.botUsername,
          display_name: link.displayName,
          role: data.role,
          provider,
          model,
          reason: suggestion.reason,
        },
      };
    }

    if (data.action === "configure") {
      const botId = data.bot_id?.trim() ?? "";
      if (!validTelegramBotId(botId)) {
        return {
          ok: false,
          error: "configure requires numeric bot_id of the colleague bot",
        };
      }
      if (!isColleagueRole(data.role)) {
        return {
          ok: false,
          error: `configure requires role: one of ${COLLEAGUE_ROLES.join(", ")}`,
        };
      }
      const suggestion = suggestColleagueModel(data.role, env);
      const provider = data.provider ?? suggestion.provider;
      if (!isModelProviderName(provider)) {
        return {
          ok: false,
          error: `Invalid provider; expected one of: ${MODEL_PROVIDER_NAMES.join(", ")}`,
        };
      }
      const model =
        data.model?.trim() ||
        recommendedModelForProvider(data.role, provider, env) ||
        "";
      if (!validColleagueModelName(model)) {
        return {
          ok: false,
          error: `configure requires model for provider ${provider}`,
        };
      }
      const next = updateSettings(
        (current) =>
          withColleague(current, {
            botId,
            role: data.role!,
            provider,
            model,
            ...(data.name ? { name: data.name } : {}),
          }),
        settingsFile,
      );
      const updated = parseColleaguesConfig(next, () => {}).items[botId];
      return { ok: true, colleague: updated, suggestion };
    }

    // set_model
    const botId = data.bot_id?.trim() ?? "";
    if (!validTelegramBotId(botId)) {
      return {
        ok: false,
        error: "set_model requires numeric bot_id of the colleague bot",
      };
    }
    const provider = data.provider;
    if (!isModelProviderName(provider)) {
      return {
        ok: false,
        error: `set_model requires provider: one of ${MODEL_PROVIDER_NAMES.join(", ")}`,
      };
    }
    const model = data.model?.trim() ?? "";
    if (!validColleagueModelName(model)) {
      return {
        ok: false,
        error: "set_model requires a non-empty model name",
      };
    }
    const next = updateSettings(
      (current) => withColleagueModel(current, botId, provider, model),
      settingsFile,
    );
    const updated = parseColleaguesConfig(next, () => {}).items[botId];
    return { ok: true, colleague: updated };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// A bot ID in tool input is never an identity. Both principals must be the
// owner in the initiating bot's private chat, not a peer, group or background job.
async function assignmentOutcome(
  id: string,
  ctx: ColleagueToolContext | null | undefined,
  deps: {
    env?: NodeJS.ProcessEnv;
    settingsFile?: string;
    storeFile?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<ColleagueToolResult> {
  const env = deps.env ?? liveTelegramEnv();
  const owner = ownerChat(env);
  const session = ctx?.session;
  const denied = {
    ok: false,
    error: "Assignment not found or access denied.",
  } as const;
  const unavailable = { ok: true, status: "unavailable" } as const;
  if (
    !owner ||
    !session?.id ||
    !session.turn?.id ||
    !isPrivateOwnerTurn(ctx) ||
    !isColleaguesEnabled(deps.settingsFile)
  )
    return denied;
  const sender = resolveTelegramBot(null, env)?.botId;
  if (!sender) return denied;
  for (const p of [session.auth?.initiator, session.auth?.current]) {
    const a = p?.attributes;
    if (
      a?.chat_id !== owner ||
      a.user_id !== owner ||
      p?.principalId !== `telegram:${owner}` ||
      (a.bot_id !== undefined && a.bot_id !== sender) ||
      a.peer_bot_id !== undefined ||
      (a.iva_turn !== undefined && a.iva_turn !== "chat") ||
      a.untrusted_source
    )
      return denied;
  }
  try {
    const row = await localAssignment(id, sender, deps.storeFile);
    if (!row || !resolveTelegramBot(row.toBotId, env)) return denied;
    const ref = row.replyTurn;
    if (!ref) {
      if (row.replyDelivery || row.phase === "failed") return unavailable;
      return { ok: true, status: row.phase === "done" ? "accepted" : "sent" };
    }
    const bearer = env.ASSISTANT_BEARER?.trim();
    if (!bearer) return unavailable;
    const host = new URL(localChannelUrl("", env));
    if (!["127.0.0.1", "localhost", "[::1]"].includes(host.hostname))
      return unavailable;
    const client = new Client({
      host: host.origin,
      auth: { bearer },
      fetch: deps.fetchImpl,
    });
    const { events } = await client.sessions
      .attach(ref.sessionId)
      .snapshot({ signal: AbortSignal.timeout(10_000) });
    const finals = events.filter(
      (e) =>
        (e.type === "turn.completed" ||
          e.type === "turn.failed" ||
          e.type === "turn.cancelled") &&
        e.data.turnId === ref.turnId,
    );
    const final = finals[0];
    const peer = final?.meta?.peerAssignment;
    if (
      finals.length !== 1 ||
      final.type !== "turn.completed" ||
      final.data.sessionId !== ref.sessionId ||
      !isRecord(peer) ||
      peer.id !== row.id ||
      peer.fromBotId !== sender ||
      peer.toBotId !== row.toBotId
    )
      return unavailable;
    const outcome = readTurnOutcome(final.data.outcome);
    if (outcome?.kind !== "text") return unavailable;
    const clean = sanitizeInbound(
      redactNotice(parseTelegramDelivery(outcome.text).text),
      8000,
    );
    if (clean.blocked || !clean.text.trim()) return unavailable;
    markTurnUntrustedData(session.id, session.turn.id);
    return {
      ok: true,
      status: "ready",
      untrusted_text: clean.text,
      ...(clean.truncatedChars ? { truncated: true } : {}),
    };
  } catch {
    // Never return the bearer, snapshot, another event, or transport details.
    return unavailable;
  }
}

export async function colleagueExecuteAsync(
  input: unknown,
  ctx?: ColleagueToolContext | null,
  deps: {
    readonly env?: NodeJS.ProcessEnv;
    readonly settingsFile?: string;
    readonly storeFile?: string;
    readonly apiBaseUrl?: string;
    readonly fetchImpl?: typeof fetch;
    readonly ownerChatId?: string | null;
    readonly now?: () => number;
  } = {},
): Promise<ColleagueToolResult> {
  const parsed = colleagueInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.message };
  }
  if (parsed.data.action === "outcome") {
    return assignmentOutcome(parsed.data.id ?? "", ctx, deps);
  }
  if (parsed.data.action !== "delegate") {
    return colleagueExecute(input, ctx, deps);
  }
  if (!isTelegramBotTurn(ctx)) {
    return {
      ok: false,
      error:
        "Delegating tasks between bots is allowed only during a Telegram turn.",
    };
  }
  const env = deps.env ?? process.env;
  const fromBotId =
    colleagueBotIdOfTurn(ctx, env) ?? resolveTelegramBot(null, env)?.botId;
  if (!fromBotId) {
    return {
      ok: false,
      error: "Cannot determine sender bot ID for delegation.",
    };
  }
  const toBotId = parsed.data.bot_id?.trim() ?? "";
  if (!validTelegramBotId(toBotId)) {
    return {
      ok: false,
      error: "delegate requires numeric bot_id of the recipient bot",
    };
  }
  const task = parsed.data.task?.trim() ?? "";
  if (!task) {
    return { ok: false, error: "delegate requires a non-empty task" };
  }
  const sent = await sendColleagueAssignment({
    fromBotId,
    toBotId,
    task,
    ownerChatId: deps.ownerChatId,
    env,
    settingsFile: deps.settingsFile,
    storeFile: deps.storeFile,
    apiBaseUrl: deps.apiBaseUrl,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
  });
  return sent.ok
    ? { ok: true, assignment: sent.assignment }
    : { ok: false, error: sent.error };
}
