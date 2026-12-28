// A capability for ONE exact owner request, not a generic "private chat" flag.
// Derive it only from the single Telegram text carrier, never model context.
import { createHash } from "node:crypto";
import { z } from "zod";
import { isRecord } from "../../packages/guards/index.ts";
import { TELEGRAM_QUEUE_RECEIPT_FIELD } from "./telegram-parts.ts";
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

function unquote(s: string) {
  return s.trim().replace(/^(?:«(.+)»|"(.+)")$/u, "$1$2");
}
function title(text: string) {
  const [name, project, ...rest] = text.split(/\s*\|\s*| +для +проекта +/iu);
  if (rest.length) return null;
  return {
    name: unquote(name),
    ...(project !== undefined ? { project: unquote(project) } : {}),
  };
}
function parse(text: string) {
  const s = text.trim().replace(/^(?:Ива,? +)?(?:пожалуйста,? +)?/iu, "");
  if (/^(?:покажи +)?(?:доступные +)?значки +(?:для +)?тем[.!?]?$/iu.test(s))
    return { action: "icons" };
  const list =
    /^(?:(?:покажи|перечисли|дай) +)?(?:мои +|известные +|все +)?(архив +)?(?:темы|список +тем|тем)(?: +Ивы)?(?: +страница +(\d+))?[.!?]?$/iu.exec(
      s,
    );
  if (list)
    return { action: "list", archive: !!list[1], page: Number(list[2] ?? 1) };
  const query =
    /^(?:найди|покажи|дай ссылку на) +тем(?:у|ы) +(?:проекта +)?(.+)$/iu.exec(
      s,
    );
  if (query) return { action: "list", query: unquote(query[1]) };
  const create = /^(?:создай|заведи) +(?:новую +)?тему +(.+)$/iu.exec(s);
  if (create)
    return {
      action: "create",
      ...title(create[1].replace(/^для +проекта +/iu, "")),
    };
  const local =
    /^(архивируй|скрой|убери в архив|в архив|восстанови|верни из архива) +тему +#?(\d+)$/iu.exec(
      s,
    );
  if (local)
    return {
      action: /^(?:восстанови|верни)/iu.test(local[1]) ? "restore" : "archive",
      id: Number(local[2]),
    };
  const icon =
    /^(?:поставь |установи |смени )?значок +(?:тем[ые] +)?#?(\d+)(?: +на | *[:→] *| +)(\d+)$/iu.exec(
      s,
    );
  if (icon) return { action: "icon", id: Number(icon[1]), icon: icon[2] };
  const clear = /^(?:убери|сними) +значок +(?:у +)?(?:темы +)?#?(\d+)$/iu.exec(
    s,
  );
  if (clear) return { action: "icon", id: Number(clear[1]), icon: "" };
  // Bare ID → title lines are themselves the explicit mapping format. Do
  // not look for fragments of a request inside an otherwise unrelated text.
  const body = s.replace(
    /^(?:переименуй|назови|привяжи) +тем[ыу][: ]*\s*/iu,
    "",
  );
  if (!/^#?[1-9]\d*/u.test(body)) return null;
  const lines = body.split(/[;\n]/u);
  if (lines.length > 20) return null;
  const items = lines.map((line) => {
    const m = /^#?([1-9]\d*) *(→|->|:| в ) *(.+)$/u.exec(line.trim());
    if (body === s && m && !["→", "->"].includes(m[2])) return null;
    return m && { id: Number(m[1]), ...title(m[3]) };
  });
  return { action: "rename", items };
}

// Parsed by zod first: key order is stable. Include the receiver and message
// address so a forwarded credential cannot be replayed against a different bot.
export function requestKey(
  input: TopicInput,
  bot: string,
  owner: string,
  message: string,
  thread?: string,
) {
  const normalized = { ...input };
  if (input.action === "list") {
    normalized.archive ??= false;
    normalized.page ??= 1;
  }
  if (input.action === "create") normalized.project ??= input.name;
  return createHash("sha256")
    .update(
      JSON.stringify([
        bot,
        owner,
        message,
        thread,
        topicInput.parse(normalized),
      ]),
    )
    .digest("hex");
}
export function topicRequest(raw: Record<string, unknown>, bot: string) {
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
  // Strict allowlist: no quotes, forwards, external replies, edits, commands
  // hidden in a caption/attachment, batches, callbacks, or synthetic messages.
  const allowed = [
    "from",
    "chat",
    "message_id",
    "message_thread_id",
    "is_topic_message",
    "date",
    "text",
    "entities",
    "has_protected_content",
    TELEGRAM_QUEUE_RECEIPT_FIELD,
  ];
  if (
    Object.keys(raw).some(
      (k) => raw[k] !== undefined && !allowed.includes(k),
    ) ||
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
            ].includes(e.type),
        )))
  )
    return;
  const parsed = topicInput.safeParse(parse(raw.text));
  if (!parsed.success) return;
  return requestKey(
    parsed.data,
    bot,
    String(raw.chat.id),
    String(raw.message_id),
    raw.message_thread_id === undefined
      ? undefined
      : String(raw.message_thread_id),
  );
}
