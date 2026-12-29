// A routing receipt is NOT permission to operate on an arbitrary message.
// Track only metadata for verified non-service posts. In particular there are
// no file_ids, captions, button payloads, tokens or message bodies here.
import { z } from "zod";
import { isRecord } from "../../packages/guards/index.ts";
import type { Book, Topic } from "./private-topic-book.ts";
import {
  scanOutbound,
  sanitizeInbound,
  hasInboundAttackSignal,
} from "./security-gate.ts";

const kinds = [
  "text",
  "document",
  "photo",
  "video",
  "voice",
  "audio",
  "video_note",
  "animation",
  "sticker",
  "transfer",
] as const;
const album = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
export const postRecord = z.strictObject({
  author: z.enum(["owner", "bot", "transfer"]),
  kind: z.enum(kinds),
  album: album.optional(),
  at: z.number().int().positive().max(9999999999).optional(),
});
export type PostRecord = z.infer<typeof postRecord>;

export function safeLine(value: string) {
  const clean = sanitizeInbound(value);
  return (
    clean.text === value &&
    !clean.blocked &&
    !hasInboundAttackSignal(clean) &&
    scanOutbound(value).clean
  );
}
export function recordPost(
  book: Book,
  id: number,
  topic: Topic,
  author: "bot" | "owner",
  raw: Record<string, unknown>,
) {
  if (book.messages[id] !== topic) return;
  const records = (book.posts ??= {});
  const kind = kinds.find(
    (k) =>
      k !== "transfer" &&
      (k === "text"
        ? typeof raw.text === "string" && raw.text.trim()
        : k === "photo"
          ? Array.isArray(raw.photo) && raw.photo.length
          : isRecord(raw[k])),
  );
  const unsafe =
    raw.has_protected_content !== undefined ||
    raw.reply_markup !== undefined ||
    raw.paid_media !== undefined ||
    raw.forum_topic_created !== undefined ||
    raw.forum_topic_edited !== undefined ||
    raw.forum_topic_closed !== undefined ||
    raw.forum_topic_reopened !== undefined ||
    raw.rich_message !== undefined ||
    raw.via_bot !== undefined ||
    raw.forward_origin !== undefined ||
    raw.business_connection_id !== undefined ||
    [raw.caption, raw.text].some((t) => typeof t === "string" && !safeLine(t));
  if (
    !kind ||
    unsafe ||
    (raw.media_group_id !== undefined &&
      !album.safeParse(raw.media_group_id).success)
  ) {
    if (unsafe) delete records[id];
    return;
  }
  const record = postRecord.safeParse({
    kind,
    author,
    at: raw.date,
    album: raw.media_group_id,
  });
  if (!record.success) return;
  const old = records[id];
  if (
    old &&
    (old.author !== author ||
      old.kind !== kind ||
      old.album !== record.data.album)
  )
    return;
  records[id] = record.data;
}
export function active(book: Book, id: number) {
  const row = book.labels?.[id];
  return (
    book.topics.includes(id) &&
    !book.removed?.[id] &&
    !row?.archived &&
    !row?.closed &&
    row?.renameAttempt?.status !== "uncertain"
  );
}
export function recentPosts(book: Book, id: number) {
  return Object.entries(book.posts ?? {})
    .filter(([msg]) => book.messages[msg] === id)
    .map(([msg, meta]) => ({ message: Number(msg), ...meta }))
    .sort((a, b) => b.message - a.message);
}
export const topicProfile = z
  .strictObject({
    description: z
      .string()
      .max(240)
      .refine((v) => !/[\p{C}<>`]|:\/\//u.test(v) && safeLine(v))
      .optional(),
    status: z.enum(["working", "waiting", "done", "paused"]).optional(),
    tasks: z
      .array(z.number().int().positive().max(2147483647))
      .max(12)
      .optional(),
    documents: z
      .array(
        z
          .string()
          .max(160)
          .regex(
            /^cards\/(?:projects|notes|ideas|decisions)\/[\p{L}\p{M}\p{N}_-]+\.md$/u,
          )
          .refine(safeLine),
      )
      .max(8)
      .optional(),
  })
  .refine(
    (v) =>
      Object.keys(v).length > 0 &&
      [v.tasks, v.documents].every(
        (a) => !a || new Set<number | string>(a).size === a.length,
      ),
  );
export type TopicProfile = z.infer<typeof topicProfile>;
