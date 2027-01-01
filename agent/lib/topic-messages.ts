import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isRecord } from "../../packages/guards/index.ts";
import { resolveVaultToolRoot } from "./vault-file-search.ts";
import { MAX_BYTES, readAllowed, secretInFile } from "./outbound-file.ts";
import { noticeSender } from "./outbox.ts";
import {
  bind,
  describe,
  edit,
  positive,
  type Book,
} from "./private-topic-book.ts";
import { active, recentPosts, safeLine } from "./topic-records.ts";
import { privatePostId } from "./private-topics.ts";
import {
  api,
  conflict,
  rejected,
  uncertain,
  type Receiver,
} from "./topic-api.ts";
import { matchesOriginal } from "./general-forward.ts";
import type { TopicInput } from "./topic-request.ts";

type Mutation = Receiver & { live: () => boolean; replay: boolean };
export function select(book: Book, r: Receiver, input: TopicInput) {
  const id = input.id!;
  if (!active(book, id)) return;
  const proof = r.originalForward;
  if (proof && !matchesOriginal(book, proof, input)) return;
  const row = book.labels?.[id];
  if (
    Math.max(
      row?.event ?? 0,
      row?.projectEvent ?? 0,
      row?.archiveEvent ?? 0,
      row?.closeEvent ?? 0,
    ) > r.revision
  )
    return;
  const target = describe(book, r.bot, id);
  if (input.action === "file") return { target, ids: [] };
  const ids = input.messages ? [...input.messages] : [r.reply!];
  const source = book.messages[ids[0]];
  if (
    source === undefined ||
    (source === null ? !proof : !active(book, source)) ||
    (r.reply && !input.messages && source !== (r.thread ?? null))
  )
    return;
  const transfer = input.action === "forward" || input.action === "copy";
  if (transfer ? source === id : source !== id) return;
  const post = book.posts?.[ids[0]];
  if (!post) return;
  if (input.album) {
    if (!post.album) return;
    const group = Object.entries(book.posts ?? {}).filter(
      ([, p]) => p.album === post.album,
    );
    if (group.length < 2 || group.length > 10) return;
    ids.splice(0, 1, ...group.map(([n]) => Number(n)));
  }
  if (
    ids.some(
      (n) =>
        (n >= r.revision &&
          n !== proof?.message &&
          !r.confirmedPosts?.includes(n)) ||
        book.messages[n] !== source ||
        !book.posts?.[n] ||
        n === book.deletion?.post,
    )
  )
    return;
  if (
    input.action === "edit" &&
    (post.author !== "bot" ||
      ["video_note", "sticker", "transfer"].includes(post.kind) ||
      (post.kind !== "text" && input.text!.length > 1024))
  )
    return;
  return { target, ids: ids.sort((a, b) => a - b), kind: post.kind };
}
export function messages(book: Book, id: number, page = 1) {
  if (!active(book, id)) return conflict;
  const rows = recentPosts(book, id);
  return {
    ok: true,
    untrusted: true,
    total: rows.length,
    next: rows.length > page * 25 ? page + 1 : null,
    posts: rows.slice((page - 1) * 25, page * 25),
  };
}
async function documentForm(r: Receiver, id: number, path: string) {
  const full = resolve(resolveVaultToolRoot(), path);
  // No symlink hops, including within Vault. No arbitrary /tmp or Vault reads.
  if ((await realpath(full)) !== full || /(?:^|\/)\./u.test(path)) return;
  const file = await readAllowed(path, MAX_BYTES, full);
  if (
    "ok" in file ||
    !file.data.length ||
    !safeLine(file.name) ||
    (await secretInFile(file.data))
  )
    return;
  const form = new FormData();
  form.set("chat_id", r.address.chatId);
  form.set("message_thread_id", String(id));
  form.set("document", new File([file.data], file.name));
  return form;
}
export async function operate(r: Mutation, input: TopicInput) {
  // claim() already persisted the exact source digest before entering here.
  // A replay, even after losing the response or crashing, cannot reach HTTP.
  if (r.replay) return uncertain;
  const { address } = r;
  const id = input.id!;
  const before = await edit(address, (b) => select(b, r, input));
  if (!before) return conflict;
  const { target, ids, kind } = before;
  if (r.selection && JSON.stringify(ids) !== JSON.stringify(r.selection))
    return conflict;
  let form: FormData | undefined;
  if (input.action === "file") {
    form = await documentForm(r, id, input.path!).catch(() => undefined);
    if (!form)
      return {
        ok: false,
        error: "Выбери безопасный файл из вложений или временного каталога.",
      };
  }
  if (input.action === "edit") {
    let clean = false;
    await noticeSender((text) => {
      clean = text === input.text;
      return Promise.resolve();
    })(input.text!);
    if (!clean) return conflict;
  }
  if (
    !(await edit(
      address,
      (b) => JSON.stringify(select(b, r, input)) === JSON.stringify(before),
    )) ||
    !r.live()
  )
    return conflict;
  const chat_id = address.chatId;
  if (form) {
    const response = await r.fetchImpl(
      `https://api.telegram.org/bot${r.bot.token}/sendDocument`,
      {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(60000),
        redirect: "error",
      },
    );
    const body: unknown = await response.json();
    if (
      !response.ok &&
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408 &&
      isRecord(body) &&
      body.ok === false &&
      body.error_code === response.status
    )
      return rejected;
    const n = privatePostId(body, address.botId, chat_id, id);
    if (
      !response.ok ||
      !n ||
      n <= r.revision ||
      !isRecord(body) ||
      !isRecord(body.result) ||
      !isRecord(body.result.document)
    )
      return uncertain;
    return edit(address, (b) => {
      if (b.messages[n] !== undefined || !bind(b, n, id)) return uncertain;
      (b.posts ??= {})[n] = {
        kind: "document",
        author: "bot",
        at: Math.floor(Date.now() / 1000),
      };
      return { ok: true, status: "sent", topic: target, message: n };
    });
  }
  if (input.action === "copy" || input.action === "forward") {
    const res = await api(
      r,
      input.action === "copy" ? "copyMessages" : "forwardMessages",
      {
        chat_id,
        from_chat_id: chat_id,
        message_thread_id: id,
        message_ids: ids,
      },
    );
    if (!res.ok) return res;
    if (!Array.isArray(res.result) || res.result.length > ids.length)
      return uncertain;
    const sent = res.result.map((m) =>
      isRecord(m) && Object.keys(m).length === 1 && positive(m.message_id)
        ? m.message_id
        : 0,
    );
    if (sent.some((n, i) => n <= (sent[i - 1] ?? r.revision))) return uncertain;
    return edit(address, (b) => {
      if (
        !active(b, id) ||
        (r.originalForward &&
          (!matchesOriginal(b, r.originalForward, input) ||
            // The original owns the write slot. A linked clarification can
            // raise the message floor before we bind the single output.
            sent.some(
              (n) => n <= (b.latestOwner ?? r.revision) || b.topics.includes(n),
            ))) ||
        sent.some((n) => b.messages[n] !== undefined)
      )
        return uncertain;
      for (const n of sent) {
        bind(b, n, id);
        (b.posts ??= {})[n] = {
          kind: "transfer",
          author: "transfer",
          at: Math.floor(Date.now() / 1000),
        };
      }
      // Telegram silently skips unavailable items. No invented source→output map.
      const skipped = ids.length - sent.length;
      return {
        ok: !skipped,
        status: skipped ? "partial" : "sent",
        topic: target,
        sent,
        skipped,
        requested: ids.length,
      };
    });
  }
  const message_id = ids[0];
  if (input.action === "edit") {
    const text = kind === "text";
    const res = await api(r, text ? "editMessageText" : "editMessageCaption", {
      chat_id,
      message_id,
      ...(text
        ? { text: input.text!, link_preview_options: { is_disabled: true } }
        : { caption: input.text! }),
    });
    if (!res.ok) return res;
    if (
      privatePostId(res, address.botId, chat_id, id) !== message_id ||
      !isRecord(res.result) ||
      res.result[text ? "text" : "caption"] !== input.text
    )
      return uncertain;
  } else if (input.action === "pin" || input.action === "unpin") {
    const res = await api(
      r,
      input.action === "pin" ? "pinChatMessage" : "unpinChatMessage",
      { chat_id, message_id },
    );
    if (!res.ok) return res;
    if (res.result !== true) return uncertain;
  } else return conflict;
  return {
    ok: true,
    status: "confirmed",
    action: input.action,
    topic: target,
    message: message_id,
  };
}
