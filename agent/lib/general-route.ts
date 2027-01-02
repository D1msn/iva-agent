import { generalNotice } from "./general-notices.ts";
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
  named,
  positive,
  scope,
  type Book,
  type Bot,
  type Address,
} from "./private-topic-book.ts";
import { traceGeneralRoute } from "./trace.ts";
import {
  snapshot,
  unique,
  propose,
  type Snapshot,
  type Classifier,
} from "./general-selection.ts";
export type { Classifier };
import { digestValue } from "./topic-request.ts";
import { chatKeyOf, chatState, getChatStatus } from "./run-status.ts";
import {
  TELEGRAM_BUTTON_TAP_FIELD,
  TELEGRAM_QUEUE_RECEIPT_FIELD,
} from "./telegram-parts.ts";
import { hasForeignOrigin, type TopicChoice } from "./private-topics.ts";
import { transferRecorded } from "./general-forward.ts";
import {
  createTopic,
  forwardCreatedOriginal,
  forwardExistingMaterial,
  askAboutMaterial,
} from "./topics-tool.ts";
import {
  eventOf,
  routingEvent,
  confirmed,
  fresh,
  intakeOf,
  linked,
  CLARIFY,
  clarificationKey,
  MAX_AGE,
  type Clarification,
  type Event,
} from "./general-event.ts";
export { eventOf, fresh };

// Structural, read-only view of the wire fields we actually inspect. The
// Bridge owns its queue format, not a dependency of the authored tree.
type Peer = { id?: number | string; is_bot?: boolean };
type Post = Raw & {
  chat?: { id: number };
  from?: Peer;
  date?: number;
  text?: string;
  message_id?: number;
  message_thread_id?: number;
};
type TelegramQueueUpdate = Raw & {
  update_id: number;
  message?: Post;
  callback_query?: Raw & {
    id: string;
    data?: string;
    from?: Peer;
    message?: Post;
  };
};

const digest = (value: unknown) => digestValue(JSON.stringify(value));
type Raw = Record<string, unknown>;
export type ProjectExecution = {
  thread: number;
  project: string;
  description: string;
  binding: string;
  clarification?: string;
};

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
// A clarification is a short-lived capability, not a second durable inbox.
// Keep at most one original per owner in the Bridge, never in the topic index.
// A restart, later owner post or missing Bot API receipt fails closed.
type Question = {
  original: TelegramQueueUpdate;
  event: Event;
  stamp: string;
  choices: Map<string, number>;
  purpose: "request" | "material";
  post: number;
  date?: number;
  clarification?: Clarification;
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
  purpose: Question["purpose"],
  ask: (pick: TopicChoice) => Promise<unknown>,
  clarification?: Clarification,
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
    if (unique(s, row.thread)) {
      const title = Array.from(row.project);
      keyboard.push(
        button(
          `В тему · ${title.length <= 55 ? row.project : title.slice(0, 49).join("") + "… #" + (i + 1)}`,
          i + 1,
        ),
      );
    }
  }
  const raw = await ask({
    chatId: address.chatId,
    text: CLARIFY,
    ...(keyboard.length ? { keyboard } : {}),
  });
  const post = privatePostId(raw, address.botId, address.chatId, null);
  if (
    !post ||
    post <= (clarification?.id ?? id) ||
    !isRecord(raw) ||
    !isRecord(raw.result) ||
    raw.result.text !== CLARIFY ||
    raw.result.edit_date !== undefined ||
    hasForeignOrigin(raw.result) ||
    (raw.result.date !== undefined &&
      (!positive(raw.result.date) ||
        raw.result.date < (clarification?.date ?? event.date) ||
        raw.result.date > Math.floor(Date.now() / 1000) + 15))
  )
    return;
  const current = await edit(
    address,
    (book) =>
      book.latestOwner === (clarification?.id ?? id) &&
      (!clarification || linked(book, event, clarification)) &&
      snapshot(book)?.stamp === s.stamp &&
      confirmed(book, event) &&
      fresh(event) &&
      book.generalRoutes?.[id]?.fingerprint === event.fingerprint &&
      !book.generalRoutes?.[post] &&
      book.messages[post] === undefined &&
      !book.topics.includes(post) &&
      bind(book, post, null),
  );
  if (!current) return;
  const key = ownerKey(address);
  const q = {
    original,
    event,
    stamp: s.stamp,
    purpose,
    choices,
    post,
    clarification,
    date: positive(raw.result.date) ? raw.result.date : undefined,
  };
  questions.set(key, q);
  setTimeout(() => {
    if (questions.get(key) === q) questions.delete(key);
  }, MAX_AGE * 1000).unref();
}

// Only the reserved buttons on the confirmed bot post can select work. Never
// treat a tap's data, sender-provided text or a reply as a new instruction.
export async function resumeGeneral(
  update: TelegramQueueUpdate,
  bot: TelegramBotConfig,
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
    (q.date !== undefined && msg.date !== q.date) ||
    msg.message_id !== q.post ||
    update.update_id <= (q.clarification?.update ?? q.event.update)
  )
    return;
  const selection = digest([update.update_id, cb.id, cb.data]);
  if (q.retry && q.retry !== selection) return;
  q.busy = true;
  try {
    const { event, original } = q;
    if (routingEvent(original, bot, env)?.fingerprint !== event.fingerprint)
      return;
    const candidate = await edit(address, (book) => {
      const saved = book.generalRoutes?.[event.id];
      const s = snapshot(book);
      const thread = s?.rows[slot - 1]?.thread;
      if (
        questions.get(key) !== q ||
        !generalEnabled(env) ||
        !env.TELEGRAM_WEBHOOK_SECRET_TOKEN ||
        !saved ||
        !!saved.material !== (q.purpose === "material") ||
        saved.fingerprint !== event.fingerprint ||
        saved.update !== event.update ||
        book.messages[q.post] !== null ||
        book.latestOwner !== (q.clarification?.id ?? event.id) ||
        (q.clarification
          ? !linked(book, event, q.clarification)
          : !!saved.clarification) ||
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
      if (saved.material) {
        if (
          !saved.claimed ||
          saved.thread ||
          saved.admitted ||
          book.writes?.[event.id]
        )
          return;
        return { materialThread: thread };
      }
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
      return { work: candidateFor(original, thread, q.clarification) };
    });
    if (!candidate) return;
    if (candidate.materialThread !== undefined) {
      const thread = candidate.materialThread;
      const live = () =>
        questions.get(key) === q &&
        fresh(event) &&
        free(event) &&
        !pending(original, thread) &&
        acceptsNewWork(event, thread) &&
        routingEvent(original, bot, env)?.fingerprint === event.fingerprint &&
        canPlace(bot, address, env);
      const current = (b: Book) =>
        live() &&
        b.messages[q.post] === null &&
        b.latestOwner === (q.clarification?.id ?? event.id) &&
        (q.clarification
          ? linked(b, event, q.clarification)
          : !b.generalRoutes?.[event.id]?.clarification) &&
        snapshot(b)?.stamp === q.stamp;
      const receiver = bridgeReceiver(event, bot, live);
      const result = await forwardExistingMaterial(
        { thread, stamp: q.stamp },
        original,
        receiver,
        current,
        env,
        q.clarification,
      );
      const placed = await finishMaterial(
        result,
        receiver,
        thread,
        current,
        q.post,
      );
      if (questions.get(key) === q) questions.delete(key);
      return placed ? "placed" : "unconfirmed";
    }
    const status = await admit(candidate.work);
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

function canPlace(
  bot: TelegramBotConfig,
  address: Address,
  env: NodeJS.ProcessEnv,
) {
  return (
    env.TELEGRAM_GENERAL_ROUTING === "topics" &&
    !!env.TELEGRAM_WEBHOOK_SECRET_TOKEN &&
    botIdFromToken(bot.token) === address.botId &&
    resolveTelegramBot(null, env)?.token === bot.token
  );
}
function bridgeReceiver(
  event: Event,
  bot: TelegramBotConfig,
  live: () => boolean,
) {
  return {
    address: event.address,
    bot,
    revision: event.id,
    replay: false,
    live,
    fetchImpl: (url: RequestInfo | URL, init?: RequestInit) => {
      if (!live() || !init?.signal) throw new Error("inactive route");
      return fetch(url, { ...init, signal: init.signal });
    },
  };
}
function forwardedId(transfer: unknown, thread: number) {
  if (
    isRecord(transfer) &&
    transfer.ok === true &&
    transfer.status === "sent" &&
    isRecord(transfer.topic) &&
    transfer.topic.id === thread &&
    Array.isArray(transfer.sent) &&
    transfer.sent.length === 1 &&
    positive(transfer.sent[0])
  )
    return transfer.sent[0];
}
async function finishMaterial(
  transfer: unknown,
  receiver: ReturnType<typeof bridgeReceiver>,
  thread: number,
  current: (book: Book, thread: number) => boolean,
  after = receiver.revision,
) {
  const forwarded = forwardedId(transfer, thread);
  if (!forwarded || forwarded <= after) {
    traceGeneralRoute("forward-unconfirmed");
    return false;
  }
  const ok = await askAboutMaterial(receiver, thread, forwarded, current);
  traceGeneralRoute(ok ? "material-placed" : "material-question-unconfirmed");
  return ok;
}

function candidateFor(
  original: TelegramQueueUpdate,
  thread: number,
  context?: Clarification,
) {
  return {
    ...original,
    iva_execution_thread: thread,
    ...(context ? { iva_general_context: context } : {}),
  };
}

// Claim before classification, creation and admission. Only a *known* failed
// inbox write can be retried, with the original named destination.
export type GeneralDecision =
  | { consumed: true }
  | {
      consumed: false;
      candidate: TelegramQueueUpdate;
      thread: number;
      writeFailed: () => Promise<void>;
    }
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
  const notify = async (pick: TopicChoice) => {
    if (await generalNotice(address, update)) return ask(pick);
  };
  const askWhere = async (reason: Parameters<typeof traceGeneralRoute>[0]) => {
    traceGeneralRoute(reason);
    await notify({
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
    !env.TELEGRAM_WEBHOOK_SECRET_TOKEN
  )
    return askWhere("input-auth");
  // No reclassification, pending-input continuation or second notice for a
  // previously handled physical/semantic clarification of this same input.
  if (!(await generalNotice(address, update, false))) {
    traceGeneralRoute("replay");
    return consumed;
  }
  if (pending()) return askWhere("input-busy");
  const answer = pendingAnswer(update, bot, env);
  if (answer) {
    const id = update.message?.message_id;
    if (id && (await edit(address, (b) => !!b.generalRoutes?.[id], true)))
      return consumed;
    traceGeneralRoute("question");
    return { consumed: false, answer: answer.stamp };
  }
  const incoming = intakeOf(update, bot, env);
  if (!incoming)
    return askWhere(
      update.message?.[TELEGRAM_BUTTON_TAP_FIELD]
        ? "input-button"
        : update.message?.reply_to_message
          ? "input-reply"
          : "input-invalid",
    );
  const { event: next, reply } = incoming;
  if (!fresh(next)) return askWhere("input-stale");
  if (!free(next)) return askWhere("input-busy");
  const key = ownerKey(address);
  const q = questions.get(key);
  const answerOf = (q: Question): Clarification => ({
    id: next.id,
    update: next.update,
    date: next.date,
    text: next.text,
    post: q.post,
    directReply: !!reply,
  });
  const liveInput = (thread?: number) => {
    const check = intakeOf(update, bot, env);
    return (
      !!generalInbox(update.message, bot, env) &&
      !!env.TELEGRAM_WEBHOOK_SECRET_TOKEN &&
      botIdFromToken(bot.token) === address.botId &&
      check?.event.fingerprint === next.fingerprint &&
      check.reply?.post === reply?.post &&
      check.reply?.date === reply?.date &&
      fresh(next) &&
      free(next) &&
      !pending(thread)
    );
  };
  const admit = (
    source: TelegramQueueUpdate,
    event: Event,
    thread: number,
    context?: Clarification,
  ): GeneralDecision => ({
    consumed: false,
    thread,
    candidate: candidateFor(source, thread, context),
    writeFailed: async () => {
      await edit(
        address,
        (book) => {
          const saved = book.generalRoutes?.[event.id];
          if (
            saved?.fingerprint === event.fingerprint &&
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
      const saved = routes[next.id];
      const s = snapshot(book);
      // The physical resolver has already advanced latestOwner. Require the
      // immediate predecessor, not merely the last topic/question in memory.
      const open =
        q &&
        !next.forwarded &&
        questions.get(key) === q &&
        !q.busy &&
        !q.retry &&
        !q.clarification &&
        book.latestOwner === next.id &&
        book.previousOwner === q.event.id &&
        next.id > q.post &&
        next.update > q.event.update &&
        next.date >= (q.date ?? q.event.date) &&
        (!reply ||
          (reply.post === q.post && (!q.date || reply.date === q.date))) &&
        book.messages[q.post] === null &&
        fresh(q.event) &&
        confirmed(book, q.event) &&
        routingEvent(q.original, bot, env)?.fingerprint ===
          q.event.fingerprint &&
        routes[q.event.id]?.fingerprint === q.event.fingerprint &&
        routes[q.event.id].update === q.event.update
          ? q
          : undefined;
      if (saved) {
        if (
          saved.fingerprint !== next.fingerprint ||
          saved.update !== next.update ||
          book.latestOwner !== next.id ||
          !confirmed(book, next)
        )
          return { decision: consumed };
        // Retry an exact known FIFO failure only, never re-classify or repeat
        // creation/forwarding. A replay of the root cannot strip its answer.
        const retry =
          open && linked(book, open.event, answerOf(open)) ? open : undefined;
        const target = retry ? routes[retry.event.id] : saved;
        if (
          !target ||
          target.material ||
          target.admitted ||
          target.claimed ||
          !target.thread ||
          !!target.clarification !== !!retry ||
          !liveInput(target.thread) ||
          !s ||
          s.stamp !== target.stamp ||
          !acceptsNewWork(next, target.thread)
        )
          return { decision: consumed };
        target.admitted = true;
        return {
          decision: admit(
            retry?.original ?? update,
            retry?.event ?? next,
            target.thread,
            retry && answerOf(retry),
          ),
        };
      }
      if (
        Object.values(routes).some((r) => r.update === next.update) ||
        book.latestOwner !== next.id
      )
        return { decision: consumed };
      if (!confirmed(book, next) || !liveInput()) return;
      routes[next.id] = {
        fingerprint: next.fingerprint,
        update: next.update,
        claimed: true,
      };
      const parent = open && routes[open.event.id];
      return {
        snapshot: s,
        open:
          open?.stamp === s?.stamp &&
          parent?.claimed &&
          !parent.admitted &&
          !parent.thread &&
          !parent.clarification
            ? open
            : undefined,
      };
    },
    true,
  );
  if (initial?.decision) {
    traceGeneralRoute("replay");
    return initial.decision;
  }
  const s = initial?.snapshot;
  if (!s) return askWhere("catalogue-unavailable");
  const open = initial.open;
  if (reply && !open) return askWhere("link-stale");
  const allowCreate = () =>
    env.TELEGRAM_GENERAL_ROUTING === "topics" &&
    s.canCreate &&
    resolveTelegramBot(null, env)?.token === bot.token;
  if (!allowCreate())
    traceGeneralRoute(
      s.incomplete
        ? "create-incomplete"
        : !s.canCreate
          ? "create-unsafe"
          : "create-disabled",
    );
  const choice = await propose(
    next,
    s,
    classify,
    allowCreate(),
    open && {
      purpose: open.purpose,
      original: open.event.text,
      question: CLARIFY,
      directReply: !!reply,
    },
  );
  // A verified Reply is a structural link. A plain follow-up needs a
  // positive semantic link; no last-used destination or word heuristics.
  const source = open && (reply || choice.linked) ? open : undefined;
  const event = source?.event ?? next;
  const purpose = source?.purpose ?? choice.purpose;
  const material = purpose === "material";
  const { id, fingerprint } = event;
  const original = source?.original ?? structuredClone(update);
  const clarification = source && answerOf(source);
  const live = (thread?: number) =>
    liveInput(thread) &&
    fresh(event) &&
    routingEvent(original, bot, env)?.fingerprint === fingerprint;
  const current = (book: Book) => {
    const saved = book.generalRoutes?.[id];
    return (
      saved?.update === event.update &&
      saved.claimed === true &&
      !!saved.material === material &&
      !saved.admitted &&
      saved.thread === undefined &&
      confirmed(book, event) &&
      book.latestOwner === next.id &&
      saved.fingerprint === fingerprint &&
      (clarification
        ? linked(book, event, clarification)
        : !saved.clarification)
    );
  };
  if (material && !source) {
    const marked = await edit(
      address,
      (b) => {
        const saved = b.generalRoutes?.[id];
        if (
          !saved?.claimed ||
          saved.admitted ||
          saved.thread ||
          saved.fingerprint !== fingerprint ||
          saved.update !== event.update ||
          !live() ||
          !confirmed(b, event) ||
          b.latestOwner !== id ||
          snapshot(b)?.stamp !== s.stamp
        )
          return false;
        saved.material = true;
        return true;
      },
      true,
    );
    if (!marked) return askWhere("stale");
  }
  if (material && !canPlace(bot, address, env))
    return askWhere("create-denied");
  if (
    source &&
    clarification &&
    !(await edit(
      address,
      (book) => {
        const parent = book.generalRoutes?.[id];
        const child = book.generalRoutes?.[next.id];
        if (
          !parent ||
          parent.clarification ||
          child?.fingerprint !== next.fingerprint ||
          book.previousOwner !== id ||
          questions.get(key) !== source ||
          source.busy ||
          source.retry ||
          !live() ||
          snapshot(book)?.stamp !== s.stamp
        )
          return false;
        parent.clarification = clarificationKey(clarification);
        if (current(book)) return true;
        delete parent.clarification;
        return false;
      },
      true,
    ))
  )
    return askWhere("link-stale");
  // Placement itself is the sole response to this input. Fence a concurrent
  // address failure, a later replay while busy and a stripped webhook too.
  // The original of a linked answer already owns its clarification slot.
  if (
    material &&
    (source || !("reason" in choice)) &&
    !(await generalNotice(address, update))
  ) {
    traceGeneralRoute("replay");
    return consumed;
  }
  if ("reason" in choice) {
    traceGeneralRoute(choice.reason);
    if (
      !live() ||
      !(await edit(
        address,
        (b) => current(b) && snapshot(b)?.stamp === s.stamp,
        true,
      ))
    )
      return askWhere("stale");
    if (source && clarification && material) {
      // Do not post another question for the same material. Only a verified
      // reply changes the context of the original, still-live keyboard.
      source.clarification = clarification;
      return consumed;
    }
    // A broken classification cannot arm a work button, even for direct text.
    if (!choice.purpose || !purpose) {
      await notify({ chatId: address.chatId, text: CLARIFY }).catch(() =>
        console.warn("[telegram] general clarification uncertain"),
      );
      return consumed;
    }
    await askDestination(
      original,
      event,
      s,
      purpose,
      notify,
      clarification,
    ).catch(() => console.warn("[telegram] general clarification uncertain"));
    return consumed;
  }
  if (!purpose || (event.forwarded && !material)) return askWhere("validation");
  const nextOwnerId = next.id;
  // Fence the same catalogue before forwarding and again before admission.
  const createdCurrent = (book: Book, target: number) => {
    const row = book.labels?.[target];
    const next = snapshot(book);
    return (
      !!choice.name &&
      named(target) &&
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
  const permitted = () =>
    live(thread) &&
    canPlace(bot, address, env) &&
    (!choice.name || allowCreate()) &&
    (!thread || acceptsNewWork(event, thread));
  const receiver = bridgeReceiver(event, bot, permitted);
  if (choice.name) {
    if (!allowCreate()) return askWhere("create-denied");
    const name = choice.name;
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
      clarification,
    );
    if (material) {
      await finishMaterial(transfer, receiver, thread, createdCurrent);
      return consumed;
    }
    forwarded = forwardedId(transfer, thread);
    if (!forwarded || forwarded <= nextOwnerId) {
      traceGeneralRoute("forward-unconfirmed");
      await notify({
        chatId: address.chatId,
        text: "Пересылка не подтверждена. Оригинал остался в General, работу не начинала.",
      }).catch(() => console.warn("[telegram] general status uncertain"));
      return consumed;
    }
  }
  if (!thread) return askWhere("validation");
  const target = thread;
  if (material) {
    const valid = (b: Book) =>
      current(b) && permitted() && snapshot(b)?.stamp === s.stamp;
    const transfer = await forwardExistingMaterial(
      { thread: target, stamp: s.stamp },
      original,
      receiver,
      valid,
      env,
      clarification,
    );
    await finishMaterial(transfer, receiver, target, valid);
    return consumed;
  }
  const decided = await edit(
    address,
    (book) => {
      if (!current(book) || !live(target) || !acceptsNewWork(event, target))
        return;
      const saved = book.generalRoutes![id];
      const next = snapshot(book);
      if (!next || !unique(next, target)) return;
      if (choice.name) {
        if (
          !createdCurrent(book, target) ||
          !forwarded ||
          !transferRecorded(book, id, target, forwarded)
        )
          return;
      } else if (next.stamp !== s.stamp) return;
      saved.thread = target;
      saved.stamp = next.stamp;
      saved.admitted = true;
      delete saved.claimed;
      return admit(original, event, target, clarification);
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
      notice: () => generalNotice(address, update),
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
  const {
    iva_execution_thread: thread,
    iva_general_context: context,
    ...update
  } = raw;
  const parsed = z
    .strictObject({
      id: z.number().int().positive(),
      date: z.number().int().positive(),
      update: z.number().int().nonnegative(),
      text: z.string().min(1).max(4096),
      post: z.number().int().positive(),
      directReply: z.boolean(),
    })
    .optional()
    .safeParse(context);
  if (!parsed.success) return;
  const clarification = parsed.data;
  const message = { ...raw.message };
  delete message[TELEGRAM_QUEUE_RECEIPT_FIELD];
  const event = eventOf({ ...update, message }, bot, env);
  if (!event) return;
  return edit(event.address, (book) => {
    const saved = book.generalRoutes?.[event.id];
    if (
      saved?.fingerprint !== event.fingerprint ||
      (clarification
        ? !linked(book, event, clarification)
        : !!saved.clarification) ||
      saved.material ||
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
    const selected = unique(current, thread);
    return selected && clarification
      ? { ...selected, clarification: clarification.text }
      : selected;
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
        saved.material ||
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
