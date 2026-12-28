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
// One flat schema on the provider wire. Reject unrelated fields before any IO.
const fields = {
  list: ["query", "archive", "page"],
  icons: [],
  create: ["name", "project"],
  rename: ["items"],
  icon: ["id", "icon"],
  archive: ["id"],
  restore: ["id"],
} as const;
export const topicInput = z
  .strictObject({
    action: z.enum([
      "list",
      "icons",
      "create",
      "rename",
      "icon",
      "archive",
      "restore",
    ]),
    query: textSchema.optional(),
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
    if (v.action === "rename")
      return (
        !!v.items && new Set(v.items.map((i) => i.id)).size === v.items.length
      );
    if (v.action === "create") return !!v.name;
    if (v.action === "list" || v.action === "icons") return true;
    return !!v.id && (v.action !== "icon" || v.icon !== undefined);
  });
export type TopicInput = z.infer<typeof topicInput>;

// A direct carrier can read or propose an operation, never authorize a write.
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
export function topicSource(raw: Raw, bot: string) {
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
    !only(raw, [...envelope, "text", "entities", "reply_to_message"]) ||
    (raw.reply_to_message !== undefined &&
      !serviceAnchor(
        raw.reply_to_message,
        raw.message_thread_id,
        raw.chat.id,
        bot,
      )) ||
    (raw.entities !== undefined &&
      (!Array.isArray(raw.entities) ||
        raw.entities.some(
          (e) =>
            !isRecord(e) ||
            typeof e.type !== "string" ||
            ![
              "bold",
              "italic",
              "underline",
              "custom_emoji",
              "phone_number",
              "bot_command",
            ].includes(e.type),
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

// Always present the full validated batch; never approve a truncated preview.
export function topicPreview(input: TopicInput) {
  switch (input.action) {
    case "create":
      return `Создать тему «${input.name}» (проект «${input.project ?? input.name}»), если её ещё нет?`;
    case "rename":
      return (
        "Переименовать темы?\n" +
        input
          .items!.map(
            ({ id, name, project }) =>
              `${id} → «${name}»${project ? ` · проект «${project}»` : ""}`,
          )
          .join("\n")
      );
    case "icon":
      return input.icon
        ? `Установить значок ${input.icon} для темы ${input.id}?`
        : `Убрать значок темы ${input.id}?`;
    case "archive":
      return `Скрыть тему ${input.id} в каталоге Ивы?`;
    case "restore":
      return `Вернуть тему ${input.id} из архива Ивы?`;
    default:
      return "";
  }
}
