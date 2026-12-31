// A direct request can name a single destination *before* there is any tool
// output. This is not a new principal, an authority grant or a trusted read.
import { active, safeLine } from "./topic-records.ts";
import { matches, named, safeLabel, type Book } from "./private-topic-book.ts";
import type { Receiver } from "./topic-api.ts";
import { digestValue } from "./topic-request.ts";
import type { TurnContextLike } from "./owner-action-auth.ts";

// Deliberately small, whole-message grammar. Never search a body for a
// command substring. Unrecognized language is draft-only after material reads.
export function summaryRequest(text: string) {
  if (text.length > 300 || !safeLine(text) || /[\r\n]/u.test(text)) return;
  const request = text.trim().replace(/[.!]$/u, "");
  const ru =
    /^(?:пожалуйста,? +)?(?:напиши|пришли|отправь|выложи|опубликуй|перенеси|скинь) +(.+)$/iu.exec(
      request,
    )?.[1];
  const en = /^(?:please +)?(?:send|post) +(.+)$/iu.exec(request)?.[1];
  const body = ru ?? en;
  if (!body) return;
  const summary = ru
    ? /^(?:кратк(?:ую|ое|ий) +)?(?:сводку|выжимку|итоги|контекст|резюме|обзор|отч[её]т|план|саммари)(?: +(?:исследований|исследования|по проекту|из (?:библиотеки|library core)|по исследованиям|по материалам(?: из библиотеки)?))?$/iu
    : /^(?:(?:a|the) +)?(?:brief +)?(?:summary|report|recap)(?: +from (?:the library|library core))?$/iu;
  // "There" requires an independent, recent direct-create receipt in the
  // same source topic. Never infer it from the last active thread or a link.
  // Context summaries may enumerate the requested sections. Never accept
  // free text, a second destination, conditions, negation or quoted examples.
  if (
    ru &&
    /^туда +вс[её],? что нужно для контекста(?:,? (?:вс[её] )?(?:исследования|решения|наработки|материалы|планы?|итоги)){0,6}(?: и т\.? ?д\.?)?$/iu.test(
      body,
    )
  )
    return "there";
  // Split once on the exact address, allowing it before or after the subject.
  const pattern = ru
    ? /(?:^| )(туда|в (?:тему|ветку) +(?:(?:ID +|№ *|#)?[1-9]\d*|«[^»]+»|"[^"]+"))(?= |$)/giu
    : /(?:^| )(there|to topic +(?:#?[1-9]\d*|"[^"]+"))(?= |$)/giu;
  const found = [...body.matchAll(pattern)];
  if (found.length !== 1) return;
  const where = found[0][1];
  const what = body.startsWith(where + " ")
    ? body.slice(where.length + 1)
    : body.endsWith(" " + where)
      ? body.slice(0, -where.length - 1)
      : "";
  if (!summary.test(what)) return;
  if (ru ? /^туда$/iu.test(where) : /^there$/iu.test(where)) return "there";
  const part = (ru ? /^в (?:тему|ветку) +(.+)$/iu : /^to topic +(.+)$/iu).exec(
    where,
  )?.[1];
  if (!part) return;
  const id = /^(?:ID +|№ *|#)?([1-9]\d*)$/iu.exec(part)?.[1];
  if (id && named(Number(id))) return `id:${id}`;
  const match = /^(?:«([^»]+)»|"([^"]+)")$/u.exec(part);
  const label = safeLabel(match?.[1] ?? match?.[2]);
  if (label) return `label:${label}`;
}

// The runtime shares one auth object between the turn.started hook and its
// broker grant. No serialized auth, model argument, replay or continuation
// can recreate an armed entry. Only the inert locator is a session attribute.
type Scope = {
  session: string;
  turn: string;
  principal: string;
  token: string;
  target: number;
  stamp: string;
  spent: boolean;
};
const armed = new WeakMap<object, Scope>();
const materials = new WeakSet<object>();
export function noteTopicRead(auth?: object | null) {
  if (auth) materials.add(auth);
}
export function afterTopicRead(ctx: TurnContextLike) {
  return !!ctx?.session?.auth && materials.has(ctx.session.auth);
}

function destination(b: Book, r: Receiver, request: string) {
  const source = r.thread;
  const post = b.posts?.[r.revision];
  if (
    !source ||
    !active(b, source) ||
    b.messages[r.revision] !== source ||
    post?.author !== "owner" ||
    post.kind !== "text" ||
    b.latestOwner !== r.revision
  )
    return;
  let id: number;
  if (request === "there") {
    const previous = Math.max(
      ...Object.entries(b.messages)
        .filter(
          ([msg, topic]) =>
            topic === source &&
            Number(msg) < r.revision &&
            b.posts?.[msg]?.author !== "bot" &&
            b.posts?.[msg]?.author !== "transfer",
        )
        .map(([msg]) => Number(msg)),
    );
    const old = b.posts?.[previous];
    const steps = b.writes?.[previous];
    if (
      old?.author !== "owner" ||
      old.kind !== "text" ||
      !old.at ||
      !post.at ||
      post.at < old.at ||
      post.at - old.at > 600 ||
      !Array.isArray(steps) ||
      steps.length !== 1 ||
      steps[0].slot !== "create:" ||
      !steps[0].done
    )
      return;
    const created = b.topics.filter(
      (n) => b.labels?.[n]?.createdBy === previous,
    );
    if (created.length !== 1) return;
    id = created[0];
    const row = b.labels?.[id];
    if (
      row?.event !== previous ||
      row.projectEvent !== previous ||
      row.archiveEvent ||
      row.closeEvent
    )
      return;
  } else if (request.startsWith("label:")) {
    const name = request.slice(6);
    const ids = b.topics.filter((n) => matches(b.labels?.[n], name));
    if (
      !name ||
      ids.length !== 1 ||
      b.legacy?.some((e) => matches(e.row, name)) ||
      b.pending?.some((e) => matches(e, name))
    )
      return;
    id = ids[0];
  } else if (/^id:[1-9]\d*$/u.test(request)) id = Number(request.slice(3));
  else return;
  const row = b.labels?.[id];
  if (
    !named(id) ||
    id === source ||
    !active(b, id) ||
    !row ||
    !safeLabel(row.name) ||
    !row.event ||
    row.profile?.status === "paused" ||
    row.profile?.status === "done" ||
    b.legacy?.some((e) => e.id === id) ||
    b.deletion?.id === id ||
    Math.max(
      row.event,
      row.profileEvent ?? 0,
      row.projectEvent ?? 0,
      row.archiveEvent ?? 0,
      row.closeEvent ?? 0,
    ) > r.revision
  )
    return;
  const src = b.labels?.[source];
  const stamp = digestValue(
    JSON.stringify([
      r.address,
      r.revision,
      source,
      src?.event,
      src?.projectEvent,
      src?.archiveEvent,
      src?.closeEvent,
      request,
      id,
      row.name,
      row.project,
      row.event,
      row.projectEvent,
      row.profileEvent,
      row.archiveEvent,
      row.closeEvent,
    ]),
  );
  return { id, stamp };
}

export function bindSummary(ctx: TurnContextLike, r: Receiver, b: Book) {
  const auth = ctx.session?.auth;
  const session = ctx.session?.id,
    turn = ctx.session?.turn?.id;
  const request = auth?.current?.attributes?.iva_summary_request;
  if (
    !session ||
    !turn ||
    !auth ||
    typeof request !== "string" ||
    request !== auth.initiator?.attributes?.iva_summary_request ||
    armed.has(auth) ||
    materials.has(auth) ||
    b.writes?.[r.revision]
  )
    return;
  const target = destination(b, r, request);
  if (!target || b.labels?.[target.id]?.sendAttempt?.status === "uncertain")
    return;
  armed.set(auth, {
    session,
    turn,
    principal: digestValue(JSON.stringify(auth)),
    token: digestValue(r.bot.token),
    target: target.id,
    stamp: target.stamp,
    spent: false,
  });
  return target.id;
}

export function takeSummary(ctx: TurnContextLike, id: number) {
  const auth = ctx.session?.auth;
  const permit = auth && armed.get(auth);
  if (!auth || !permit || permit.spent || permit.target !== id) return;
  permit.spent = true;
  const request = auth.current?.attributes?.iva_summary_request;
  if (typeof request !== "string") return;
  return {
    live(token: string) {
      return (
        ctx.session?.auth === auth &&
        ctx.session.id === permit.session &&
        ctx.session.turn?.id === permit.turn &&
        digestValue(JSON.stringify(auth)) === permit.principal &&
        digestValue(token) === permit.token
      );
    },
    current(b: Book, r: Receiver) {
      return destination(b, r, request)?.stamp === permit.stamp;
    },
  };
}
