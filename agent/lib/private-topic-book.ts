// A Telegram address book, not a second session store. No message bodies or
// callback payloads. An absent binding is different from a confirmed root.
import {
  topicProfile,
  type TopicProfile,
  postRecord,
  type PostRecord,
} from "./topic-records.ts";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../../packages/guards/index.ts";
import { named, positive, type Address, type Bot } from "./topic-scope.ts";
export {
  named,
  positive,
  scope,
  type Address,
  type Bot,
} from "./topic-scope.ts";
import {
  hasInboundAttackSignal,
  sanitizeInbound,
  scanOutbound,
} from "./security-gate.ts";
import { dataDir } from "./data-dir.ts";
import { acquireLock, releaseLock, saveJsonAtomic } from "./json-store.ts";

export type Topic = number | null;
// Existing v1 labels only have name + event. Keep field clocks independent:
// an icon-only edit must not erase or block the corresponding name event.
type Attempt = {
  request: number;
  status: "uncertain" | "rejected" | "confirmed";
};
export type Label = {
  profile?: TopicProfile;
  profileEvent?: number;
  renameAttempt?: Attempt;
  iconAttempt?: Attempt;
  sendAttempt?: Attempt;
  closed?: boolean;
  closeEvent?: number;
  name?: string;
  event?: number;
  icon?: string;
  iconEvent?: number;
  project?: string;
  projectEvent?: number;
  archived?: boolean;
  archiveEvent?: number;
  createdBy?: number;
};
export type Reservation = { name: string; project: string; request: number };
export const topicsRelease = "topics-7002.1";
export type Book = {
  topicsRelease?: string;
  version: 1;
  // Older builds could use the service message itself as a thread. Keep
  // ambiguous evidence for recovery, never as active routing information.
  addressed?: true;
  legacy?: { id: number; row?: Label; receipts: number[] }[];
  topics: number[];
  messages: Record<string, Topic>;
  posts?: Record<string, PostRecord>;
  recovered?: Record<string, true>;
  labels?: Record<string, Label>;
  pending?: Reservation[];
  latestOwner?: number;
  previousOwner?: number;
  generalRoutes?: Record<
    string,
    {
      fingerprint: string;
      clarification?: string;
      material?: true;
      update: number;
      thread?: number;
      stamp?: string;
      admitted?: true;
      claimed?: true;
      publishing?: true;
    }
  >;
  deletion?: {
    request: number;
    thread: Topic;
    id: number;
    post: number;
    issued: number;
    byName: boolean;
    digest: string;
  };
  removed?: Record<string, "uncertain" | "deleted">;
  writes?: Record<string, string | Step[]>;
  panel?: { clock: number; used: Record<string, number> };
};
export type Step = {
  slot: string;
  digest: string;
  done?: true;
  outputs?: number[];
};
// Ordered catalogue revisions, never Telegram message IDs. Integer revisions
// are Telegram events. Local changes sort strictly between observed events.
export const revision = (v: unknown): v is number =>
  typeof v === "number" && v > 0 && v < 2 ** 52;
// A successful HTTP exchange alone is not a receipt. The authenticated bot
// endpoint identifies the sender; Telegram's optional `from` must agree.
export function privatePostId(
  raw: unknown,
  botId: string | null,
  chatId: string,
  thread: Topic,
) {
  if (!isRecord(raw) || raw.ok !== true || !isRecord(raw.result)) return;
  const m = raw.result;
  if (
    !positive(m.message_id) ||
    !isRecord(m.chat) ||
    !positive(m.chat.id) ||
    String(m.chat.id) !== chatId ||
    m.chat.type !== "private" ||
    (m.from !== undefined &&
      (!isRecord(m.from) ||
        !positive(m.from.id) ||
        String(m.from.id) !== botId ||
        m.from.is_bot !== true)) ||
    (m.is_topic_message !== undefined &&
      m.is_topic_message !== (thread !== null)) ||
    (thread === null
      ? m.message_thread_id !== undefined && m.message_thread_id !== 1
      : !named(thread) || m.message_thread_id !== thread)
  )
    return;
  return m.message_id;
}

function validAttempt(value: unknown) {
  return (
    value === undefined ||
    (isRecord(value) &&
      revision(value.request) &&
      (value.status === "uncertain" ||
        value.status === "rejected" ||
        value.status === "confirmed"))
  );
}
function validRow(v: unknown) {
  return (
    isRecord(v) &&
    (v.profile === undefined
      ? v.profileEvent === undefined
      : revision(v.profileEvent) &&
        topicProfile.safeParse(v.profile).success) &&
    validAttempt(v.renameAttempt) &&
    validAttempt(v.iconAttempt) &&
    validAttempt(v.sendAttempt) &&
    (v.closeEvent === undefined
      ? v.closed === undefined
      : positive(v.closeEvent) && typeof v.closed === "boolean") &&
    (v.event === undefined
      ? v.name === undefined
      : revision(v.event) &&
        typeof v.name === "string" &&
        v.name.length <= 256) &&
    (v.iconEvent === undefined
      ? v.icon === undefined
      : revision(v.iconEvent) && validIcon(v.icon)) &&
    (v.project === undefined || validText(v.project)) &&
    (v.projectEvent === undefined ||
      (revision(v.projectEvent) && validText(v.project))) &&
    (v.createdBy === undefined || revision(v.createdBy)) &&
    (v.archiveEvent === undefined
      ? v.archived === undefined
      : revision(v.archiveEvent) && typeof v.archived === "boolean")
  );
}

// A v1 self-receipt can be either a genuine equal-ID thread or an invented
// one. Even other replies may have inherited the guess. Never mass-retarget
// them, copy their metadata to a different topic, or rewrite sessions.
function isolateLegacy(book: Book) {
  if (book.addressed) return;
  const suspect = new Map<number, number[]>();
  for (const id of book.topics) {
    if (book.messages[id] === id || book.labels?.[id]?.event === id)
      suspect.set(id, []);
  }
  for (const [k, v] of Object.entries(book.messages)) {
    if (v === null) continue;
    const receipts = suspect.get(v);
    if (receipts) {
      receipts.push(Number(k));
      delete book.messages[k];
    }
  }
  for (const [id, receipts] of suspect) {
    const row = book.labels?.[id];
    (book.legacy ??= []).push({ id, row, receipts });
    if (book.labels) delete book.labels[id];
  }
  book.topics = book.topics.filter((id) => !suspect.has(id));
  book.addressed = true;
}

// One atomic, bounded index per primary bot/owner pair, shared with the bridge.
export async function edit<T>(
  addr: Address,
  use: (book: Book) => T,
  requireExisting = false,
): Promise<T> {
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
        if (err.code === "ENOENT" && !requireExisting) return null;
        throw err;
      },
    );
    const book: Book =
      source === null
        ? { version: 1, addressed: true, topics: [], messages: {} }
        : (JSON.parse(source) as Book);
    if (
      book?.version !== 1 ||
      !Array.isArray(book.topics) ||
      !book.topics.every(named) ||
      new Set(book.topics).size !== book.topics.length ||
      (book.latestOwner !== undefined && !positive(book.latestOwner)) ||
      (book.previousOwner !== undefined && !positive(book.previousOwner)) ||
      (book.recovered !== undefined && (!isRecord(book.recovered) ||
        !Object.entries(book.recovered).every(([id, value]) =>
          positive(Number(id)) && String(Number(id)) === id && value === true))) ||
      (book.generalRoutes !== undefined &&
        (!isRecord(book.generalRoutes) ||
          !Object.entries(book.generalRoutes).every(
            ([id, r]) =>
              positive(Number(id)) &&
              String(Number(id)) === id &&
              isRecord(r) &&
              Number.isSafeInteger(r.update) &&
              r.update >= 0 &&
              r.update < 2 ** 52 &&
              typeof r.fingerprint === "string" &&
              /^[a-f0-9]{64}$/u.test(r.fingerprint) &&
              (r.material === undefined ||
                (r.material === true &&
                  r.claimed === true &&
                  r.admitted === undefined &&
                  r.thread === undefined &&
                  r.publishing === undefined)) &&
              (r.clarification === undefined ||
                (typeof r.clarification === "string" &&
                  /^[a-f0-9]{64}$/u.test(r.clarification))) &&
              (r.thread === undefined
                ? r.stamp === undefined
                : named(r.thread) &&
                  typeof r.stamp === "string" &&
                  /^[a-f0-9]{64}$/u.test(r.stamp)) &&
              (r.admitted === undefined || r.admitted === true) &&
              (r.claimed === undefined || r.claimed === true) &&
              (r.publishing === undefined ||
                (r.publishing === true &&
                  r.claimed === true &&
                  named(r.thread))),
          ))) ||
      (book.deletion !== undefined &&
        (!isRecord(book.deletion) ||
          !revision(book.deletion.request) ||
          !(book.deletion.thread === null || named(book.deletion.thread)) ||
          !named(book.deletion.id) ||
          !positive(book.deletion.issued) ||
          typeof book.deletion.byName !== "boolean" ||
          !positive(book.deletion.post) ||
          book.deletion.post <= book.deletion.request ||
          typeof book.deletion.digest !== "string" ||
          !/^[a-f0-9]{64}$/u.test(book.deletion.digest))) ||
      (book.removed !== undefined &&
        (!isRecord(book.removed) ||
          !Object.entries(book.removed).every(
            ([id, status]) =>
              named(Number(id)) &&
              String(Number(id)) === id &&
              (status === "uncertain" ||
                (status === "deleted" && !book.topics.includes(Number(id)))),
          ))) ||
      (book.panel !== undefined &&
        (!isRecord(book.panel) ||
          !revision(book.panel.clock) ||
          !isRecord(book.panel.used) ||
          !Object.entries(book.panel.used).every(
            ([k, v]) => /^[a-f0-9]{32}$/u.test(k) && positive(v),
          ))) ||
      (book.writes !== undefined &&
        (!isRecord(book.writes) ||
          !Object.entries(book.writes).every(
            ([id, digest]) =>
              positive(Number(id)) &&
              String(Number(id)) === id &&
              ((typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest)) ||
                (Array.isArray(digest) &&
                  digest.every(
                    (step) =>
                      isRecord(step) &&
                      typeof step.slot === "string" &&
                      typeof step.digest === "string" &&
                      /^[a-f0-9]{64}$/u.test(step.digest) &&
                      (step.outputs === undefined ||
                        (step.done === true &&
                          Array.isArray(step.outputs) &&
                          step.outputs.length > 0 &&
                          step.outputs.length <= 100 &&
                          step.outputs.every(
                            (n, i, arr) =>
                              positive(n) && n > (arr[i - 1] ?? Number(id)),
                          ))) &&
                      (step.done === undefined || step.done === true),
                  ))),
          ))) ||
      (book.pending !== undefined &&
        (!Array.isArray(book.pending) ||
          !book.pending.every(
            (r) =>
              isRecord(r) &&
              revision(r.request) &&
              validText(r.name) &&
              validText(r.project),
          ))) ||
      (book.labels !== undefined &&
        (!isRecord(book.labels) ||
          !Object.entries(book.labels).every(
            ([k, v]) =>
              book.topics.includes(Number(k)) &&
              String(Number(k)) === k &&
              validRow(v),
          ))) ||
      (book.addressed !== undefined && book.addressed !== true) ||
      (book.legacy !== undefined &&
        (!book.addressed ||
          !Array.isArray(book.legacy) ||
          !book.legacy.every(
            (v) =>
              isRecord(v) &&
              named(v.id) &&
              (v.row === undefined || validRow(v.row)) &&
              Array.isArray(v.receipts) &&
              v.receipts.every(positive),
          ))) ||
      !isRecord(book.messages) ||
      (book.posts !== undefined &&
        (!isRecord(book.posts) ||
          !Object.entries(book.posts).every(
            ([id, row]) =>
              Object.hasOwn(book.messages, id) &&
              postRecord.safeParse(row).success,
          ))) ||
      !Object.entries(book.messages).every(
        ([key, v]) =>
          positive(Number(key)) &&
          String(Number(key)) === key &&
          (v === null || named(v)),
      )
    )
      throw new Error("Invalid private topic index");
    const before = JSON.stringify(book);
    isolateLegacy(book);
    book.topicsRelease = topicsRelease;
    const value = use(book);
    if (JSON.stringify(book) !== before) {
      // Telegram message IDs increase within a chat; prune by ID, never by activity.
      const ids = Object.keys(book.messages)
        .map(Number)
        .sort((a, b) => a - b);
      for (const id of ids.slice(0, -2048)) delete book.messages[id];
      if (book.generalRoutes)
        for (const id of Object.keys(book.generalRoutes))
          if (book.messages[id] !== null) delete book.generalRoutes[id];
      if (book.recovered)
        for (const id of Object.keys(book.recovered))
          if (!Object.hasOwn(book.messages, id)) delete book.recovered[id];
      if (book.posts)
        for (const id of Object.keys(book.posts))
          if (!Object.hasOwn(book.messages, id)) delete book.posts[id];
      await saveJsonAtomic(file, book, { mode: 0o600 });
    }
    return value;
  } finally {
    releaseLock(lock, held);
  }
}
export function bind(book: Book, id: number, topic: Topic) {
  if (topic !== null && book.removed?.[topic]) return false;
  if (book.messages[id] !== undefined && book.messages[id] !== topic)
    return false;
  if (topic !== null && !book.topics.includes(topic)) book.topics.push(topic);
  book.messages[id] = topic;
  return true;
}

export function safeLabel(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    !/^[\p{L}\p{N}\p{M}\p{So} ()+_.,—-]+$/u.test(value) ||
    /\.[^ ]/u.test(value)
  )
    return;
  const filtered = sanitizeInbound(value, 256);
  if (
    filtered.blocked ||
    hasInboundAttackSignal(filtered) ||
    filtered.text !== value ||
    scanOutbound(value).findings.length
  )
    return;
  return value.normalize("NFC").trim().replace(/ +/gu, " ") || undefined;
}

function validText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 256;
}
export function validIcon(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value === "" || /^[1-9]\d{0,19}$/u.test(value))
  );
}
export function label(book: Book, id: number): Label {
  book.labels ??= {};
  return (book.labels[id] ??= {});
}
export function observe(
  book: Book,
  topic: number,
  event: number,
  created: boolean,
  data: Record<string, unknown>,
) {
  if (!bind(book, event, topic)) return;
  const row = label(book, topic);
  // Creation is baseline information only. Delayed creation must not undo
  // an edit, even when the service message has a higher ID than the thread.
  if (
    data.name !== undefined &&
    (row.event === undefined || (!created && row.event < event))
  ) {
    row.name = safeLabel(data.name) ?? "";
    row.event = event;
    if (
      !created &&
      row.renameAttempt?.status === "uncertain" &&
      event > row.renameAttempt.request &&
      row.name
    )
      delete row.renameAttempt;
  }
  const icon = data.icon_custom_emoji_id;
  if (
    validIcon(icon) &&
    (row.iconEvent === undefined || (!created && row.iconEvent < event))
  ) {
    row.icon = icon;
    row.iconEvent = event;
  }
}
export function key(value: string) {
  return value.normalize("NFC").trim().toLowerCase().replace(/ +/gu, " ");
}
export function matches(row: Label | undefined, ...queries: string[]) {
  const keys = queries.map(key);
  return [row?.name, row?.project].some((s) => !!s && keys.includes(key(s)));
}
export function describe(book: Book, bot: Bot, id: number) {
  const username = bot.username?.replace(/^@/u, "");
  const row = book.labels?.[id];
  return {
    id,
    name: safeLabel(row?.name) ?? null,
    project: safeLabel(row?.project) ?? null,
    icon: row?.icon || null,
    archived: row?.archived === true,
    ...(book.removed?.[id] ? { removal: book.removed[id] } : {}),
    link:
      username && /^[a-zA-Z0-9_]{5,32}$/u.test(username)
        ? `https://t.me/${username}/${id}`
        : null,
  };
}
export function page(
  book: Book,
  bot: Bot,
  query: string,
  archive: boolean,
  number: number,
) {
  const ids = book.topics.filter((id) => {
    const row = book.labels?.[id];
    return (
      (row?.archived === true) === archive &&
      (!query || query === String(id) || matches(row, query))
    );
  });
  const size = 6; // including two labels and a link per row, under 4096 UTF-16 units
  return {
    total: ids.length,
    next: ids.length > number * size ? number + 1 : null,
    topics: ids
      .slice((number - 1) * size, number * size)
      .map((id) => describe(book, bot, id)),
  };
}
