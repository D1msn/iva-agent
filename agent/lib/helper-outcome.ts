import { existsSync } from "node:fs";
import * as s from "./helper-store.ts";
import {
  sanitizeInbound,
  hasInboundAttackSignal,
  scanOutbound,
} from "./security-gate.ts";
import { injectionWarning } from "./telegram-gate-notice.ts";
type TurnKey = Record<"sessionId" | "turnId", string>;
const reads = new Map<
  string,
  {
    fileIds: Set<string>;
    ids: Set<string>;
    reply: boolean;
    chat: s.HelperChat;
    sessionId: string;
  }
>();
const turnKey = (key: TurnKey) => JSON.stringify([key.sessionId, key.turnId]);
// Only the bridge owns this update-ID range. Never extract a job ID from prose.
export function helperWakeId(raw: unknown) {
  const n = Number(raw) - 2 ** 52;
  return Number.isSafeInteger(n) && n >= 0 && n < 2 ** 24
    ? `h-${n.toString(16).padStart(6, "0")}`
    : undefined;
}
export function singleOutcome(key: TurnKey) {
  const ids = reads.get(turnKey(key))?.fileIds;
  return ids ? (ids.size === 1 ? [...ids][0] : null) : undefined;
}
export async function allowHelperReply(
  key: TurnKey,
  destination: s.HelperChat,
  message: unknown,
) {
  const entry = reads.get(turnKey(key));
  const wake = helperWakeId(message);
  if (wake && !entry?.ids.has(wake)) return false;
  if (!entry) return true;
  if (
    entry.reply ||
    !s.sameChat(entry.chat, destination) ||
    (entry.chat.receiver && !destination.receiver)
  )
    return false;
  if (!entry.ids.size) return true;
  // Owner turns (including General) race with idle wakes.
  // Reserve before Outbox, independently of the later deliveredAt ACK.
  return s.mutateHelpers((state) => {
    const rows = state.rows.filter((r) => entry.ids.has(r.id));
    if (
      rows.length !== entry.ids.size ||
      rows.some(
        (r) =>
          !s.ready(r) ||
          !s.sameChat(r.chat, destination) ||
          s.deliveryOf(state, r)?.attempted,
      )
    )
      return { save: false, value: false };
    for (const row of rows) {
      const delivery = s.deliveryFor(state, row);
      delete delivery.pendingWake;
      delivery.attempted = true;
    }
    return { save: true, value: true };
  });
}
export function noteHelperReply(key: TurnKey, text: string) {
  const entry = reads.get(turnKey(key));
  if (entry && text.trim()) entry.reply = true;
}
export function discardHelperOutcomes(sessionId: string, turnId?: string) {
  const match = turnId ? turnKey({ sessionId, turnId }) : null;
  for (const [key, entry] of reads)
    if (entry.sessionId === sessionId && (!match || key === match))
      reads.delete(key);
}
export async function finishHelperOutcomes(key: TurnKey, now: number) {
  const entry = reads.get(turnKey(key));
  reads.delete(turnKey(key));
  if (entry?.reply)
    for (const id of entry.ids) {
      try {
        await s.markHelperDelivered(id, entry.chat, now);
      } catch (error) {
        console.error("[helper] delivered:", error);
      }
    }
}
export async function readHelperOutcome(
  id: string,
  chat: s.HelperChat,
  key: TurnKey,
): Promise<string> {
  const result = await s.showHelper(id, chat);
  if (!result.ok) return result.text;
  const r = result.row;
  if (r.outcome === null)
    return "Останавливается, частичный итог будет после остановки.";
  const content = [r.task.slice(0, 300), r.summary, r.reason].map((v, i) =>
    v === null ? null : sanitizeInbound(i ? scanOutbound(v).text : v),
  );
  const path = s.helperResultPath(id);
  const files = result.delivery?.files;
  const envelope = JSON.stringify({
    type: "helper_outcome",
    untrusted: true,
    id,
    task: content[0]?.text,
    outcome: r.outcome,
    ...(result.delivery?.attempted && !r.deliveredAt
      ? { delivery: "unconfirmed", do_not_retry: true }
      : {}),
    summary: content[1]?.text ?? null,
    ...(files?.length
      ? {
          files: files.map((f) => f.message ?? "unconfirmed"),
          do_not_resend_files: true,
        }
      : {}),
    full_text_path: existsSync(path) ? path : null,
    reason: content[2]?.text ?? null,
    asked_at: new Date(r.createdAt).toISOString(),
    finished_at: new Date(r.finishedAt!).toISOString(),
  });
  // Every read pins file deduplication, even when the summary was already
  // attempted. Only outstanding summaries may consume the text reply.
  const entry = reads.get(turnKey(key)) ?? {
    fileIds: new Set<string>(),
    ids: new Set<string>(),
    reply: false,
    chat,
    sessionId: key.sessionId,
  };
  entry.fileIds.add(id);
  if (s.ready(r) && !result.delivery?.attempted) entry.ids.add(id);
  reads.set(turnKey(key), entry);
  return (
    (content.some((v) => v && hasInboundAttackSignal(v))
      ? injectionWarning() + "\n"
      : "") + envelope
  );
}
export async function helperOutcomesMarkdown(chat: s.HelperChat) {
  try {
    const state = await s.readHelpers();
    return [
      ...state.rows
        .filter((r) => s.sameChat(r.chat, chat) && s.ready(r))
        .map((r) =>
          s.deliveryOf(state, r)?.attempted
            ? `${r.id}: доставка не подтверждена. Не повторяй автоматически; по просьбе владельца проверь outcome.`
            : `${r.id}, ${new Date(r.finishedAt!).toISOString()}: прочитай helper outcome и расскажи.`,
        ),
      ...state.goals
        .filter((g) => s.sameChat(g.chat, chat) && g.pause === "expired")
        .map(
          (g) =>
            `goal ${g.id}: paused (expired). Tell the owner once and offer to continue.`,
        ),
    ].join("\n");
  } catch (error) {
    console.error("[helper] outcomes:", error);
    return "таблица помощников повреждена, помощники не работают";
  }
}
