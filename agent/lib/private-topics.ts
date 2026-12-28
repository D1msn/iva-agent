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
import {
  hasInboundAttackSignal,
  sanitizeInbound,
  scanOutbound,
} from "./security-gate.ts";
import { dataDir } from "./data-dir.ts";
import { acquireLock, releaseLock, saveJsonAtomic } from "./json-store.ts";
import { mediaFromRaw, TELEGRAM_BUTTON_TAP_FIELD } from "./telegram-parts.ts";

type Raw = Record<string, unknown>;
type Bot = Pick<TelegramBotConfig, "isPrimary" | "botId" | "username">;
type Address = { botId: string; chatId: string };
type Topic = number | null;
type Label = { name: string; event: number };
type Book = {
  version: 1;
  topics: number[];
  messages: Record<string, Topic>;
  labels?: Record<string, Label>;
};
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
      (book.labels !== undefined &&
        (!isRecord(book.labels) ||
          !Object.entries(book.labels).every(
            ([k, v]) =>
              book.topics.includes(Number(k)) &&
              isRecord(v) &&
              positive(v.event) &&
              typeof v.name === "string" &&
              v.name.length <= 256,
          ))) ||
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
function safeLabel(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    !/^[\p{L}\p{N}\p{M}\p{So} ()+_.,—-]+$/u.test(value) ||
    /\.[^ ]/u.test(value)
  )
    return;
  const filtered = sanitizeInbound(value, 256);
  if (
    hasInboundAttackSignal(filtered) ||
    filtered.text !== value ||
    scanOutbound(value).findings.length
  )
    return;
  return value.normalize("NFC").trim().replace(/ +/gu, " ") || undefined;
}
function listing(
  addr: Address,
  bot: Bot,
  book: Book,
  query: string | undefined,
): TopicChoice {
  const username = bot.username?.replace(/^@/u, "");
  const link = (id: number) =>
    username && /^[a-zA-Z0-9_]{5,32}$/u.test(username)
      ? ` https://t.me/${username}/${id}`
      : "";
  const filter = query
    ?.normalize("NFC")
    .toLowerCase()
    .trim()
    .replace(/ +/gu, " ");
  const lines: string[] = [];
  for (const id of book.topics) {
    const name = safeLabel(book.labels?.[id]?.name);
    if (filter && filter !== String(id) && filter !== name?.toLowerCase())
      continue;
    lines.push(`${name ?? "Без названия"} (${id})${link(id)}`);
  }
  const ask = query === undefined;
  const title = ask
    ? "В какой теме продолжить? Откройте нужную тему и повторите сообщение там. Для общего чата ответьте на это сообщение."
    : filter && lines.length > 1
      ? "Совпадений несколько. Какую тему открыть?"
      : lines.length
        ? "Известные темы:"
        : "Такая тема пока не известна. Откройте её и напишите там.";
  return {
    chatId: addr.chatId,
    text: [
      title,
      ...lines.slice(0, 8),
      ...(lines.length > 8 ? ["Для поиска: /topics название или номер."] : []),
    ].join("\n"),
  };
}
function choice(
  addr: Address,
  bot: Bot,
  book: Book,
  callback: Raw | null,
): TopicChoice {
  if (callback)
    return {
      chatId: addr.chatId,
      callbackId: String(callback.id),
      text: "В какой теме продолжить? Откройте её и напишите там.",
    };
  return listing(addr, bot, book, undefined);
}
function hasForeignOrigin(raw: Raw) {
  return [
    "forward_origin",
    "forward_from",
    "forward_from_chat",
    "forward_sender_name",
    "is_automatic_forward",
    "guest_query_id",
    "sender_business_bot",
    "sender_chat",
    "external_reply",
    "business_connection_id",
    "via_bot",
  ].some((k) => raw[k] !== undefined);
}

// Bot API omits BOTH topic fields on a new General post. Missing fields
// on a reply, quoted original or button are not evidence of General.
function freshGeneralPost(msg: Raw): boolean {
  return (
    msg.message_thread_id === undefined &&
    msg.is_topic_message === undefined &&
    !hasForeignOrigin(msg) &&
    msg.quote === undefined &&
    msg.direct_messages_topic === undefined &&
    msg.web_app_data === undefined &&
    msg.edit_date === undefined &&
    !Object.keys(msg).some(
      (key) =>
        msg[key] !== undefined &&
        (key.startsWith("reply_") || key.startsWith("iva_")),
    ) &&
    ((typeof msg.text === "string" && !!msg.text.trim()) ||
      (typeof msg.caption === "string" && !!msg.caption.trim()) ||
      isRecord(msg.rich_message) ||
      isRecord(msg.location) ||
      mediaFromRaw(msg) !== null)
  );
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
  const created = isRecord(raw.forum_topic_created);
  if (
    created &&
    (!named(raw.message_id) || (wire !== undefined && wire !== raw.message_id))
  )
    return;
  let topic: Topic | undefined = saved;
  if (created) topic = raw.message_id;
  else if (wire !== undefined) topic = wire === 1 ? null : wire;
  else if (raw.is_topic_message === false) topic = null;
  if (saved !== undefined && topic !== saved) return;
  if (topic === null && raw.is_topic_message === true) return;
  if (named(topic) && raw.is_topic_message === false) return;
  return topic;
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
  // These envelopes are only metadata, not new conversation turns.
  if (
    !cb &&
    (msg.forum_topic_closed !== undefined ||
      msg.forum_topic_reopened !== undefined ||
      msg.general_forum_topic_hidden !== undefined ||
      msg.general_forum_topic_unhidden !== undefined ||
      msg.pinned_message !== undefined ||
      msg.message_auto_delete_timer_changed !== undefined)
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
      // Service messages normally fail the content check. Record only the
      // owner's authenticated metadata before that check, never use a name
      // as authority and never promote service text to a model instruction.
      if (
        !cb &&
        !hasForeignOrigin(msg) &&
        !reply &&
        service &&
        msg.text === undefined &&
        msg.caption === undefined
      ) {
        const created = isRecord(msg.forum_topic_created);
        const data = created ? msg.forum_topic_created : msg.forum_topic_edited;
        const topic = wire ?? (created ? id : undefined);
        if (named(topic) && isRecord(data) && (!created || topic === id)) {
          bind(book, id, topic);
          const prev = book.labels?.[topic];
          if (
            data.name !== undefined &&
            (!prev || (!created && prev.event < id))
          ) {
            book.labels ??= {};
            book.labels[topic] = {
              event: id,
              name: safeLabel(data.name) ?? "",
            };
          }
        }
        return;
      }
      if (
        !cb &&
        !hasForeignOrigin(msg) &&
        !reply &&
        typeof msg.text === "string"
      ) {
        const command = /^\/topics(?: +([^\r\n]{1,256}))? *$/u.exec(msg.text);
        if (command) {
          if (explicit) bind(book, id, wire);
          return listing(addr, bot, book, command[1] ?? "");
        }
      }
      const active =
        env.TELEGRAM_PRIVATE_TOPICS === "on" ||
        book.topics.length > 0 ||
        reply?.message_thread_id !== undefined ||
        reply?.is_topic_message === true ||
        msg.is_topic_message === true ||
        wire !== undefined;
      const ask = () => choice(addr, bot, book, cb);
      if (wire !== undefined && !positive(wire)) return ask();
      let target: Topic | undefined;
      if (cb && hasForeignOrigin(msg)) return ask();
      if (explicit) target = wire;
      else if (cb) target = originalTopic(msg, addr, book, true);
      else if (reply && !hasForeignOrigin(msg))
        target = originalTopic(reply, addr, book, false);
      else if (general) target = null;
      else if (
        service ||
        (!reply && wire === undefined && telegramCommand(msg)?.control)
      )
        return;
      else if (update.callback_query === undefined && freshGeneralPost(msg))
        target = null;
      if (target === undefined) return active && !service ? ask() : undefined;
      // A repeated update may confirm its own address, never overwrite it.
      if (
        (target === null && msg.is_topic_message === true) ||
        (book.messages[id] !== undefined && book.messages[id] !== target)
      )
        return ask();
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
    if (service) throw new Error("topic metadata not durable");
    if (explicit && !cb) return;
    if (general && !reply && !cb) {
      Reflect.deleteProperty(msg, "message_thread_id");
      return;
    }
    return choice(addr, bot, { version: 1, topics: [], messages: {} }, cb);
  }
}
