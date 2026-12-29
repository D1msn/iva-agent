// A proposal never supplies an address. Only the authenticated, bounded local
// book can bind a slot to an execution thread. The owner post stays in General.
import { z } from "zod";
import { isRecord, isSafeInteger } from "../../packages/guards/index.ts";
import {
  edit,
  key,
  named,
  positive,
  safeLabel,
  scope,
  type Book,
  type Bot,
  type Address,
} from "./private-topic-book.ts";
import { active, safeLine } from "./topic-records.ts";
import { deletionTarget, digestValue, topicSource } from "./topic-request.ts";
import { chatKeyOf, chatState, getChatStatus } from "./run-status.ts";
import { TELEGRAM_QUEUE_RECEIPT_FIELD } from "./telegram-parts.ts";
import type { TopicChoice } from "./private-topics.ts";

const MAX_AGE = 300;
const MAX_PROJECTS = 16;
const CLARIFY =
  "В какой теме продолжить? Повтори просьбу в нужной теме. Работу пока не начинала.";
const digest = (value: unknown) => digestValue(JSON.stringify(value));
type Raw = Record<string, unknown>;
export type Classifier = (
  input: string,
  signal: AbortSignal,
) => Promise<string>;
type Event = {
  address: Address;
  id: number;
  update: number;
  date: number;
  text: string;
  fingerprint: string;
};
export type ProjectExecution = {
  thread: number;
  project: string;
  description: string;
  binding: string;
};

// Called after physical topic resolution, never on a reply or on a synthetic
// envelope. Also used to recheck the *same* body at authenticated acceptance.
function eventOf(
  update: Raw,
  bot: Bot | null,
  env: NodeJS.ProcessEnv,
): Event | undefined {
  const msg = update.message;
  if (!isRecord(msg) || !isRecord(msg.chat) || !isRecord(msg.from)) return;
  const address = scope(bot, msg.chat.id, env);
  if (
    !address ||
    !isSafeInteger(update.update_id) ||
    update.update_id < 0 ||
    update.update_id >= 2 ** 52 ||
    !Object.keys(update).every((k) => k === "message" || k === "update_id") ||
    !positive(msg.message_id) ||
    !positive(msg.date) ||
    msg.message_thread_id !== undefined ||
    msg.reply_to_message !== undefined ||
    msg.has_protected_content !== undefined ||
    !topicSource(msg, address.botId) ||
    typeof msg.text !== "string" ||
    msg.text.trimStart().startsWith("/") ||
    (Array.isArray(msg.entities) &&
      msg.entities.some((e) => !isRecord(e) || e.type === "bot_command")) ||
    deletionTarget(msg.text) ||
    !safeLine(msg.text)
  )
    return;
  const { message_id: id, date, text } = msg;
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
    ]),
  };
}
function fresh(event: Event) {
  const age = Math.floor(Date.now() / 1000) - event.date;
  return age >= -15 && age <= MAX_AGE;
}
function confirmed(book: Book, event: Event) {
  const post = book.posts?.[event.id];
  return (
    book.messages[event.id] === null &&
    post?.kind === "text" &&
    post.author === "owner" &&
    post.at === event.date
  );
}
function free(event: Event, thread?: number) {
  const status = getChatStatus(chatKeyOf(event.address.chatId, thread));
  return (
    chatState(status) === "free" && !status?.pendingInputRequestIds?.length
  );
}
function acceptsNewWork(event: Event, thread: number) {
  const status = getChatStatus(chatKeyOf(event.address.chatId, thread));
  // Ordinary active work can wait in FIFO. A question cannot be consumed or interrupted.
  return (
    !status?.pendingInputRequestIds?.length &&
    ["free", "turn", "accepted"].includes(chatState(status))
  );
}
function snapshot(book: Book) {
  const rows = [];
  const unresolved = new Set(book.pending?.map((p) => key(p.project)));
  for (const id of book.topics) {
    const row = book.labels?.[id];
    if (
      row?.project &&
      (book.removed?.[id] === "uncertain" ||
        row.renameAttempt?.status === "uncertain")
    )
      unresolved.add(key(row.project));
  }
  for (const id of book.topics) {
    const row = book.labels?.[id];
    if (
      !row?.project ||
      !active(book, id) ||
      row.profile?.status === "paused" ||
      row.profile?.status === "done"
    )
      continue;
    const project = safeLabel(row.project);
    // Never let truncation or filtering turn a tie into a unique match.
    if (!project || !row.projectEvent || rows.length >= MAX_PROJECTS) return;
    const description = row.profile?.description ?? "";
    const uncertain =
      row.sendAttempt?.status === "uncertain" ||
      unresolved.has(key(project)) ||
      book.deletion?.id === id ||
      book.legacy?.some((r) => r.id === id);
    rows.push({
      thread: id,
      project,
      description,
      uncertain: !!uncertain,
      revision: [
        row.projectEvent,
        row.profileEvent,
        row.archiveEvent,
        row.closeEvent,
        row.event,
      ],
    });
  }
  if (!rows.length) return;
  const profiles = rows.map(({ project, description }, i) => ({
    slot: i + 1,
    project,
    description,
  }));
  if (JSON.stringify(profiles).length > 5000) return;
  return { rows, profiles, stamp: digest(rows) };
}
type Snapshot = NonNullable<ReturnType<typeof snapshot>>;
function unique(s: Snapshot, thread: number) {
  const row = s.rows.find((r) => r.thread === thread);
  if (
    !row ||
    row.uncertain ||
    s.rows.filter((r) => key(r.project) === key(row.project)).length !== 1
  )
    return;
  return {
    thread,
    project: row.project,
    description: row.description,
    binding: digest(row),
  };
}
const proposal = z.discriminatedUnion("intent", [
  z.strictObject({ intent: z.literal("general") }),
  z.strictObject({ intent: z.literal("clarify") }),
  z.strictObject({
    intent: z.literal("work"),
    slots: z
      .array(z.number().int().min(1).max(MAX_PROJECTS))
      .min(1)
      .max(MAX_PROJECTS),
  }),
]);
async function propose(event: Event, s: Snapshot, classify: Classifier) {
  const signal = AbortSignal.timeout(6000);
  try {
    const input = JSON.stringify({ profiles: s.profiles, message: event.text });
    const raw = await Promise.race([
      classify(input, signal),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("timeout")), {
          once: true,
        }),
      ),
    ]);
    if (raw.length > 256) return;
    const result = proposal.parse(JSON.parse(raw));
    if (result.intent === "general") return null;
    if (result.intent !== "work" || result.slots.length !== 1) return;
    const selected = s.rows[result.slots[0] - 1];
    if (selected && unique(s, selected.thread)) return selected.thread;
  } catch {
    /* No model text or provider errors in poller logs. */
  }
  return;
}

// Duplicate poll deliveries may overlap before the durable decision. Do not
// hold the address book lock while waiting for an external model.
const selecting = new Map<string, ReturnType<typeof propose>>();
function proposalFor(event: Event, s: Snapshot, classify: Classifier) {
  const id = event.fingerprint + s.stamp;
  const existing = selecting.get(id);
  if (existing) return existing;
  const pending = propose(event, s, classify).finally(() =>
    selecting.delete(id),
  );
  selecting.set(id, pending);
  return pending;
}

// The Bridge may retry a failed inbox write. Never change its destination,
// repeat an uncertain clarification, or re-run a decision on an offset replay.
export type GeneralDecision =
  | { consumed: true }
  | { consumed: false; thread?: number; admitted: () => Promise<void> };
export async function planGeneral(
  update: Raw,
  bot: Bot,
  classify: Classifier,
  ask: (pick: TopicChoice) => Promise<void>,
  pending: () => boolean,
  env = process.env,
): Promise<GeneralDecision | undefined> {
  if (
    env.TELEGRAM_GENERAL_ROUTING !== "on" ||
    !env.TELEGRAM_WEBHOOK_SECRET_TOKEN
  )
    return;
  const event = eventOf(update, bot, env);
  if (!event) return;
  const { address, id, fingerprint } = event;
  const initial = await edit(address, (book) => {
    // Telegram owns both IDs. A conflicting delivery must never relabel
    // another owner's post with the same update_id (including a retry).
    if (
      Object.entries(book.generalRoutes ?? {}).some(
        ([message, route]) =>
          route.update === event.update && Number(message) !== id,
      )
    )
      return { conflict: true };
    const saved = book.generalRoutes?.[id];
    if (saved) return { saved };
    if (
      !confirmed(book, event) ||
      !fresh(event) ||
      book.latestOwner !== id ||
      !free(event) ||
      pending()
    )
      return;
    const s = snapshot(book);
    if (s) return { s };
    return;
  });
  if (!initial) return;
  if (initial.conflict) return { consumed: true };
  const target = initial.s
    ? await proposalFor(event, initial.s, classify)
    : undefined;
  const decision = await edit(address, (book) => {
    const routes = (book.generalRoutes ??= {});
    const old = routes[id];
    if (old)
      return old.fingerprint === fingerprint && !old.admitted && !old.claimed
        ? old
        : undefined;
    if (!initial.s || !confirmed(book, event)) return;
    const waiting = pending();
    const general = target === null && !waiting;
    const route =
      !general &&
      target != null &&
      !waiting &&
      free(event) &&
      fresh(event) &&
      book.latestOwner === id &&
      snapshot(book)?.stamp === initial.s.stamp &&
      acceptsNewWork(event, target)
        ? target
        : undefined;
    const result = {
      fingerprint,
      update: event.update,
      ...(route ? { thread: route, stamp: initial.s.stamp } : {}),
      ...(!general && !route ? { claimed: true as const } : {}),
    };
    routes[id] = result;
    return result;
  });
  if (!decision) return { consumed: true };
  if (decision.claimed) {
    await ask({ chatId: address.chatId, text: CLARIFY }).catch(() =>
      console.warn("[telegram] general clarification uncertain"),
    );
    return { consumed: true };
  }
  return {
    consumed: false,
    thread: decision.thread,
    admitted: async () => {
      await edit(address, (book) => {
        const saved = book.generalRoutes?.[id];
        if (saved?.fingerprint === fingerprint) saved.admitted = true;
      });
    },
  };
}

// One atomic claim *before* entering Eve. An ambiguous crash is not a warrant
// to start again. A missing/stale record can never fall back to another chat.
export async function claimGeneral(
  raw: unknown,
  bot: Bot | null,
  env: NodeJS.ProcessEnv,
): Promise<ProjectExecution | { stale: true; chatId: string } | undefined> {
  if (
    !isRecord(raw) ||
    !isRecord(raw.message) ||
    !named(raw.iva_execution_thread)
  )
    return;
  const { iva_execution_thread: thread, ...update } = raw;
  const message = { ...raw.message };
  delete message[TELEGRAM_QUEUE_RECEIPT_FIELD];
  const event = eventOf({ ...update, message }, bot, env);
  if (!event) return;
  return edit(event.address, (book) => {
    const saved = book.generalRoutes?.[event.id];
    if (
      saved?.fingerprint !== event.fingerprint ||
      saved.claimed ||
      saved.thread !== thread ||
      saved.update !== event.update
    )
      return;
    saved.claimed = true;
    const current = snapshot(book);
    if (
      env.TELEGRAM_GENERAL_ROUTING !== "on" ||
      !current ||
      current.stamp !== saved.stamp ||
      !fresh(event) ||
      !confirmed(book, event) ||
      !free(event, thread)
    )
      return { stale: true as const, chatId: event.address.chatId };
    return unique(current, thread);
  });
}

// A topic may be archived, closed, deleted or reassigned while the answer is
// generated. Never send that result to the changed destination or to General.
export async function canPublishProject(
  bot: Bot | null,
  chatId: string,
  thread: number | undefined,
  attrs: Readonly<Record<string, unknown>>,
  env = process.env,
) {
  const addr = scope(bot, chatId, env);
  if (
    !addr ||
    !named(thread) ||
    attrs.iva_execution_thread !== String(thread) ||
    attrs.chat_id !== addr.chatId ||
    attrs.user_id !== addr.chatId ||
    attrs.message_thread_id !== undefined ||
    env.TELEGRAM_GENERAL_ROUTING !== "on"
  )
    return false;
  try {
    return await edit(addr, (book) => {
      const current = snapshot(book);
      const selected = current && unique(current, thread);
      return !!selected && selected.binding === attrs.iva_execution_binding;
    });
  } catch {
    return false;
  }
}
