// A Telegram address book, not a second session store. No message bodies or
// callback payloads. An absent binding is different from a confirmed root.
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, isSafeInteger } from "../../packages/guards/index.ts";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import {
  botIdFromUpdate,
  validTelegramBotId,
  type TelegramBotConfig,
} from "../../packages/telegram-bots/index.ts";
import { telegramCommand } from "../../packages/telegram-bots/address.ts";
import { dataDir } from "./data-dir.ts";
import { acquireLock, releaseLock, saveJsonAtomic } from "./json-store.ts";
import { TELEGRAM_BUTTON_TAP_FIELD } from "./telegram-parts.ts";

type Raw = Record<string, unknown>;
type Bot = Pick<TelegramBotConfig, "isPrimary" | "botId" | "username">;
type Address = { botId: string; chatId: string };
type Topic = number | null;
type Book = { version: 1; topics: number[]; messages: Record<string, Topic> };
const positive = (n: unknown): n is number =>
  isSafeInteger(n) && n > 0 && n < 2 ** 52;
const named = (n: unknown): n is number => positive(n) && n !== 1;
const scope = (
  bot: Bot | null,
  chatId: unknown,
  env: NodeJS.ProcessEnv,
): Address | undefined => {
  if (
    !bot?.isPrimary ||
    !validTelegramBotId(bot.botId) ||
    !positive(Number(chatId)) ||
    String(chatId) !== ownerChat(env) ||
    env.TELEGRAM_PRIVATE_TOPICS === "off"
  )
    return;
  return { botId: bot.botId, chatId: String(chatId) };
};

// One atomic, bounded index per primary bot/owner pair, shared with the bridge.
async function edit<T>(addr: Address, use: (book: Book) => T): Promise<T> {
  const dir = join(dataDir(), "private-topics");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${addr.botId}-${addr.chatId}.json`);
  const lock = file + ".lock";
  const held = await acquireLock(lock);
  try {
    // Keep damaged state in place: the next attempt must not turn a failed
    // lookup into a fresh root conversation.
    const source = await readFile(file, "utf8").catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      },
    );
    const book: Book =
      source === null
        ? { version: 1, topics: [], messages: {} }
        : (JSON.parse(source) as Book);
    if (
      book?.version !== 1 ||
      !Array.isArray(book.topics) ||
      !book.topics.every(named) ||
      !isRecord(book.messages) ||
      !Object.entries(book.messages).every(
        ([key, v]) =>
          positive(Number(key)) &&
          String(Number(key)) === key &&
          (v === null || named(v)),
      )
    )
      throw new Error("Invalid private topic index");
    const before = JSON.stringify(book);
    const value = use(book);
    if (JSON.stringify(book) !== before) {
      // Telegram message IDs increase within a chat; prune by ID, never by activity.
      const ids = Object.keys(book.messages)
        .map(Number)
        .sort((a, b) => a - b);
      for (const id of ids.slice(0, -2048)) delete book.messages[id];
      await saveJsonAtomic(file, book, { mode: 0o600 });
    }
    return value;
  } finally {
    releaseLock(lock, held);
  }
}
function bind(book: Book, id: number, topic: Topic) {
  if (topic !== null && !book.topics.includes(topic)) book.topics.push(topic);
  book.messages[id] = topic;
}

// Successful Bot API response (including a native question's confirmed ID).
// A local write failure must never cause a duplicate Telegram post.
export async function rememberPrivatePost(
  bot: Bot | null,
  chatId: string,
  thread: Topic,
  raw: unknown,
  env = process.env,
) {
  const addr = scope(bot, chatId, env);
  if (
    !addr ||
    (thread !== null && !named(thread)) ||
    !isRecord(raw) ||
    raw.ok !== true ||
    !isRecord(raw.result)
  )
    return;
  const result = raw.result;
  const id = Number(result.message_id);
  if (
    !positive(id) ||
    (result.chat !== undefined &&
      (!isRecord(result.chat) ||
        String(result.chat.id) !== chatId ||
        result.chat.type !== "private")) ||
    (result.from !== undefined &&
      (!isRecord(result.from) ||
        String(result.from.id) !== addr.botId ||
        result.from.is_bot !== true)) ||
    (result.message_thread_id !== undefined &&
      result.message_thread_id !== (thread ?? 1))
  )
    return;
  try {
    await edit(addr, (book) => bind(book, id, thread));
  } catch {
    console.warn(
      "[telegram] private delivery confirmed; topic index unavailable",
    );
  }
}

export type TopicChoice = { chatId: string; text: string; callbackId?: string };
function choice(
  addr: Address,
  bot: Bot,
  topics: number[],
  callback: Raw | null,
): TopicChoice {
  if (callback)
    return {
      chatId: addr.chatId,
      callbackId: String(callback.id),
      text: "В какой теме продолжить? Откройте её и напишите там.",
    };
  const username = bot.username?.replace(/^@/u, "");
  const links =
    username && /^[a-zA-Z0-9_]{5,32}$/u.test(username)
      ? topics.slice(0, 8).map((id) => `https://t.me/${username}/${id}`)
      : [];
  return {
    chatId: addr.chatId,
    text: [
      "В какой теме продолжить? Откройте нужную тему и повторите сообщение там. Для общего чата ответьте на это сообщение.",
      ...links,
    ].join("\n"),
  };
}
function hasForeignOrigin(raw: Raw) {
  return [
    "forward_origin",
    "forward_from",
    "forward_from_chat",
    "sender_chat",
    "external_reply",
    "business_connection_id",
    "via_bot",
  ].some((k) => raw[k] !== undefined);
}
function originalTopic(
  raw: Raw,
  addr: Address,
  book: Book,
  button: boolean,
): Topic | undefined {
  if (
    !positive(raw.message_id) ||
    !isRecord(raw.chat) ||
    raw.chat.type !== "private" ||
    String(raw.chat.id) !== addr.chatId ||
    hasForeignOrigin(raw)
  )
    return;
  const author = raw.from;
  if (
    !isRecord(author) ||
    !(
      (author.is_bot === true && String(author.id) === addr.botId) ||
      (!button && author.is_bot === false && String(author.id) === addr.chatId)
    )
  )
    return;
  const saved = book.messages[raw.message_id];
  const wire = raw.message_thread_id;
  if (wire !== undefined && !positive(wire)) return;
  const topic =
    isRecord(raw.forum_topic_created) && named(raw.message_id)
      ? raw.message_id
      : named(wire) && raw.is_topic_message !== false
        ? wire
        : undefined;
  if (
    saved !== undefined &&
    ((topic !== undefined && saved !== topic) || (wire === 1 && saved !== null))
  )
    return;
  if (saved !== undefined) return saved;
  if (topic !== undefined) return topic;
  if (wire === 1 || raw.is_topic_message === false) return null;
  return;
}

// Mutate only the authenticated Telegram envelope, before choosing a queue,
// control target or Eve continuation. Never infer a topic from recent traffic.
export async function routePrivateTopic(
  update: Raw,
  bot: Bot | null,
  env = process.env,
): Promise<TopicChoice | undefined> {
  const cb = isRecord(update.callback_query) ? update.callback_query : null;
  const msg = cb ? cb.message : update.message;
  if (
    !bot ||
    !isRecord(msg) ||
    !isRecord(msg.chat) ||
    msg.chat.type !== "private" ||
    botIdFromUpdate(update) !== null ||
    (cb && update.message !== undefined) ||
    !isSafeInteger(update.update_id) ||
    update.update_id < 0 ||
    update.update_id >= 2 ** 52 ||
    !positive(msg.message_id) ||
    Array.isArray(msg.iva_parts) ||
    msg[TELEGRAM_BUTTON_TAP_FIELD] === true
  )
    return;
  const addr = scope(bot, msg.chat.id, env);
  const from = cb ? cb.from : msg.from;
  if (
    !addr ||
    !isRecord(from) ||
    from.is_bot !== false ||
    from.id !== msg.chat.id
  )
    return;
  if (
    cb &&
    (!isRecord(msg.from) ||
      msg.from.is_bot !== true ||
      String(msg.from.id) !== addr.botId ||
      typeof cb.id !== "string" ||
      typeof cb.data !== "string" ||
      cb.data.startsWith("iva_"))
  )
    return;
  const wire = msg.message_thread_id;
  const reply = isRecord(msg.reply_to_message) ? msg.reply_to_message : null;
  const explicit =
    named(wire) &&
    msg.is_topic_message !== false &&
    !(
      reply &&
      wire === reply.message_id &&
      msg.is_topic_message !== true &&
      !reply.forum_topic_created
    );
  const general =
    wire === 1 || (wire === undefined && msg.is_topic_message === false);
  const id = msg.message_id;
  const service =
    isRecord(msg.forum_topic_created) || isRecord(msg.forum_topic_edited);
  try {
    return await edit(addr, (book) => {
      const active =
        env.TELEGRAM_PRIVATE_TOPICS === "on" ||
        book.topics.length > 0 ||
        reply?.message_thread_id !== undefined ||
        reply?.is_topic_message === true ||
        msg.is_topic_message === true ||
        wire !== undefined;
      const ask = () => choice(addr, bot, book.topics, cb);
      if (wire !== undefined && !positive(wire)) return ask();
      let target: Topic | undefined;
      if (cb && hasForeignOrigin(msg)) return ask();
      if (
        cb &&
        explicit &&
        book.messages[id] !== undefined &&
        book.messages[id] !== wire
      )
        return ask();
      if (explicit) target = wire;
      else if (cb) target = originalTopic(msg, addr, book, true);
      else if (reply && !hasForeignOrigin(msg))
        target = originalTopic(reply, addr, book, false);
      else if (general) target = null;
      else if (!service && !telegramCommand(msg)?.control && active)
        return ask();
      if (target === undefined) {
        if (!active && !service) return;
        if (
          service ||
          (!cb && !reply && telegramCommand(msg)?.control && wire === undefined)
        )
          return;
        return ask();
      }
      if (!cb && !hasForeignOrigin(msg)) {
        bind(book, id, target);
        if (reply && !explicit && positive(reply.message_id))
          bind(book, reply.message_id, target);
      }
      if (target === null) Reflect.deleteProperty(msg, "message_thread_id");
      else msg.message_thread_id = target;
      return;
    });
  } catch {
    console.warn("[telegram] private topic index unavailable");
    if (explicit) return;
    if (general && !reply && !cb) {
      Reflect.deleteProperty(msg, "message_thread_id");
      return;
    }
    return choice(addr, bot, [], cb);
  }
}
