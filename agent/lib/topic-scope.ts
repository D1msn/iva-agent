// Keep native Stop available without loading the catalogue or outbound gate.
import { isSafeInteger } from "../../packages/guards/index.ts";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import {
  validTelegramBotId,
  type TelegramBotConfig,
} from "../../packages/telegram-bots/index.ts";

export type Bot = Pick<TelegramBotConfig, "isPrimary" | "botId" | "username">;
export type Address = { botId: string; chatId: string };
export const positive = (n: unknown): n is number =>
  isSafeInteger(n) && n > 0 && n < 2 ** 52;
export const named = (n: unknown): n is number => positive(n) && n !== 1;
export const scope = (
  bot: Bot | null,
  chatId: unknown,
  env: NodeJS.ProcessEnv,
): Address | undefined => {
  if (
    !bot?.isPrimary ||
    !validTelegramBotId(bot.botId) ||
    !positive(Number(chatId)) ||
    String(Number(chatId)) !== String(chatId) ||
    String(chatId) !== ownerChat(env) ||
    env.TELEGRAM_PRIVATE_TOPICS === "off"
  )
    return;
  return { botId: bot.botId, chatId: String(chatId) };
};
