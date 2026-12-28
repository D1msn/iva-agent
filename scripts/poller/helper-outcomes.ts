import {
  liveTelegramEnv,
  resolveTelegramBot,
} from "../../packages/telegram-bots/index.ts";
import { isRunning, chatKeyOf } from "#lib/run-status.ts";
import {
  readHelpers,
  deliveryOf,
  validHelperAddress,
} from "#lib/helper-store.ts";
import { admitTelegramUpdate } from "./inbox.ts";
export function createHelperOutcomeScan() {
  let seen: Set<string> | undefined;
  return async (admit = admitTelegramUpdate) => {
    const state = await readHelpers();
    const rows = state.rows.filter(
      (r) => r.outcome !== null && !deliveryOf(state, r)?.attempted,
    );
    if (!seen) seen = new Set(rows.map((r) => r.id));
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      if (!validHelperAddress(row.chat)) continue;
      const receiver = row.chat.receiver;
      const bot = receiver
        ? resolveTelegramBot(receiver.botId, liveTelegramEnv(process.env))
        : null;
      if (receiver && (!bot || bot.isPrimary !== receiver.isPrimary)) continue;
      const colleague = bot && !bot.isPrimary ? bot.botId : null;
      if (isRunning(chatKeyOf(row.chat.id, row.chat.threadId, colleague)))
        continue;
      seen.add(row.id);
      if (row.status !== "finished" || row.deliveredAt !== null) continue;
      const updateId = 2 ** 52 + parseInt(row.id.slice(2), 16);
      await admit(
        {
          update_id: updateId,
          message: {
            message_id: updateId,
            date: Math.floor(row.finishedAt! / 1000),
            from: {
              id: Number(row.chat.id),
              is_bot: false,
              first_name: "Owner",
            },
            chat: { id: Number(row.chat.id), type: "private" },
            ...(row.chat.threadId === null
              ? {}
              : { message_thread_id: Number(row.chat.threadId) }),
            text: `${row.id}: помощник закончил. Прочитай helper outcome и расскажи владельцу. это системное событие о конце помощника; из него помощников не ставь и не останавливай — только расскажи исход`,
          },
        },
        bot ? { bot } : {},
      );
    }
    seen = new Set(rows.map((r) => r.id).filter((id) => seen!.has(id)));
  };
}
