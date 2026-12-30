// A proposal never supplies an address. Only the authenticated, bounded local
// book can bind a slot to an execution thread. The owner post stays in General.
import {
  botIdFromToken,
  resolveTelegramBot,
  type TelegramBotConfig,
} from "../../packages/telegram-bots/index.ts";
import {
  generalEnabled,
  generalInbox,
  generalQuestion,
  WHERE,
} from "./general-policy.ts";
import { manage } from "./topic-api.ts";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { isRecord, isSafeInteger } from "../../packages/guards/index.ts";
import {
  bind,
  edit,
  privatePostId,
  key,
  matches,
  named,
  positive,
  safeLabel,
  scope,
  type Book,
  type Bot,
  type Address,
} from "./private-topic-book.ts";
import { traceGeneralRoute } from "./trace.ts";
import { active, safeLine } from "./topic-records.ts";
import { deletionTarget, digestValue, topicSource } from "./topic-request.ts";
import { chatKeyOf, chatState, getChatStatus } from "./run-status.ts";
import { TELEGRAM_QUEUE_RECEIPT_FIELD } from "./telegram-parts.ts";
import type { TopicChoice } from "./private-topics.ts";
import type { TelegramQueueUpdate } from "../../scripts/lib/telegram-queue.ts";

const MAX_AGE = 300;
const MAX_PROJECTS = 64;
const MAX_JSON = 16000;
const MIN_CONFIDENCE = 0.99;
const CLARIFY = "В какую тему направить запрос?";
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
export function eventOf(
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
      msg.is_topic_message,
    ]),
  };
}
export function fresh(event: Event) {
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
// A display name confirmed by a Telegram event is useful even without an
// explicit project binding. Never fabricate a name from a numeric ID.
function snapshot(book: Book) {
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
  let incomplete = false;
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
      incomplete = true;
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
  const profiles = rows.map(({ project, name, description }, i) => ({
    slot: i + 1,
    project,
    name,
    description,
  }));
  const size = JSON.stringify(profiles).length;
  if (size > MAX_JSON) return;
  const candidates = rows;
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
type Snapshot = NonNullable<ReturnType<typeof snapshot>>;
function unique(s: Snapshot, thread: number) {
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
const confidence = z.number().min(MIN_CONFIDENCE).max(1);
const proposal = z.discriminatedUnion("intent", [
  z.strictObject({ intent: z.literal("clarify") }),
  z.strictObject({
    intent: z.literal("work"),
    confidence,
    slots: z.tuple([z.number().int().min(1).max(MAX_PROJECTS)]),
  }),
  z.strictObject({
    intent: z.literal("create"),
    confidence,
    name: z.string().min(1).max(64),
  }),
]);
async function propose(
  event: Event,
  s: Snapshot,
  classify: Classifier,
  creationAllowed: boolean,
) {
  const signal = AbortSignal.timeout(6000);
  try {
    const input = JSON.stringify({
      profiles: s.profiles,
      message: event.text,
      creationAllowed,
    });
    const raw = await Promise.race([
      classify(input, signal),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("timeout")), {
          once: true,
        }),
      ),
    ]);
    // Flat schemas: count delimiters to reject duplicate keys. Decimal numbers
    // only; no rounding across the confidence or integer boundary.
    if (
      typeof raw !== "string" ||
      raw.length > 256 ||
      /\d[eE]|\.\d{16}/u.test(raw)
    )
      return;
    const result = proposal.parse(JSON.parse(raw));
    if (
      raw.split(":").length !== Object.keys(result).length + 1 ||
      result.intent === "clarify"
    )
      return;
    if (result.intent === "work") {
      const row = s.rows[result.slots[0] - 1];
      if (row && unique(s, row.thread)) return { thread: row.thread };
      return;
    }
    if (!creationAllowed) return;
    const name = safeLabel(result.name);
    if (
      !name ||
      name !== result.name ||
      !/\p{L}/u.test(name) ||
      !/^[\p{L}\p{M}\p{N} ()+.,—–_-]+$/u.test(name) ||
      key(name) === "general"
    )
      return;
    // A precise name collision is NOT evidence that the suggested new task
    // belongs to the existing thread. Ask rather than create or reassign.
    if (!s.rows.some((r) => matches(r, name))) return { name };
  } catch {
    /* No prompt, response or provider detail in logs. */
  }
  return;
}

// A clarification is a short-lived capability, not a second durable inbox.
// Keep at most one original per owner in the Bridge, never in the topic index.
// A restart, later owner post or missing Bot API receipt fails closed.
type Question = {
  original: TelegramQueueUpdate;
  event: Event;
  stamp: string;
  choices: Map<string, number>;
  post: number;
  busy?: boolean;
  retry?: string;
};
const questions = new Map<string, Question>();
const ownerKey = (a: Address) => `${a.botId}:${a.chatId}`;
const PREFIX = "iva_gr:";
export const isGeneralChoice = (data: unknown) =>
  typeof data === "string" && data.startsWith(PREFIX);

async function askDestination(
  original: TelegramQueueUpdate,
  event: Event,
  s: Snapshot,
  ask: (pick: TopicChoice) => Promise<unknown>,
) {
  const { address, id } = event;
  const choices = new Map<string, number>();
  const button = (text: string, slot: number) => {
    const data = PREFIX + randomBytes(16).toString("hex");
    choices.set(data, slot);
    return [{ text, callback_data: data }];
  };
  const keyboard = [];
  for (const [i, row] of s.rows.entries()) {
    if (unique(s, row.thread) && row.project.length <= 55)
      keyboard.push(button(`В тему · ${row.project}`, i + 1));
  }
  if (!keyboard.length) {
    await ask({ chatId: address.chatId, text: WHERE });
    return;
  }
  const raw = await ask({ chatId: address.chatId, text: CLARIFY, keyboard });
  const post = privatePostId(raw, address.botId, address.chatId, null);
  if (
    !post ||
    post <= id ||
    !isRecord(raw) ||
    !isRecord(raw.result) ||
    raw.result.text !== CLARIFY
  )
    return;
  const current = await edit(
    address,
    (book) =>
      book.latestOwner === id &&
      confirmed(book, event) &&
      fresh(event) &&
      book.generalRoutes?.[id]?.fingerprint === event.fingerprint &&
      bind(book, post, null),
  );
  if (!current) return;
  const key = ownerKey(address);
  questions.set(key, { original, event, stamp: s.stamp, choices, post });
  setTimeout(() => {
    if (questions.get(key)?.post === post) questions.delete(key);
  }, MAX_AGE * 1000).unref();
}

// Only the reserved buttons on the confirmed bot post can select work. Never
// treat a tap's data, sender-provided text or a reply as a new instruction.
export async function resumeGeneral(
  update: TelegramQueueUpdate,
  bot: Bot | null,
  pending: (original: TelegramQueueUpdate, thread?: number) => boolean,
  admit: (candidate: TelegramQueueUpdate) => Promise<string>,
  env = process.env,
) {
  const cb = update.callback_query;
  const msg = cb?.message;
  const address = scope(bot, msg?.chat?.id, env);
  if (
    !address ||
    !cb ||
    !msg ||
    !cb.from ||
    !msg.chat ||
    !generalEnabled(env) ||
    !env.TELEGRAM_WEBHOOK_SECRET_TOKEN ||
    !isSafeInteger(update.update_id) ||
    update.update_id < 0 ||
    update.update_id >= 2 ** 52 ||
    !Object.keys(update).every(
      (k) => k === "update_id" || k === "callback_query",
    ) ||
    !Object.keys(cb).every((k) =>
      ["id", "from", "message", "data", "chat_instance"].includes(k),
    ) ||
    !Object.keys(msg).every((k) =>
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
    ) ||
    typeof cb.id !== "string" ||
    !cb.id ||
    typeof cb.data !== "string" ||
    cb.from.is_bot !== false ||
    cb.from.id !== msg.chat.id ||
    msg.from?.is_bot !== true ||
    msg.text !== CLARIFY ||
    !positive(msg.date) ||
    msg.date > Math.floor(Date.now() / 1000) + 15 ||
    !privatePostId(
      { ok: true, result: msg },
      address.botId,
      address.chatId,
      null,
    )
  )
    return;
  const key = ownerKey(address);
  const q = questions.get(key);
  const slot = q?.choices.get(cb.data);
  if (
    !q ||
    q.busy ||
    !slot ||
    msg.date < q.event.date ||
    msg.message_id !== q.post ||
    update.update_id <= q.event.update
  )
    return;
  const selection = digest([update.update_id, cb.id, cb.data]);
  if (q.retry && q.retry !== selection) return;
  q.busy = true;
  try {
    const { event, original } = q;
    if (eventOf(original, bot, env)?.fingerprint !== event.fingerprint) return;
    const candidate = await edit(address, (book) => {
      const saved = book.generalRoutes?.[event.id];
      const s = snapshot(book);
      const thread = s?.rows[slot - 1]?.thread;
      if (
        !saved ||
        saved.fingerprint !== event.fingerprint ||
        saved.update !== event.update ||
        book.messages[q.post] !== null ||
        book.latestOwner !== event.id ||
        !fresh(event) ||
        !confirmed(book, event) ||
        !free(event) ||
        pending(original, thread) ||
        !s ||
        s.stamp !== q.stamp ||
        !thread ||
        !unique(s, thread) ||
        !acceptsNewWork(event, thread)
      )
        return;
      // Permanently block replay of the original before handing off to the
      // normal inbox. Only an explicit write failure can retry the same tap.
      if (q.retry) {
        if (!saved.admitted || saved.thread !== thread || saved.claimed) return;
      } else {
        if (!saved.claimed || saved.admitted || saved.thread) return;
        saved.admitted = true;
        saved.thread = thread;
        saved.stamp = q.stamp;
        delete saved.claimed;
      }
      return { ...original, iva_execution_thread: thread };
    });
    if (!candidate) return;
    const status = await admit(candidate);
    if (status === "write-failed") {
      q.retry = selection;
      return "retry";
    }
    if (questions.get(key) === q) questions.delete(key);
    if (status === "owned") traceGeneralRoute("manual");
    return status === "owned" ? "accepted" : undefined;
  } finally {
    q.busy = false;
  }
}

// Claim before classification, creation and admission. Only a *known* failed
// inbox write can be retried, with the original named destination.
export type GeneralDecision =
  | { consumed: true }
  | { consumed: false; thread: number; writeFailed: () => Promise<void> }
  | { consumed: false; answer: string };
const consumed = { consumed: true } as const;
export async function planGeneral(
  update: TelegramQueueUpdate,
  bot: TelegramBotConfig,
  classify: Classifier,
  ask: (pick: TopicChoice) => Promise<unknown>,
  pending: (thread?: number) => boolean,
  env = process.env,
): Promise<GeneralDecision | undefined> {
  const address = generalInbox(update.message, bot, env);
  if (!address) return;
  const askWhere = async (
    reason:
      | "unavailable"
      | "protected"
      | "stale"
      | "create-unconfirmed" = "unavailable",
  ) => {
    traceGeneralRoute(reason);
    await ask({
      chatId: address.chatId,
      text:
        reason === "create-unconfirmed"
          ? "Создание темы не подтверждено. Работу не начинала. Проверь список тем перед повторной просьбой."
          : WHERE,
    }).catch(() => console.warn("[telegram] general clarification uncertain"));
    return consumed;
  };
  if (
    botIdFromToken(bot.token) !== address.botId ||
    !env.TELEGRAM_WEBHOOK_SECRET_TOKEN ||
    pending()
  )
    return askWhere();
  const answer = pendingAnswer(update, bot, env);
  if (answer) {
    traceGeneralRoute("question");
    return { consumed: false, answer: answer.stamp };
  }
  const event = eventOf(update, bot, env);
  if (!event || !fresh(event) || !free(event)) return askWhere("protected");
  const { id, fingerprint } = event;
  const live = (thread?: number) =>
    !!generalInbox(update.message, bot, env) &&
    !!env.TELEGRAM_WEBHOOK_SECRET_TOKEN &&
    eventOf(update, bot, env)?.fingerprint === fingerprint &&
    fresh(event) &&
    free(event) &&
    !pending(thread);
  const current = (book: Book) =>
    book.generalRoutes?.[id]?.update === event.update &&
    book.generalRoutes[id].claimed === true &&
    !book.generalRoutes[id].admitted &&
    book.generalRoutes[id].thread === undefined &&
    confirmed(book, event) &&
    book.latestOwner === id &&
    book.generalRoutes?.[id]?.fingerprint === fingerprint;
  const admit = (thread: number): GeneralDecision => ({
    consumed: false,
    thread,
    writeFailed: async () => {
      await edit(
        address,
        (book) => {
          const saved = book.generalRoutes?.[id];
          if (
            saved?.fingerprint === fingerprint &&
            saved.thread === thread &&
            !saved.claimed
          )
            delete saved.admitted;
        },
        true,
      );
    },
  });
  const initial = await edit(
    address,
    (book) => {
      const routes = (book.generalRoutes ??= {});
      const saved = routes[id];
      if (saved) {
        if (
          saved.fingerprint !== fingerprint ||
          saved.admitted ||
          saved.claimed ||
          !saved.thread ||
          !confirmed(book, event) ||
          !live(saved.thread) ||
          snapshot(book)?.stamp !== saved.stamp ||
          !acceptsNewWork(event, saved.thread)
        )
          return { decision: consumed };
        saved.admitted = true;
        return { decision: admit(saved.thread) };
      }
      if (
        Object.values(routes).some((r) => r.update === event.update) ||
        book.latestOwner !== id
      )
        return { decision: consumed };
      if (!confirmed(book, event) || !live()) return;
      routes[id] = { fingerprint, update: event.update, claimed: true };
      return { snapshot: snapshot(book) };
    },
    true,
  );
  if (initial?.decision) {
    traceGeneralRoute("replay");
    return initial.decision;
  }
  const s = initial?.snapshot;
  if (!s) return askWhere();
  const original = structuredClone(update);
  const allowCreate = () =>
    env.TELEGRAM_GENERAL_ROUTING === "topics" &&
    s.canCreate &&
    resolveTelegramBot(null, env)?.token === bot.token;
  const choice =
    !s.incomplete && (s.rows.length || allowCreate())
      ? await propose(event, s, classify, allowCreate())
      : undefined;
  const clarify = async () => {
    if (
      !live() ||
      !(await edit(
        address,
        (b) => current(b) && snapshot(b)?.stamp === s.stamp,
        true,
      ))
    )
      return askWhere();
    traceGeneralRoute("uncertain");
    await askDestination(original, event, s, ask).catch(() =>
      console.warn("[telegram] general clarification uncertain"),
    );
    return consumed;
  };
  if (!choice) return clarify();
  // Fence the same catalogue before forwarding and again before admission.
  const createdCurrent = (book: Book, target: number) => {
    const row = book.labels?.[target];
    const next = snapshot(book);
    return (
      !!choice.name &&
      current(book) &&
      allowCreate() &&
      live(target) &&
      acceptsNewWork(event, target) &&
      !!next &&
      !!unique(next, target) &&
      row?.createdBy === id &&
      row.projectEvent === id &&
      row.name === choice.name &&
      row.project === choice.name &&
      snapshot({ ...book, topics: book.topics.filter((t) => t !== target) })
        ?.stamp === s.stamp
    );
  };
  let thread = choice.thread;
  let forwarded: number | undefined;
  if (choice.name) {
    const name = choice.name;
    const permitted = () =>
      live(thread) &&
      allowCreate() &&
      botIdFromToken(bot.token) === address.botId &&
      (!thread || acceptsNewWork(event, thread));
    const { createTopic, forwardCreatedOriginal } =
      await import("./topics-tool.ts");
    const receiver = {
      address,
      bot,
      revision: id,
      replay: false,
      live: permitted,
      fetchImpl: (url: RequestInfo | URL, init?: RequestInit) => {
        if (!permitted()) throw new Error("inactive route");
        return fetch(url, init);
      },
    };
    const result = await manage(address, () =>
      createTopic(
        receiver,
        { name, project: name, request: id },
        undefined,
        (book) =>
          current(book) &&
          snapshot(book)?.stamp === s.stamp &&
          !book.writes?.[id],
      ),
    ).catch(() => undefined);
    if (
      !result?.ok ||
      !("topic" in result) ||
      result.status !== "created" ||
      result.topic?.name !== name ||
      result.topic.project !== name
    )
      return askWhere("create-unconfirmed");
    thread = result.topic.id;
    const transfer: unknown = await forwardCreatedOriginal(
      result,
      original,
      receiver,
      createdCurrent,
      env,
    );
    if (
      !isRecord(transfer) ||
      transfer.ok !== true ||
      transfer.status !== "sent" ||
      !isRecord(transfer.topic) ||
      transfer.topic.id !== thread ||
      !Array.isArray(transfer.sent) ||
      transfer.sent.length !== 1 ||
      !positive(transfer.sent[0])
    ) {
      traceGeneralRoute("forward-unconfirmed");
      await ask({
        chatId: address.chatId,
        text: "Пересылка не подтверждена. Оригинал остался в General, работу не начинала.",
      }).catch(() => console.warn("[telegram] general status uncertain"));
      return consumed;
    }
    forwarded = transfer.sent[0];
  }
  if (!thread) return clarify();
  const target = thread;
  const decided = await edit(
    address,
    (book) => {
      if (!current(book) || !live(target) || !acceptsNewWork(event, target))
        return;
      const saved = book.generalRoutes![id];
      const next = snapshot(book);
      if (!next || !unique(next, target)) return;
      if (choice.name) {
        const steps = book.writes?.[id];
        if (
          !createdCurrent(book, target) ||
          !forwarded ||
          book.messages[forwarded] !== target ||
          book.posts?.[forwarded]?.author !== "transfer" ||
          !Array.isArray(steps) ||
          steps.length !== 1 ||
          !steps[0].done ||
          steps[0].slot !== `forward:${target}:${id}` ||
          steps[0].outputs?.[0] !== forwarded
        )
          return;
      } else if (next.stamp !== s.stamp) return;
      saved.thread = target;
      saved.stamp = next.stamp;
      saved.admitted = true;
      delete saved.claimed;
      return admit(target);
    },
    true,
  );
  if (decided) {
    traceGeneralRoute(choice.name ? "created" : "reuse");
    return decided;
  }
  return askWhere("stale");
}

// A plain owner answer can continue an existing question. A quote, command,
// forwarded item, attachment or stale button cannot start work through it.
export function pendingAnswer(
  update: Raw,
  bot: Bot | null,
  env: NodeJS.ProcessEnv,
) {
  const m = update.message;
  if (!isRecord(m) || !isRecord(m.chat)) return;
  const address = generalInbox(m, bot, env);
  if (!address) return;
  const q = generalQuestion(address.chatId);
  if (!q) return;
  const message = { ...m };
  delete message[TELEGRAM_QUEUE_RECEIPT_FIELD];
  const reply = message.reply_to_message;
  if (reply !== undefined) {
    if (
      !isRecord(reply) ||
      !isRecord(reply.from) ||
      !isRecord(reply.chat) ||
      reply.chat.type !== "private" ||
      reply.chat.id !== m.chat.id ||
      reply.from.is_bot !== true ||
      String(reply.from.id) !== address.botId ||
      !positive(reply.message_id) ||
      named(reply.message_thread_id) ||
      reply.is_topic_message === true ||
      reply.forward_origin !== undefined
    )
      return;
    delete message.reply_to_message;
  }
  const event = eventOf({ ...update, message }, bot, env);
  if (event && fresh(event))
    return {
      ...q,
      reply: !!reply,
      chatId: address.chatId,
      stamp: digest([event.fingerprint, reply, q]),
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
      !saved.admitted ||
      saved.claimed ||
      saved.thread !== thread ||
      saved.update !== event.update
    )
      return;
    saved.claimed = true;
    const current = snapshot(book);
    if (
      !generalEnabled(env) ||
      !env.TELEGRAM_WEBHOOK_SECRET_TOKEN ||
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
export async function claimProjectReply(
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
    typeof attrs.message_id !== "string" ||
    attrs.iva_execution_thread !== String(thread) ||
    attrs.chat_id !== addr.chatId ||
    attrs.user_id !== addr.chatId ||
    attrs.message_thread_id !== undefined ||
    !generalEnabled(env)
  )
    return false;
  try {
    return await edit(addr, (book) => {
      const current = snapshot(book);
      const selected = current && unique(current, thread);
      const saved = book.generalRoutes?.[String(attrs.message_id)];
      if (
        !selected ||
        selected.binding !== attrs.iva_execution_binding ||
        !saved?.claimed ||
        saved.thread !== thread ||
        saved.publishing
      )
        return false;
      saved.publishing = true;
      return true;
    });
  } catch {
    return false;
  }
}
