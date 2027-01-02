import { generalEnabled, WHERE } from "./general-policy.ts";
import { confirmTopicDeletion } from "./topic-deletion.ts";
import { readRichMessage } from "./telegram-rich-message.ts";
import { safeLine, recordPost } from "./topic-records.ts";
import { isRecord, isSafeInteger } from "../../packages/guards/index.ts";
import { botIdFromUpdate } from "../../packages/telegram-bots/index.ts";
import { telegramCommand } from "../../packages/telegram-bots/address.ts";
import { mediaFromRaw, TELEGRAM_BUTTON_TAP_FIELD } from "./telegram-parts.ts";
import {
  privatePostId,
  bind,
  edit,
  named,
  positive,
  scope,
  observe,
  label,
  page,
  type Bot,
  type Address,
  type Book,
  type Topic,
} from "./private-topic-book.ts";

type Raw = Record<string, unknown>;

export { privatePostId };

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
    await edit(addr, (book) => {
      if (
        bind(book, id, thread) &&
        privatePostId(raw, addr.botId, chatId, thread) === id &&
        !hasForeignOrigin(result)
      )
        recordPost(book, id, thread, "bot", result);
    });
  } catch {
    console.warn(
      "[telegram] private delivery confirmed; topic index unavailable",
    );
  }
}

export type TopicChoice = {
  chatId: string;
  text: string;
  callbackId?: string;
  keyboard?: { text: string; callback_data: string }[][];
  silent?: true;
};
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
  const { topics, next } = page(book, bot, "", false, 1);
  return {
    chatId: addr.chatId,
    text: [
      "В какой теме продолжить? Откройте нужную тему и повторите сообщение там. Для общего чата ответьте на это сообщение.",
      ...topics.map(
        ({ name, id, link }) =>
          `${name ?? "Имя неизвестно"} (ID ${id})${link ? ` ${link}` : ""}`,
      ),
      ...(next ? ["Остальные темы можно спросить у Ивы."] : []),
    ].join("\n"),
  };
}
export function hasForeignOrigin(raw: Raw) {
  return [
    "forward_origin",
    "forward_date",
    "forward_from_message_id",
    "forward_signature",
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

// General intake only. A preview or hidden link is never followed or used as
// the owner's words. Keep the actual wire post intact for the one-shot forward.
export function generalText(raw: Record<string, unknown>) {
  const {
    entities,
    link_preview_options: preview,
    rich_message: rich,
    effect_id: effect,
  } = raw;
  if (
    (preview !== undefined && !isRecord(preview)) ||
    (effect !== undefined && typeof effect !== "string") ||
    (entities !== undefined &&
      (!Array.isArray(entities) ||
        entities.some(
          (e) =>
            !isRecord(e) ||
            typeof e.type !== "string" ||
            ["bot_command", "blockquote", "expandable_blockquote"].includes(
              e.type,
            ),
        )))
  )
    return;
  let text = raw.text;
  if (rich !== undefined) {
    if (!isRecord(rich) || telegramCommand(raw)) return;
    const reading = readRichMessage(rich);
    if (
      reading.truncated ||
      reading.media.length ||
      !safeLine(reading.text) ||
      /(^|\n)>/u.test(reading.text)
    )
      return;
    if (text === undefined || text === "") text = reading.text;
  }
  if (
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 4096 ||
    !safeLine(text)
  )
    return;
  // Hidden URLs are also forwarded. Check their contents, not their format.
  const annotations: readonly unknown[] = Array.isArray(entities)
    ? entities
    : [];
  for (const item of [preview, ...annotations]) {
    if (
      isRecord(item) &&
      item.url !== undefined &&
      (typeof item.url !== "string" || !safeLine(item.url))
    )
      return;
  }
  return text;
}

// A single textual Bot API forward *submitted* by the owner. Never turn its
// origin into a principal, a reply anchor, an address or a tool source. The
// physical resolver and the Bridge both require this exact envelope.
export function forwardedText(msg: Raw) {
  const origin = msg.forward_origin;
  if (
    !isRecord(origin) ||
    !positive(origin.date) ||
    !positive(msg.date) ||
    msg.date > 9999999999 ||
    origin.date > msg.date ||
    (msg.message_thread_id !== undefined && msg.message_thread_id !== 1) ||
    (msg.is_topic_message !== undefined && msg.is_topic_message !== false) ||
    !isRecord(msg.chat) ||
    msg.chat.type !== "private" ||
    !positive(msg.chat.id) ||
    !isRecord(msg.from) ||
    msg.from.is_bot !== false ||
    msg.from.id !== msg.chat.id ||
    !positive(msg.message_id) ||
    !Object.keys(msg).every((key) =>
      [
        "message_id",
        "from",
        "chat",
        "date",
        "message_thread_id",
        "is_topic_message",
        "forward_origin",
        "text",
        "entities",
        "link_preview_options",
        "effect_id",
      ].includes(key),
    )
  )
    return;
  const chat = origin.type === "chat" ? origin.sender_chat : origin.chat;
  const known =
    (origin.type === "channel" &&
      isRecord(chat) &&
      chat.type === "channel" &&
      isSafeInteger(chat.id) &&
      chat.id < 0 &&
      positive(origin.message_id)) ||
    (origin.type === "chat" &&
      isRecord(chat) &&
      isSafeInteger(chat.id) &&
      chat.id < 0) ||
    (origin.type === "user" &&
      isRecord(origin.sender_user) &&
      positive(origin.sender_user.id)) ||
    (origin.type === "hidden_user" &&
      typeof origin.sender_user_name === "string" &&
      !!origin.sender_user_name.trim());
  if (known) return generalText(msg);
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
  // A service message ID is not a private thread ID. Only a trusted
  // receipt or the actual thread field can identify the original.
  if (
    (raw.forum_topic_created || raw.forum_topic_edited) &&
    !named(wire) &&
    !named(saved)
  )
    return;
  let topic: Topic | undefined = saved;
  if (wire !== undefined) topic = wire === 1 ? null : wire;
  else if (raw.is_topic_message === false) topic = null;
  if (saved !== undefined && topic !== saved) return;
  if (topic === null && raw.is_topic_message === true) return;
  if (named(topic) && raw.is_topic_message === false) return;
  return topic;
}

// A named outer thread can route a conversation even when the quoted post
// belongs elsewhere. For management require the original to agree as well.
export async function sameTopicReply(raw: Raw, botId: string) {
  const reply = raw.reply_to_message;
  if (
    !isRecord(reply) ||
    !isRecord(raw.chat) ||
    !isRecord(reply.chat) ||
    reply.chat.id !== raw.chat.id ||
    (reply.is_topic_message !== undefined &&
      typeof reply.is_topic_message !== "boolean") ||
    !positive(raw.message_id) ||
    !positive(reply.message_id) ||
    reply.message_id >= raw.message_id
  )
    return false;
  const addr = scope({ botId, isPrimary: true }, raw.chat.id, process.env);
  if (!addr) return false;
  const thread = raw.message_thread_id ?? null;
  const id = raw.message_id;
  try {
    return await edit(
      addr,
      (book) =>
        (book.messages[id] === undefined || book.messages[id] === thread) &&
        originalTopic(reply, addr, book, false) === thread,
    );
  } catch {
    return false;
  }
}

// A service update can carry unrelated fields. It is not content for an
// inbox or a model, including when it has no usable thread address.
export function privateTopicService(
  message: unknown,
  bot: Bot | null,
  env = process.env,
) {
  return (
    isRecord(message) &&
    isRecord(message.chat) &&
    message.chat.type === "private" &&
    !!scope(bot, message.chat.id, env) &&
    (message.forum_topic_created !== undefined ||
      message.forum_topic_edited !== undefined ||
      message.forum_topic_closed !== undefined ||
      message.forum_topic_reopened !== undefined)
  );
}

// Mutate only the authenticated Telegram envelope, before choosing a queue,
// control target or Eve continuation. Never infer a topic from recent traffic.
export async function routePrivateTopic(
  update: Raw,
  bot: Bot | null,
  env = process.env,
  fetchImpl: typeof fetch = fetch,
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
  // Reserved callbacks never become model input or generic button text.
  if (cb && typeof cb.data === "string" && cb.data.startsWith("iva_td:")) {
    let text = "Подтверждение недействительно.";
    if (
      typeof cb.id === "string" &&
      cb.id &&
      !hasForeignOrigin(msg) &&
      msg.edit_date === undefined &&
      isRecord(msg.from) &&
      msg.from.is_bot === true &&
      String(msg.from.id) === addr.botId &&
      cb.inline_message_id === undefined &&
      Object.keys(update).every(
        (k) => k === "update_id" || k === "callback_query",
      )
    ) {
      text = await confirmTopicDeletion(addr, cb.data, msg, env, fetchImpl);
    }
    return {
      chatId: addr.chatId,
      callbackId: (typeof cb.id === "string" && cb.id) || "invalid",
      text,
    };
  }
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
    (msg.general_forum_topic_hidden !== undefined ||
      msg.general_forum_topic_unhidden !== undefined ||
      msg.pinned_message !== undefined ||
      msg.message_auto_delete_timer_changed !== undefined)
  )
    return;
  const intake = generalEnabled(env);
  const wire = msg.message_thread_id;
  const reply = isRecord(msg.reply_to_message) ? msg.reply_to_message : null;
  const explicit =
    named(wire) &&
    msg.is_topic_message !== false &&
    !(
      reply &&
      wire === reply.message_id &&
      msg.is_topic_message !== true &&
      !(reply.forum_topic_created && reply.message_thread_id === wire)
    );
  const general =
    wire === 1 || (wire === undefined && msg.is_topic_message === false);
  const forward =
    !cb && env.TELEGRAM_GENERAL_ROUTING === "topics" && forwardedText(msg);
  const id = msg.message_id;
  const service = !cb && privateTopicService(msg, bot, env);
  try {
    const resolve = (book: Book) => {
      // Service messages normally fail the content check. Record only the
      // owner's authenticated metadata before that check, never use a name
      // as authority and never promote service text to a model instruction.
      if (service) {
        if (
          hasForeignOrigin(msg) ||
          msg.text !== undefined ||
          msg.caption !== undefined ||
          msg.quote !== undefined ||
          [
            msg.forum_topic_created,
            msg.forum_topic_edited,
            msg.forum_topic_closed,
            msg.forum_topic_reopened,
          ].filter((value) => value !== undefined).length !== 1
        )
          return;
        // Metadata can suspend a known destination, never create a new send target.
        if (
          isRecord(msg.forum_topic_closed) ||
          isRecord(msg.forum_topic_reopened)
        ) {
          if (
            !named(wire) ||
            msg.is_topic_message === false ||
            !book.topics.includes(wire) ||
            !bind(book, id, wire)
          )
            return;
          const row = label(book, wire);
          if ((row.closeEvent ?? 0) < id) {
            row.closeEvent = id;
            row.closed = isRecord(msg.forum_topic_closed);
          }
          return;
        }
        const created = isRecord(msg.forum_topic_created);
        const data = created ? msg.forum_topic_created : msg.forum_topic_edited;
        if (named(wire) && msg.is_topic_message !== false && isRecord(data))
          observe(book, wire, id, created, data);
        return;
      }
      // Any later owner message (including /stop or a correction in a
      // different thread) also revokes a preview still in flight.
      if (!cb && id > (book.latestOwner ?? 0)) {
        // Preserve adjacency through physical resolution, including a retry of
        // this same update. A correction or /stop in another topic breaks it.
        book.previousOwner = book.latestOwner;
        book.latestOwner = id;
        if (book.deletion && book.deletion.request < id) delete book.deletion;
      }
      const active =
        env.TELEGRAM_PRIVATE_TOPICS === "on" ||
        book.topics.length > 0 ||
        !!book.legacy?.length ||
        reply?.forum_topic_created !== undefined ||
        reply?.forum_topic_edited !== undefined ||
        reply?.message_thread_id !== undefined ||
        reply?.is_topic_message === true ||
        msg.is_topic_message === true ||
        wire !== undefined;
      const ask = () =>
        intake && !cb
          ? { chatId: addr.chatId, text: WHERE }
          : choice(addr, bot, book, cb);
      if (wire !== undefined && !positive(wire)) return ask();
      let target: Topic | undefined;
      if (cb && hasForeignOrigin(msg)) return ask();
      if (explicit) target = wire;
      else if (cb) target = originalTopic(msg, addr, book, true);
      else if (reply && !hasForeignOrigin(msg))
        target = originalTopic(reply, addr, book, false);
      else if (general || forward) target = null;
      else if (!reply && wire === undefined && telegramCommand(msg)?.control)
        return;
      else if (update.callback_query === undefined && freshGeneralPost(msg))
        target = null;
      if (target === undefined) return active || intake ? ask() : undefined;
      if (target !== null && book.removed?.[target])
        return { chatId: addr.chatId, text: "", silent: true } as const;
      // A repeated update may confirm its own address, never overwrite it.
      if (
        (target === null && msg.is_topic_message === true) ||
        (book.messages[id] !== undefined && book.messages[id] !== target)
      )
        return ask();
      if (forward && target === null) {
        // Unlike direct text, this is a transfer, never an owner post. No
        // forwarding rights outside a verified material placement in General.
        if (!book.posts?.[id] && bind(book, id, null))
          (book.posts ??= {})[id] = {
            author: "transfer",
            kind: "transfer",
            at: Number(msg.date),
          };
      } else if (!cb && !hasForeignOrigin(msg)) {
        if (bind(book, id, target)) {
          // Only a General owner text gets this projection. No new eligibility
          // for ordinary topic tools, media, reply targets or third parties.
          const projection =
            intake &&
            target === null &&
            msg.rich_message !== undefined &&
            generalText(msg);
          recordPost(
            book,
            id,
            target,
            "owner",
            projection
              ? { ...msg, text: projection, rich_message: undefined }
              : msg,
          );
        }
        if (
          reply &&
          (!explicit ||
            (!reply.forum_topic_created &&
              !reply.forum_topic_edited &&
              (typeof reply.text === "string" || !!mediaFromRaw(reply)))) &&
          positive(reply.message_id) &&
          reply.message_id < id &&
          originalTopic(reply, addr, book, false) === target &&
          bind(book, reply.message_id, target)
        ) {
          recordPost(
            book,
            reply.message_id,
            target,
            isRecord(reply.from) && reply.from.is_bot === true
              ? "bot"
              : "owner",
            reply,
          );
        }
      }
      if (target === null) Reflect.deleteProperty(msg, "message_thread_id");
      else msg.message_thread_id = target;
      return;
    };
    return await edit(
      addr,
      resolve,
      intake && !explicit && !service && !cb && !telegramCommand(msg)?.control,
    );
  } catch {
    console.warn("[telegram] private topic index unavailable");
    if (service) throw new Error("topic metadata not durable");
    if (explicit && !cb) return;
    if (intake && !cb) {
      if (telegramCommand(msg)?.control) return;
      return { chatId: addr.chatId, text: WHERE };
    }
    if (general && !reply && !cb) {
      Reflect.deleteProperty(msg, "message_thread_id");
      return;
    }
    return choice(addr, bot, { version: 1, topics: [], messages: {} }, cb);
  }
}
