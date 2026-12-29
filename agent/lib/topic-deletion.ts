import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./data-dir.ts";
import { createHash, randomBytes } from "node:crypto";
import { isRecord } from "../../packages/guards/index.ts";
import { resolveTelegramBot } from "../../packages/telegram-bots/index.ts";
import { noticeSender } from "./outbox.ts";
import { chatKeyOf, getChatStatus } from "./run-status.ts";
import {
  bind,
  edit,
  named,
  key,
  safeLabel,
  scope,
  type Address,
  type Book,
} from "./private-topic-book.ts";
import { privatePostId } from "./private-topics.ts";
import {
  api,
  manage,
  conflict,
  uncertain,
  type Receiver,
} from "./topic-api.ts";

const ttl = 120_000;
const stale =
  "Эта кнопка недействительна или уже использована. Нового удаления нет.";
const unknown =
  "Результат не подтверждён. Проверьте тему в Telegram. Не повторяйте удаление.";
type Preview = NonNullable<Book["deletion"]>;
const active = (issued: number, now = Date.now()) =>
  now >= issued && now - issued < ttl;
const stopped = (address: Address, thread: number | null) =>
  getChatStatus(chatKeyOf(address.chatId, thread))?.wasCancelled === true;

function destination(book: Book, id: number, request: number, byName: boolean) {
  const row = book.labels?.[id];
  if (
    !named(id) ||
    !book.topics.includes(id) ||
    book.removed?.[id] ||
    !row?.name ||
    safeLabel(row.name) !== row.name ||
    !row.event ||
    (byName &&
      book.topics.some(
        (other) =>
          other !== id &&
          key(book.labels?.[other]?.name ?? "") === key(row.name!),
      )) ||
    row.renameAttempt?.status === "uncertain" ||
    row.iconAttempt?.status === "uncertain" ||
    Math.max(
      row.event,
      row.projectEvent ?? 0,
      row.iconEvent ?? 0,
      row.archiveEvent ?? 0,
      row.closeEvent ?? 0,
    ) > request ||
    (Number.isInteger(request)
      ? book.latestOwner !== request
      : (book.latestOwner ?? 0) > request || book.panel?.clock !== request)
  )
    return;
  return {
    name: row.name,
    revision: JSON.stringify(row),
    text: `Удалить тему «${row.name}» (ID ${id})?\nВся история сообщений этой темы в Telegram будет удалена безвозвратно. Подтверждение действует 2 минуты.`,
  };
}

// Neither the callback nonce nor the text is stored in the catalogue. Bind
// the token to the receipt, source, target revision and expiry, not a session.
function digest(
  address: Address,
  p: Omit<Preview, "digest">,
  revision: string,
  nonce: string,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        address.botId,
        address.chatId,
        p.request,
        p.thread,
        p.id,
        p.post,
        p.issued,
        p.byName,
        revision,
        nonce,
      ]),
    )
    .digest("hex");
}

export async function previewDeletion(
  r: Receiver,
  id: number,
  target: string,
  live: () => boolean,
) {
  const { address, revision: request } = r;
  // Panel previews go to the selected named topic, not General. No invented
  // inbound post: the reserved catalogue revision is the request receipt.
  const thread = r.panel ? id : (r.thread ?? null);
  const byName = !/^\d+$/u.test(target);
  const selected = await edit(address, (book) => {
    const topic = destination(book, id, request, byName);
    if (!topic || (!r.panel && book.messages[request] !== thread)) return;
    if (byName ? key(target) === key(topic.name) : target === String(id))
      return topic;
  });
  if (!selected) return conflict;
  const nonce = randomBytes(16).toString("hex");
  const issued = Date.now();
  let response: Awaited<ReturnType<typeof api>> | undefined;
  const show = noticeSender(async (text) => {
    if (text !== selected.text || !live() || stopped(address, thread)) return;
    response = await api(r, "sendMessage", {
      chat_id: address.chatId,
      ...(thread === null ? {} : { message_thread_id: thread }),
      text,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Отмена", callback_data: `iva_td:no:${nonce}` },
            { text: `Удалить ID ${id}`, callback_data: `iva_td:yes:${nonce}` },
          ],
        ],
      },
    });
  });
  await show(selected.text);
  if (!response?.ok) return response ?? conflict;
  const post = privatePostId(response, address.botId, address.chatId, thread);
  if (
    !post ||
    post <= request ||
    !isRecord(response.result) ||
    response.result.text !== selected.text
  )
    return uncertain;
  return edit(address, (book) => {
    if (
      !live() ||
      !active(issued) ||
      stopped(address, thread) ||
      destination(book, id, request, byName)?.revision !== selected.revision ||
      !bind(book, post, thread)
    )
      return conflict;
    const receipt = { request, thread, id, post, issued, byName };
    book.deletion = {
      ...receipt,
      digest: digest(address, receipt, selected.revision, nonce),
    };
    return {
      ok: true,
      status: "awaiting_confirmation",
      id,
      name: selected.name,
    };
  });
}

// Only the authenticated ingress path, never a tool, can spend a preview.
export async function confirmTopicDeletion(
  address: Address,
  data: string,
  msg: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
) {
  const action = /^iva_td:(yes|no):([a-f0-9]{32})$/u.exec(data);
  const bot = resolveTelegramBot(null, env);
  if (
    !action ||
    !bot ||
    scope(bot, address.chatId, env)?.botId !== address.botId
  )
    return stale;
  try {
    return await manage(address, async () => {
      const p = await edit(address, (book) => {
        const preview = book.deletion;
        if (!preview || preview.post !== msg.message_id) return;
        // Consume even a mismatched tap on this exact post. A delayed tap
        // on a different post must never consume the next confirmation.
        // A paused worker can outlive a file-lock lease (or the wall
        // clock can jump). Exclusive creation, with no expiry or reclaim,
        // gives just one spender even if both readers saw the same JSON.
        mkdirSync(
          join(
            dataDir(),
            "private-topics",
            `${address.botId}-${address.chatId}-${preview.request}.spent`,
          ),
          { mode: 0o700 },
        );
        delete book.deletion;
        const { id, request, thread, post, issued } = preview;
        const topic = destination(book, id, request, preview.byName);
        if (
          !topic ||
          !active(issued) ||
          stopped(address, thread) ||
          book.messages[post] !== thread ||
          (Number.isInteger(request)
            ? book.messages[request] !== thread
            : thread !== id) ||
          !privatePostId(
            { ok: true, result: msg },
            address.botId,
            address.chatId,
            thread,
          ) ||
          msg.text !== topic.text ||
          msg.date === 0 ||
          digest(address, preview, topic.revision, action[2]) !== preview.digest
        )
          return;
        if (action[1] === "no") return "cancelled";
        (book.removed ??= {})[id] = "uncertain";
        return preview;
      });
      if (!p) return stale;
      if (p === "cancelled") return "Удаление отменено.";
      const { id, request, issued, thread } = p;
      if (!active(issued) || stopped(address, thread)) return stale;
      const result = await api(
        { bot, address, revision: request, fetchImpl },
        "deleteForumTopic",
        {
          chat_id: address.chatId,
          message_thread_id: id,
        },
      );
      if (!result.ok && result.status !== "rejected") return unknown;
      if (result.ok && result.result !== true) return unknown;
      return edit(address, (book) => {
        if (book.removed?.[id] !== "uncertain") return unknown;
        if (!result.ok) {
          delete book.removed[id];
          return "Telegram отклонил удаление темы.";
        }
        book.removed[id] = "deleted";
        book.topics = book.topics.filter((n) => n !== id);
        if (book.labels) delete book.labels[id];
        for (const [k, v] of Object.entries(book.messages))
          if (v === id) delete book.messages[k];
        return `Тема ID ${id} и история сообщений в Telegram удалены.`;
      });
    });
  } catch {
    return unknown;
  }
}
