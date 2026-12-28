import type { ToolContext } from "eve/tools";
import {
  liveTelegramEnv,
  resolveTelegramBot,
} from "../../packages/telegram-bots/index.ts";
import { allowedTelegramUsers } from "./telegram-allowlist.ts";
import { isHelperTurn } from "./eve-auth.ts";
import { helperAuth } from "./helper-tool.ts";
import { helperWakeId, singleOutcome } from "./helper-outcome.ts";
import {
  deliveryFor,
  deliveryOf,
  validHelperAddress,
  getHelper,
  sameChat,
  ready,
  mutateHelpers,
  type HelperRow,
} from "./helper-store.ts";
import { recordReminderEffect } from "./reminder-progress.ts";
import { list } from "./reminder-store.ts";

const unavailable = () => {
  throw new Error(
    "Адрес фонового задания недоступен. Не отправляй в другой чат или тему.",
  );
};

// A helper has no Telegram chat attributes of its own. Never let it reach the
// notification fallback. Resolve both the worker and its wake from the saved job.
export async function backgroundFile(ctx: ToolContext) {
  const auth = ctx.session?.auth;
  const current = auth?.current?.attributes;
  const pair = [auth?.initiator, auth?.current];
  if (
    pair.some(
      (p) =>
        p?.authenticator === "iva-bearer" &&
        p.attributes?.iva_turn === "reminder",
    )
  ) {
    const id = current?.iva_reminder_id;
    const fired = current?.iva_fired_at;
    if (
      typeof id !== "string" ||
      typeof fired !== "string" ||
      !pair.every(
        (p) =>
          p?.authenticator === "iva-bearer" &&
          p.attributes?.iva_turn === "reminder" &&
          p.attributes.iva_reminder_id === id &&
          p.attributes.iva_fired_at === fired &&
          p.attributes.bot_id === current?.bot_id,
      )
    )
      return unavailable();
    const row = (await list()).find(
      (r) => r.id === id && String(r.firedAt) === fired,
    );
    if (
      !row ||
      row.firedAt === null ||
      row.delivered !== null ||
      (row.chat &&
        !row.chat.id.startsWith("-") &&
        !validHelperAddress(row.chat)) ||
      row.chat?.botId !== current?.bot_id ||
      (row.sessionId && row.sessionId !== ctx.session.id)
    )
      return unavailable();
    return {
      chat: row.chat,
      botId: row.chat?.botId,
      reserve: async (digest: string) =>
        !(
          await recordReminderEffect(row.id, {
            key: `file-attempt:${fired}:${digest}`,
          })
        ).alreadyRecorded,
    };
  }
  const worker = isHelperTurn(ctx);
  const wake = helperWakeId(current?.message_id);
  const read =
    !worker && ctx.session?.turn
      ? singleOutcome({
          sessionId: ctx.session.id,
          turnId: ctx.session.turn.id,
        })
      : undefined;
  if (read === null || (wake && read && read !== wake)) return unavailable();
  const id = worker ? current?.iva_helper : (wake ?? read);
  if (!worker && id === undefined) return;
  if (typeof id !== "string") return unavailable();
  const row = await getHelper(id);
  if (!row) return unavailable();
  const chat = row.chat;
  const receiver = chat.receiver;
  const bot = resolveTelegramBot(receiver?.botId, liveTelegramEnv());
  if (
    !bot?.botId ||
    (receiver && receiver.isPrimary !== bot.isPrimary) ||
    !allowedTelegramUsers().has(chat.id) ||
    !validHelperAddress(chat)
  )
    return unavailable();
  const parent = worker ? null : helperAuth(ctx);
  const allowed = (r: HelperRow) =>
    worker
      ? !!receiver &&
        !!r.run &&
        r.run.sessionId === ctx.session.id &&
        !r.stop &&
        pair.every(
          (p) =>
            p?.authenticator === "iva-bearer" &&
            p.principalType === "service" &&
            p.attributes?.iva_turn === "helper" &&
            p.attributes.iva_helper === id,
        )
      : (wake ? ready(r) : r.status === "finished") &&
        !!parent &&
        sameChat(parent, r.chat);
  if (!allowed(row)) return unavailable();
  return {
    chat,
    botId: bot.botId,
    // Reserve by content before POST; a timeout, crash or malformed response
    // must not let a replay (including the outcome turn) transmit it again.
    reserve: (digest: string) =>
      mutateHelpers((s) => {
        const live = s.rows.find((r) => r.id === id);
        if (
          !live ||
          !allowed(live) ||
          (wake && deliveryOf(s, live)?.attempted) ||
          !sameChat(live.chat, chat) ||
          live.createdAt !== row.createdAt
        )
          return unavailable();
        const files = (deliveryFor(s, live).files ??= []);
        if (files.some((f) => f.digest === digest) || files.length >= 20)
          return { save: false, value: false };
        files.push({ digest });
        return { save: true, value: true };
      }),
    confirm: (digest: string, message: number) =>
      mutateHelpers((s) => {
        const live = s.rows.find(
          (r) =>
            r.id === id &&
            r.createdAt === row.createdAt &&
            sameChat(r.chat, chat),
        );
        const file =
          live && deliveryOf(s, live)?.files?.find((f) => f.digest === digest);
        if (file) file.message = message;
        return { save: !!file, value: undefined };
      }),
  };
}
