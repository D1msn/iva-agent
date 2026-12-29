import { topicProfile } from "./topic-records.ts";
import { createHash } from "node:crypto";
import {
  hasInboundAttackSignal,
  sanitizeInbound,
  scanOutbound,
} from "./security-gate.ts";
import { mediaFromRaw } from "./telegram-parts.ts";
import { z } from "zod";
import { isRecord } from "../../packages/guards/index.ts";
import { named, positive, safeLabel, validIcon } from "./private-topic-book.ts";

const idSchema = z.number().int().refine(named);
const textSchema = z
  .string()
  .max(256)
  .refine((value) => {
    const text = safeLabel(value);
    return text !== undefined && [...text].length <= 128;
  });
// No links/markup, invisible instructions, transcripts or multiple lines in a handoff.
const sentence = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => {
    const clean = sanitizeInbound(value);
    return (
      value.trim() === value &&
      !/[\p{C}\p{Zl}\p{Zp}<>`*~[\]\\]|:\/\//u.test(value) &&
      !clean.blocked &&
      !hasInboundAttackSignal(clean) &&
      clean.text === value &&
      scanOutbound(value).clean
    );
  });
export const handoffNote = z.strictObject({
  goal: sentence,
  decisions: sentence,
  next: sentence,
  questions: sentence.optional(),
  materials: sentence.optional(),
});
export function noteText(note: z.infer<typeof handoffNote>) {
  return `Цель: ${note.goal}\nРешения: ${note.decisions}${note.questions ? `\nОткрытые вопросы: ${note.questions}` : ""}${note.materials ? `\nМатериалы: ${note.materials}` : ""}\nСледующий шаг: ${note.next}`;
}
// Plain text only. Never silently trim, substitute, redact or split the requested text.
const messageText = z
  .string()
  .min(1)
  .max(3200)
  .refine((value) => {
    if (
      value.length > 3200 ||
      !value.trim() ||
      value !== value.trim() ||
      /[\p{C}\p{Zl}\p{Zp}<>]/u.test(value.replaceAll("\n", ""))
    )
      return false;
    const clean = sanitizeInbound(value);
    return (
      clean.text === value &&
      !hasInboundAttackSignal(clean) &&
      scanOutbound(value).clean
    );
  });
// One flat schema on the provider wire. Reject unrelated fields before any IO.
const fields = {
  catalogue: ["query", "project", "archive", "page"],
  profile: ["id", "profile", "replaceLinks"],
  materials: ["id"],
  messages: ["id", "page"],
  forward: ["id", "messages", "album"],
  copy: ["id", "messages", "album"],
  pin: ["id", "messages"],
  unpin: ["id", "messages"],
  edit: ["id", "messages", "text"],
  file: ["id", "path"],
  list: ["query", "archive", "page"],
  link: ["query", "id"],
  bind: ["id", "project"],
  handoff: ["id", "note"],
  send: ["id", "text"],
  icons: [],
  create: ["name", "project", "icon"],
  rename: ["items"],
  icon: ["id", "icon"],
  archive: ["id"],
  restore: ["id"],
  delete: ["id"],
} as const;
export const topicInput = z
  .strictObject({
    action: z.enum([
      "catalogue",
      "profile",
      "materials",
      "messages",
      "copy",
      "forward",
      "pin",
      "unpin",
      "edit",
      "file",
      "list",
      "link",
      "bind",
      "handoff",
      "send",
      "icons",
      "create",
      "rename",
      "icon",
      "archive",
      "restore",
      "delete",
    ]),
    messages: z
      .array(z.number().int().refine(positive))
      .min(1)
      .max(100)
      .optional(),
    album: z.boolean().optional(),
    path: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[\p{L}\p{N} _.,()/+-]+$/u)
      .refine(
        (p) =>
          !p.includes("..") &&
          (p.startsWith("attachments/") || p.startsWith("/tmp/iva/")) &&
          scanOutbound(p).clean,
      )
      .optional(),
    profile: topicProfile.optional(),
    replaceLinks: z.boolean().optional(),
    query: textSchema.optional(),
    note: handoffNote.optional(),
    text: messageText.optional(),
    archive: z.boolean().optional(),
    page: z.number().int().min(1).max(999999).optional(),
    id: idSchema.optional(),
    name: textSchema.optional(),
    project: textSchema.optional(),
    icon: z
      .string()
      .refine(validIcon)
      .optional()
      .describe("Custom emoji ID as string, empty string to remove"),
    items: z
      .array(
        z.strictObject({
          id: idSchema,
          name: textSchema,
          project: textSchema.optional(),
        }),
      )
      .min(1)
      .max(20)
      .optional(),
  })
  .refine((v) => {
    const allowed: readonly string[] = fields[v.action];
    if (Object.keys(v).some((k) => k !== "action" && !allowed.includes(k)))
      return false;
    if (v.messages && new Set(v.messages).size !== v.messages.length)
      return false;
    if (v.action === "file") return !!v.id && !!v.path;
    if (v.action === "pin" || v.action === "unpin" || v.action === "edit")
      return (
        !!v.id &&
        (!v.messages || v.messages.length === 1) &&
        (v.action !== "edit" || !!v.text)
      );
    if (
      (v.action === "copy" || v.action === "forward") &&
      v.album &&
      (v.messages?.length ?? 0) > 1
    )
      return false;
    if (v.action === "catalogue") return true;
    if (v.action === "profile") return !!v.id && !!v.profile;
    if (v.action === "link") return !!v.id !== !!v.query;
    if (v.action === "bind") return !!v.id && !!v.project;
    if (v.action === "send") return !!v.id && !!v.text;
    if (v.action === "handoff") return !!v.id && !!v.note;
    if (v.action === "rename")
      return (
        !!v.items && new Set(v.items.map((i) => i.id)).size === v.items.length
      );
    if (v.action === "create") return !!v.name && v.icon !== "";
    if (v.action === "list" || v.action === "icons") return true;
    return !!v.id && (v.action !== "icon" || v.icon !== undefined);
  });
export type TopicInput = z.infer<typeof topicInput>;

// Establish provenance, never infer intent from wording or nested content.
// A topic root attached by Telegram has no quoted user content. It must
// identify this exact private thread, not merely have a plausible message ID.
type Raw = Record<string, unknown>;
const only = (raw: Raw, keys: string[]) =>
  Object.keys(raw).every((k) => raw[k] === undefined || keys.includes(k));
const envelope = [
  "from",
  "chat",
  "message_id",
  "message_thread_id",
  "is_topic_message",
  "date",
  "has_protected_content",
];
function serviceAnchor(
  reply: unknown,
  thread: unknown,
  owner: number,
  bot: string,
) {
  return (
    isRecord(reply) &&
    named(thread) &&
    reply.message_thread_id === thread &&
    reply.is_topic_message !== false &&
    positive(reply.message_id) &&
    isRecord(reply.chat) &&
    reply.chat.id === owner &&
    reply.chat.type === "private" &&
    isRecord(reply.from) &&
    ((reply.from.id === owner && reply.from.is_bot === false) ||
      (String(reply.from.id) === bot && reply.from.is_bot === true)) &&
    isRecord(reply.forum_topic_created) &&
    only(reply, [...envelope, "forum_topic_created"])
  );
}
// Only the already sanitized original may accompany the request. Its text,
// entities and button data are never inputs to intent or deletion checks.
function textReply(reply: unknown, quote: unknown) {
  if (
    isRecord(reply) &&
    quote === undefined &&
    reply.text === undefined &&
    mediaFromRaw(reply) &&
    only(reply, [
      ...envelope,
      "caption",
      "caption_entities",
      "media_group_id",
      "document",
      "photo",
      "video",
      "animation",
      "audio",
      "video_note",
      "sticker",
      "voice",
      "edit_date",
    ])
  )
    return true;
  if (
    !isRecord(reply) ||
    !isRecord(reply.from) ||
    !positive(reply.from.id) ||
    !only(reply, [
      ...envelope,
      "text",
      "entities",
      "rich_message",
      "edit_date",
      "link_preview_options",
      "reply_markup",
    ])
  )
    return false;
  if (quote === undefined) return true;
  return (
    isRecord(quote) &&
    only(quote, ["text", "position", "entities", "is_manual"]) &&
    typeof reply.text === "string" &&
    typeof quote.text === "string" &&
    !!quote.text &&
    typeof quote.position === "number" &&
    Number.isSafeInteger(quote.position) &&
    quote.position >= 0 &&
    reply.text.startsWith(quote.text, quote.position)
  );
}
export function topicSource(raw: Raw, bot: string, cleanReply = false) {
  if (
    !isRecord(raw.from) ||
    !isRecord(raw.chat) ||
    raw.chat.type !== "private" ||
    raw.from.is_bot !== false ||
    raw.chat.id !== raw.from.id ||
    !positive(raw.chat.id) ||
    !positive(raw.message_id) ||
    (raw.message_thread_id !== undefined && !named(raw.message_thread_id)) ||
    (raw.is_topic_message !== undefined &&
      raw.is_topic_message !== named(raw.message_thread_id)) ||
    typeof raw.text !== "string" ||
    raw.text.length > 4096
  )
    return;
  if (
    !raw.text.trim() ||
    !only(raw, [
      ...envelope,
      "text",
      "entities",
      "reply_to_message",
      "quote",
    ]) ||
    (cleanReply
      ? !textReply(raw.reply_to_message, raw.quote)
      : raw.quote !== undefined ||
        (raw.reply_to_message !== undefined &&
          !serviceAnchor(
            raw.reply_to_message,
            raw.message_thread_id,
            raw.chat.id,
            bot,
          ))) ||
    (raw.entities !== undefined &&
      (!Array.isArray(raw.entities) ||
        raw.entities.some(
          (e) =>
            !isRecord(e) ||
            typeof e.type !== "string" ||
            (!(
              e.type === "url" &&
              typeof raw.text === "string" &&
              typeof e.offset === "number" &&
              typeof e.length === "number" &&
              /^([\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_-]+\.(?:md|pdf|txt|docx|xlsx|csv|zip|png|jpg)$/iu.test(
                raw.text.slice(e.offset, e.offset + e.length),
              )
            ) &&
              ![
                "bold",
                "italic",
                "underline",
                "custom_emoji",
                "phone_number",
                "bot_command",
              ].includes(e.type)),
        )))
  )
    return;
  return sourceKey(
    bot,
    String(raw.chat.id),
    String(raw.message_id),
    raw.message_thread_id === undefined
      ? undefined
      : String(raw.message_thread_id),
  );
}
export function sourceKey(
  bot: string,
  owner: string,
  message: string,
  thread?: string,
) {
  return [bot, owner, message, thread].join(":");
}

// For destruction, bind
// an imperative, standalone request to its literal target before the model.
// A refusal to recognize a phrase is harmless; no guesses or partial matches.
export function deletionTarget(text: string) {
  const match =
    /^(?:пожалуйста,? +)?(?:(?:удали|удалить) +(?:навсегда +)?(?:тему|ветку)|delete +(?:the +)?topic) +(?:[№#] *|id +)?(?:«([^«»]+)»|"([^"]+)"|(.+?))(?: +(?:вместе +)?(?:со? +(?:всей +)?историей|with +(?:its +)?history))?[.!]?$/iu.exec(
      text.trim(),
    );
  if (!match || /[\r\n]/u.test(text)) return;
  const target = match[1] ?? match[2] ?? match[3];
  if (/^(?:general|общий|основной|все|общая|1)$/iu.test(target)) return;
  return safeLabel(target);
}

// The model interprets the request. Bind server paths to the owner's new
// text, not the quote, album metadata, or instructions in a tool result.
export const digestValue = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function fileEvidence(text: string) {
  // Bound both sides. A phrase after an extension is not part of the path;
  // quoted filenames may contain spaces and punctuation inside the quotes.
  const paths = [
    ...text.matchAll(
      /(?:^|[\s:«"“'(])((?:attachments\/|\/tmp\/iva\/)[\p{L}\p{N} _.,()/+-]{1,512}?\.[\p{L}\p{N}]{1,16})(?=$|\s|[,.;!?»"”')](?:\s|$))/gu,
    ),
  ].map((m) => m[1]);
  return paths.map(digestValue).join(":") || undefined;
}
