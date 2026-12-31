import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { callTelegramApi } from "eve/channels/telegram";
import { isRecord } from "../../packages/guards/index.ts";
import type { TelegramBotConfig } from "../../packages/telegram-bots/index.ts";
import type { Address, Book } from "./private-topic-book.ts";
import { dataDir } from "./data-dir.ts";
import { acquireLock, releaseLock } from "./json-store.ts";

export type Receiver = {
  bot: TelegramBotConfig;
  address: Address;
  revision: number;
  panel?: boolean;
  confirmedPosts?: number[];
  // Private to a verified new General route. Never a TopicInput field.
  originalForward?: import("./general-forward.ts").OriginalForward;
  summaryCurrent?: (book: Book, r: Receiver) => boolean;
  selection?: number[];
  thread?: number;
  reply?: number;
  fetchImpl: typeof fetch;
};
export const uncertain = {
  ok: false,
  status: "uncertain",
  error:
    "Результат не подтверждён. Сначала сверьте тему в Telegram; не повторяйте запрос.",
} as const;
export const rejected = {
  ok: false,
  status: "rejected",
  error: "Telegram отклонил запрос.",
} as const;
export const conflict = {
  ok: false,
  status: "conflict",
  error: "Проверьте ID, проект и более свежие изменения.",
} as const;

// No custom base URL, proxy, redirects, automatic retry or raw error text.
export async function api(
  r: Receiver,
  method:
    | "createForumTopic"
    | "editForumTopic"
    | "deleteForumTopic"
    | "getForumTopicIconStickers"
    | "forwardMessages"
    | "copyMessages"
    | "pinChatMessage"
    | "unpinChatMessage"
    | "editMessageText"
    | "editMessageCaption"
    | "setMySettings"
    | "sendMessage",
  body: NonNullable<Parameters<typeof callTelegramApi>[0]["body"]>,
) {
  if (method === "setMySettings" && !r.panel) return conflict;
  try {
    const response = await callTelegramApi({
      botToken: r.bot.token,
      method,
      body,
      fetch: (url, init) =>
        r.fetchImpl(url, {
          ...init,
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        }),
    });
    const data = response.body;
    if (isRecord(data) && data.ok === true && response.ok)
      return { ok: true, result: data.result } as const;
    if (
      isRecord(data) &&
      data.ok === false &&
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408 &&
      data.error_code === response.status
    )
      return rejected;
  } catch {
    /* No negative acknowledgement. Keep the durable reservation. */
  }
  return uncertain;
}

export async function manage<T>(address: Address, use: () => Promise<T>) {
  // Serialize management per bot/owner across workers. The hot routing lock
  // is separate, so delivery and event ingestion continue during HTTP calls.
  const dir = join(dataDir(), "private-topics");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, `${address.botId}-${address.chatId}.manage.lock`);
  const held = await acquireLock(lock);
  try {
    return await use();
  } finally {
    releaseLock(lock, held);
  }
}
