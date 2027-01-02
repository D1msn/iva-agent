// Both sides of the Bridge must recognize exactly the same fresh original.
import { isRecord, isSafeInteger } from "../../packages/guards/index.ts";
import {
  positive,
  scope,
  privatePostId,
  type Book,
  type Address,
  type Bot,
} from "./private-topic-book.ts";
import { deletionTarget, digestValue, topicSource } from "./topic-request.ts";
import {
  generalText,
  forwardedText,
  hasForeignOrigin,
} from "./private-topics.ts";

export const MAX_AGE = 300;
const digest = (value: unknown) => digestValue(JSON.stringify(value));
type Raw = Record<string, unknown>;
export type Event = {
  address: Address;
  id: number;
  update: number;
  date: number;
  text: string;
  fingerprint: string;
  forwarded?: true;
};

// Called after physical topic resolution, never on a reply or on a synthetic
// envelope. Also used to recheck the *same* body at authenticated acceptance.
export function eventOf(
  update: Raw,
  bot: Bot | null,
  env: NodeJS.ProcessEnv,
): Event | undefined {
  const msg = update.message;
  if (!isRecord(msg) || !isRecord(msg.chat) || !isRecord(msg.from)) return;
  const address = scope(bot, msg.chat.id, env);
  if (!address) return;
  const text = generalText(msg);
  // Formatting is not a principal. Validate the original envelope through the
  // same strict provenance gate, without granting formatted text tool rights.
  const body = { ...msg, text };
  for (const field of [
    "entities",
    "link_preview_options",
    "rich_message",
    "effect_id",
  ])
    Reflect.deleteProperty(body, field);
  if (
    !isSafeInteger(update.update_id) ||
    update.update_id < 0 ||
    update.update_id >= 2 ** 52 ||
    !Object.keys(update).every((k) => k === "message" || k === "update_id") ||
    !positive(msg.message_id) ||
    !positive(msg.date) ||
    msg.message_thread_id !== undefined ||
    msg.reply_to_message !== undefined ||
    msg.has_protected_content !== undefined ||
    !text ||
    !topicSource(body, address.botId) ||
    text.trimStart().startsWith("/") ||
    deletionTarget(text)
  )
    return;
  const { message_id: id, date } = msg;
  return {
    address,
    id,
    update: update.update_id,
    date,
    text,
    fingerprint: digest([
      address.botId,
      address.chatId,
      update.update_id,
      id,
      date,
      text,
      msg.entities,
      msg.is_topic_message,
      ...([msg.link_preview_options, msg.rich_message, msg.effect_id].some(
        (v) => v !== undefined,
      )
        ? [msg.link_preview_options, msg.rich_message, msg.effect_id, msg.text]
        : []),
    ]),
  };
}
// Use only for routing. eventOf stays direct-only for FIFO, pending answers,
// ordinary tools and work. A forward may not answer a routing question either.
export function routingEvent(
  update: Raw,
  bot: Bot | null,
  env: NodeJS.ProcessEnv,
): Event | undefined {
  const msg = update.message;
  if (!isRecord(msg) || msg.forward_origin === undefined)
    return eventOf(update, bot, env);
  const text = forwardedText(msg);
  if (
    !text ||
    env.TELEGRAM_GENERAL_ROUTING !== "topics" ||
    msg.message_thread_id !== undefined
  )
    return;
  const { forward_origin, ...ownerEnvelope } = msg;
  const outer = eventOf({ ...update, message: ownerEnvelope }, bot, env);
  if (!outer) return;
  return {
    ...outer,
    forwarded: true,
    fingerprint: digest(["forward", outer.fingerprint, forward_origin]),
  };
}
export function confirmed(
  book: Book,
  event: Pick<Event, "id" | "date" | "forwarded">,
) {
  const post = book.posts?.[event.id];
  return (
    book.messages[event.id] === null &&
    !!post &&
    !post.album &&
    post.at === event.date &&
    (event.forwarded
      ? post.kind === "transfer" && post.author === "transfer"
      : post.kind === "text" && post.author === "owner")
  );
}
export function fresh(event: Event) {
  const age = Math.floor(Date.now() / 1000) - event.date;
  return age >= -15 && age <= MAX_AGE;
}

export const CLARIFY = "В какую тему направить запрос?";

// A Reply is evidence of a link only. Do not copy the quoted body, markup,
// entities or button data into a request or the classifier. Its post ID must
// also match an open, receipted question under the address-book lock.
export function intakeOf(update: Raw, bot: Bot | null, env: NodeJS.ProcessEnv) {
  const msg = update.message;
  if (!isRecord(msg)) return;
  const { reply_to_message: reply, ...body } = msg;
  const event = routingEvent({ ...update, message: body }, bot, env);
  if (!event) return;
  if (reply === undefined) return { event };
  if (event.forwarded) return;
  if (
    !isRecord(reply) ||
    !isRecord(reply.from) ||
    hasForeignOrigin(reply) ||
    reply.edit_date !== undefined ||
    reply.text !== CLARIFY ||
    !positive(reply.date) ||
    reply.date > event.date ||
    !Object.keys(reply).every((k) =>
      [
        "message_id",
        "date",
        "from",
        "chat",
        "is_topic_message",
        "message_thread_id",
        "text",
        "reply_markup",
      ].includes(k),
    )
  )
    return;
  const post = privatePostId(
    { ok: true, result: reply },
    event.address.botId,
    event.address.chatId,
    null,
  );
  if (post && post < event.id)
    return { event, reply: { post, date: reply.date } };
}

// Internal, bounded queue metadata, never a Telegram principal. The index
// holds only its digest and the two independently claimed event fingerprints.
export type Clarification = Pick<Event, "id" | "date" | "update" | "text"> & {
  post: number;
  directReply: boolean;
};
export const clarificationKey = (c: Clarification) =>
  digest([c.id, c.date, c.update, c.text, c.post, c.directReply]);
export function linked(book: Book, original: Event, c: Clarification) {
  const answer = book.generalRoutes?.[c.id];
  const post = book.posts?.[c.id];
  return (
    original.id < c.post &&
    c.post < c.id &&
    original.update < c.update &&
    original.date <= c.date &&
    fresh({ ...original, date: c.date }) &&
    book.messages[c.post] === null &&
    book.messages[c.id] === null &&
    post?.author === "owner" &&
    post.kind === "text" &&
    post.at === c.date &&
    !post.album &&
    answer?.update === c.update &&
    answer.claimed === true &&
    !answer.admitted &&
    !answer.thread &&
    book.generalRoutes?.[original.id]?.clarification === clarificationKey(c)
  );
}
