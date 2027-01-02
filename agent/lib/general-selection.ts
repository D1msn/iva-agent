// No Telegram effects: build a bounded view and validate an untrusted proposal.
import { z } from "zod";
import { key, matches, safeLabel, type Book } from "./private-topic-book.ts";
import { active } from "./topic-records.ts";
import { digestValue } from "./topic-request.ts";
import type { Event } from "./general-event.ts";

const MAX_PROJECTS = 64;
const MAX_JSON = 16000;
const digest = (value: unknown) => digestValue(JSON.stringify(value));
export type Classifier = (
  input: string,
  signal: AbortSignal,
) => Promise<string>;

// A display name confirmed by a Telegram event is useful even without an
// explicit project binding. Never fabricate a name from a numeric ID.
export function snapshot(book: Book) {
  const rows = [];
  const unresolved = [
    ...(book.pending ?? []),
    ...(book.legacy ?? []).map((r) => r.row),
    ...book.topics
      .filter(
        (id) =>
          book.removed?.[id] === "uncertain" ||
          book.labels?.[id]?.renameAttempt?.status === "uncertain",
      )
      .map((id) => book.labels?.[id]),
  ];
  const hidden = [];
  for (const id of book.topics) {
    const row = book.labels?.[id];
    if (
      !active(book, id) ||
      row?.profile?.status === "paused" ||
      row?.profile?.status === "done"
    )
      continue;
    const name = safeLabel(row?.name);
    const project = row?.project ? safeLabel(row.project) : name;
    if (
      !row ||
      !project ||
      (row.name && !name) ||
      !(row.project ? row.projectEvent : row.event)
    ) {
      hidden.push(row);
      continue;
    }
    if (rows.length >= MAX_PROJECTS) return;
    rows.push({
      thread: id,
      project,
      name,
      description: row.profile?.description ?? "",
      uncertain:
        row.sendAttempt?.status === "uncertain" ||
        unresolved.some((r) => matches(r, project, name ?? project)) ||
        book.deletion?.id === id ||
        !!book.legacy?.some((r) => r.id === id),
      revision: [
        row.projectEvent,
        row.profileEvent,
        row.archiveEvent,
        row.closeEvent,
        row.event,
      ],
    });
  }
  // Incomplete records cannot justify creation. Keep an independently
  // confirmed destination usable unless one of the hidden aliases collides.
  const incomplete = hidden.length > 0;
  for (const row of rows)
    if (
      hidden.some((other) =>
        matches(other, row.project, row.name ?? row.project),
      )
    )
      row.uncertain = true;
  const profiles = rows.map(({ project, name, description }, i) => ({
    slot: i + 1,
    project,
    name,
    description,
  }));
  const size = JSON.stringify(profiles).length;
  const candidates = rows;
  if (size > MAX_JSON) return;
  const canCreate =
    !incomplete &&
    !unresolved.length &&
    !book.deletion &&
    rows.length < MAX_PROJECTS &&
    size + 256 <= MAX_JSON &&
    !candidates.some(
      (r) =>
        r.uncertain ||
        candidates.some(
          (other) =>
            other !== r && matches(other, r.project, r.name ?? r.project),
        ),
    );
  return {
    rows,
    profiles,
    incomplete,
    canCreate,
    stamp: digest([rows, incomplete, canCreate]),
  };
}
export type Snapshot = NonNullable<ReturnType<typeof snapshot>>;
export function unique(s: Snapshot, thread: number) {
  const row = s.rows.find((r) => r.thread === thread);
  if (
    !row ||
    row.uncertain ||
    s.rows.some(
      (r) => r !== row && matches(r, row.project, row.name ?? row.project),
    )
  )
    return;
  return {
    thread,
    project: row.project,
    description: row.description,
    binding: digest(row),
  };
}
const purpose = z.enum(["request", "material"]);
const proposal = z.discriminatedUnion("intent", [
  z.strictObject({
    purpose,
    intent: z.literal("clarify"),
    linked: z.literal(true).optional(),
  }),
  z.strictObject({
    purpose,
    intent: z.literal("reuse"),
    linked: z.literal(true).optional(),
    slots: z.tuple([z.number().int().min(1).max(MAX_PROJECTS)]),
  }),
  z.strictObject({
    purpose,
    intent: z.literal("create"),
    linked: z.literal(true).optional(),
    name: z.string().min(1).max(64),
  }),
]);
type Refusal =
  | "validation"
  | "model-timeout"
  | "model-failure"
  | "clarify"
  | "create-denied";
type Proposal = { linked?: true; purpose?: z.infer<typeof purpose> } & (
  | { reason: Refusal }
  | { thread: number; name?: never }
  | { name: string; thread?: never }
);
export async function propose(
  event: Event,
  s: Snapshot,
  classify: Classifier,
  creationAllowed: boolean,
  openQuestion?: {
    original: string;
    question: string;
    directReply: boolean;
    purpose: z.infer<typeof purpose>;
  },
): Promise<Proposal> {
  const signal = AbortSignal.timeout(6000);
  let raw: string;
  try {
    const input = JSON.stringify({
      profiles: s.profiles,
      message: event.text,
      source: event.forwarded ? "forward" : "direct",
      creationAllowed,
      openQuestion,
    });
    signal.throwIfAborted();
    raw = await Promise.race([
      classify(input, signal),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("timeout")), {
          once: true,
        }),
      ),
    ]);
  } catch {
    return { reason: signal.aborted ? "model-timeout" : "model-failure" };
  }
  if (signal.aborted) return { reason: "model-timeout" };
  const invalid = { reason: "validation" } as const;
  try {
    // Flat schemas: reject duplicate keys and non-literal slot numbers.
    if (typeof raw !== "string" || raw.length > 512) return invalid;
    const result = proposal.parse(JSON.parse(raw));
    if (
      raw.split(":").length !== Object.keys(result).length + 1 ||
      (result.linked && !openQuestion)
    )
      return invalid;
    const { linked, purpose } = result;
    if (
      (event.forwarded && (purpose !== "material" || linked)) ||
      ((linked || openQuestion?.directReply) &&
        purpose !== openQuestion?.purpose)
    )
      return invalid;
    if (result.intent === "clarify")
      return { reason: "clarify", purpose, linked };
    if (result.intent === "reuse") {
      if (!/\[\s*[1-9]\d?\s*\]/u.test(raw)) return invalid;
      const row = s.rows[result.slots[0] - 1];
      return row && unique(s, row.thread)
        ? { thread: row.thread, purpose, linked }
        : invalid;
    }
    if (!creationAllowed) return { reason: "create-denied", purpose, linked };
    const name = safeLabel(result.name);
    if (
      !name ||
      name !== result.name ||
      !/\p{L}/u.test(name) ||
      key(name) === "general" ||
      s.rows.some((r) => matches(r, name))
    )
      return invalid;
    return { name, purpose, linked };
  } catch {
    return invalid;
  }
}
