import { rememberPrivatePost, routePrivateTopic } from "#lib/private-topics.ts";
import { processTelegramUpdate } from "./main.ts";
import { admitTelegramUpdate } from "./inbox.ts";
import { applyTelegramButtonTap } from "./control.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "#lib/data-dir.ts";

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseTelegramUpdate,
  telegramContinuationToken,
} from "eve/channels/telegram";
import { preparePeerBotWebhookRequest } from "#lib/telegram-acceptance.ts";
import type { TelegramQueueUpdate } from "../lib/telegram-queue.ts";
import { chatKey } from "./offset.ts";
import { inboxKeyFor } from "./inbox.ts";

const env = { TELEGRAM_ALLOWED_USER_IDS: "41,42" };
const bot = {
  botId: "70",
  token: "test",
  isPrimary: true,
  username: "sample_bot",
};
const chat = { type: "private", id: 41 };
const owner = { id: 41, is_bot: false, first_name: "User" };
const author = { id: 70, is_bot: true, first_name: "Bot" };
const original = {
  chat,
  from: author,
  message_id: 7,
  message_thread_id: 83,
  is_topic_message: true,
  date: 1,
  text: "first",
};
const incoming = (
  fields: Record<string, unknown> = {},
): TelegramQueueUpdate => ({
  update_id: 27,
  message: {
    chat,
    from: owner,
    message_id: 9,
    date: 2,
    text: "next",
    ...fields,
  },
});
const request = (body: unknown) =>
  new Request("https://example.invalid/", {
    method: "POST",
    body: JSON.stringify(body),
  });

void test("authenticated Reply without outer topic keeps original through webhook, inbox and continuation", async () => {
  const prepared = await preparePeerBotWebhookRequest(
    request(incoming({ reply_to_message: original })),
    { env, resolvedBot: bot, authenticated: true },
  );
  const update = (await prepared.request.json()) as TelegramQueueUpdate;
  assert.equal(inboxKeyFor(update), "41:83:41");
  assert.equal(chatKey(update), "41:83");
  const parsed = parseTelegramUpdate(update);
  assert.ok(parsed?.kind === "message");
  assert.equal(
    telegramContinuationToken({
      chatId: parsed.message.chat.id,
      messageThreadId: parsed.message.messageThreadId,
    }),
    "41:83:",
  );
});

void test("primary owner: explicit topic wins, General is not a fabricated topic, no guessing from activity", async () => {
  let id = 10;
  for (const [fields, want] of [
    [
      {
        message_thread_id: 101,
        is_topic_message: true,
        reply_to_message: original,
      },
      "41:101",
    ],
    [{ message_thread_id: 1, reply_to_message: original }, "41:83"],
    [
      { message_thread_id: original.message_id, reply_to_message: original },
      "41:83",
    ],
    [{}, "41:"],
    [{ message_thread_id: 1 }, "41:"],
    [{ is_topic_message: false }, "41:"],
  ] as const) {
    const u = incoming({ message_id: id++, ...fields });
    assert.equal(await routePrivateTopic(u, bot, env), undefined);
    assert.equal(chatKey(u), want);
  }
  for (const fields of [
    { message_thread_id: -2 },
    { is_topic_message: true },
    { reply_to_message: null },
    { quote: { text: "quote" } },
    { reply_to_story: {} },
    { reply_markup: {} },
    { external_reply: {} },
    { forward_origin: {} },
    { via_bot: author },
    { reply_to_message: { ...original, from: { ...author, id: 80 } } },
    { reply_to_message: { ...original, chat: { ...chat, id: 42 } } },
    { reply_to_message: { ...original, forward_origin: {} } },
    {
      reply_to_message: {
        ...original,
        message_id: 990,
        message_thread_id: undefined,
      },
    },
    { external_reply: {}, reply_to_message: original },
  ]) {
    const u = incoming({ message_id: id++, ...fields });
    const q = await routePrivateTopic(u, bot, env);
    assert.match(q?.text ?? "", /В какой теме/u);
    assert.doesNotMatch(q!.text, /next|first/u);
  }
});

void test("topic-less owner posts bind General even before discovery; conflicting evidence never rewrites a binding", async () => {
  const p = { ...bot, botId: "77" };
  const route = (id: number, fields: Record<string, unknown> = {}) =>
    routePrivateTopic(incoming({ message_id: id, ...fields }), p, env);
  assert.equal(await route(10), undefined);
  assert.equal(await route(11, { message_thread_id: 83 }), undefined);
  assert.equal(
    await route(12, { text: undefined, voice: { file_id: "voice" } }),
    undefined,
  );
  assert.equal(
    await route(13, {
      reply_to_message: { chat, from: owner, message_id: 10 },
    }),
    undefined,
  );
  assert.ok(await route(11));
  assert.ok(
    await route(14, { reply_to_message: { ...original, message_id: 10 } }),
  );
  assert.equal(
    await route(15, { text: undefined, forum_topic_closed: {} }),
    undefined,
  );
  assert.equal(
    await route(16, { text: undefined, pinned_message: original }),
    undefined,
  );
  assert.equal(await route(17, { text: "/stop" }), undefined);
  assert.ok(
    await route(18, {
      reply_to_message: {
        chat,
        from: owner,
        message_id: 10,
        is_topic_message: true,
      },
    }),
  );
  const file = await readFile(
    join(dataDir(), "private-topics", "77-41.json"),
    "utf8",
  );
  assert.deepEqual((JSON.parse(file) as { messages: unknown }).messages, {
    10: null,
    11: 83,
    12: null,
    13: null,
  });
});

void test("confirmed posts, not guesses: same IDs scoped to bot, owner, root and topic; no text in storage", async () => {
  const p = { ...bot, botId: "75" };
  const ids = [100, 101, 102];
  await Promise.all(
    ids.map((id, i) =>
      rememberPrivatePost(
        p,
        "41",
        [null, 92, 93][i],
        { ok: true, result: { message_id: id, chat, text: "do not persist" } },
        env,
      ),
    ),
  );
  await rememberPrivatePost(
    p,
    "41",
    777,
    { ok: false, result: { message_id: 103 } },
    env,
  );
  const contents = await readFile(
    join(dataDir(), "private-topics", "75-41.json"),
    "utf8",
  );
  assert.doesNotMatch(contents, /do not persist|777/u);
  const reply = (id: number) =>
    incoming({
      message_id: id + 100,
      reply_to_message: { chat, from: { ...author, id: 75 }, message_id: id },
    });
  for (const [i, want] of ["41:", "41:92", "41:93"].entries()) {
    const u = reply(ids[i]);
    assert.equal(await routePrivateTopic(u, p, env), undefined);
    assert.equal(chatKey(u), want);
  }
  assert.ok(await routePrivateTopic(reply(103), p, env));
  const conflict = reply(101);
  conflict.message!.reply_to_message!.message_thread_id = 93;
  assert.ok(await routePrivateTopic(conflict, p, env));
  for (const u of [
    incoming({
      chat: { id: 42, type: "private" },
      from: { ...owner, id: 42 },
      reply_to_message: original,
    }),
    incoming({
      chat: { id: -41, type: "supergroup" },
      reply_to_message: original,
    }),
    incoming({ from: author, reply_to_message: original }),
    { ...reply(101), update_id: 2 ** 52 },
    { ...reply(101), iva_bot_id: "75" },
  ]) {
    const before = structuredClone(u);
    assert.equal(await routePrivateTopic(u, p, env), undefined);
    assert.deepEqual(u, before);
  }
  const cold = { ...bot, botId: "76" };
  const strict = { ...env, TELEGRAM_PRIVATE_TOPICS: "on" };
  assert.ok(await routePrivateTopic(reply(101), cold, strict));
  assert.equal(await routePrivateTopic(incoming(), cold, strict), undefined);
  const cb = {
    update_id: 71,
    callback_query: {
      id: "b",
      from: owner,
      data: "ok",
      message: { message_id: 102, chat, from: { ...author, id: 75 } },
    },
  };
  const tap: TelegramQueueUpdate = structuredClone(cb);
  assert.equal(await routePrivateTopic(tap, p, env), undefined);
  assert.equal(inboxKeyFor(tap), "callback:41:93");
  assert.ok(
    applyTelegramButtonTap(
      tap,
      tap.callback_query! as Parameters<typeof applyTelegramButtonTap>[1],
    ),
  );
  assert.equal(inboxKeyFor(tap), "41:93:41");
  cb.callback_query.message.message_id = 401;
  assert.equal((await routePrivateTopic(cb, p, env))?.callbackId, "b");
});

void test("poller resolves before control and enqueue; choice never enters either conversation", async (t) => {
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("network forbidden");
  });
  const old = process.env.TELEGRAM_ALLOWED_USER_IDS;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "41";
  t.after(() => {
    if (old === undefined) delete process.env.TELEGRAM_ALLOWED_USER_IDS;
    else process.env.TELEGRAM_ALLOWED_USER_IDS = old;
  });
  const seen: string[] = [];
  for (const [idx, u] of [
    incoming({ reply_to_message: original }),
    incoming({ message_thread_id: 84 }),
    incoming(),
    incoming({ is_topic_message: true }),
    incoming({ message_thread_id: 1 }),
  ].entries()) {
    u.update_id += idx;
    u.message!.message_id = 201 + idx;
    const result = await processTelegramUpdate(u, 27 + idx, {
      topicBot: bot,
      saveOffsetImpl: async () => {},
      askTopicImpl: (pick) => {
        assert.match(pick.text, /sample_bot\/83/u);
        seen.push("ask");
        return Promise.resolve();
      },
      handleControlImpl: (up) => {
        seen.push(`control:${chatKey(up)}`);
        return Promise.resolve(false);
      },
      admitImpl: (up) =>
        admitTelegramUpdate(up, {
          bot,
          allowedUserIds: new Set(["41"]),
          enqueueImpl: (key, candidate) => {
            seen.push(key);
            assert.equal(chatKey(candidate), chatKey(up));
            return Promise.resolve();
          },
        }),
    });
    assert.equal(result.offset, u.update_id + 1);
  }
  assert.deepEqual(seen, [
    "control:41:83",
    "41:83:41",
    "control:41:84",
    "41:84:41",
    "control:41:",
    "41::41",
    "ask",
    "control:41:",
    "41::41",
  ]);
});

void test("webhook: no routing from unverified or colleague payloads, and no rebinding a queued envelope", async () => {
  for (const [authenticated, b, queued] of [
    [false, bot, false],
    [true, { ...bot, isPrimary: false }, false],
    [true, bot, true],
  ] as const) {
    const req = request(incoming({ reply_to_message: original }));
    if (queued) req.headers.set("x-iva-queued-address", "1");
    const prepared = await preparePeerBotWebhookRequest(req, {
      env,
      resolvedBot: b,
      authenticated,
    });
    assert.equal(
      chatKey((await prepared.request.json()) as TelegramQueueUpdate),
      "41:",
    );
  }
});

void test("owner catalogue observes create/edit, ignores duplicate and stale changes and never guesses a duplicate name", async () => {
  const p = { ...bot, botId: "74" };
  const observe = (topic: number, id: number, name: string) =>
    routePrivateTopic(
      incoming({
        text: undefined,
        message_id: id,
        message_thread_id: topic,
        [id === topic ? "forum_topic_created" : "forum_topic_edited"]: { name },
      }),
      p,
      env,
    );
  assert.equal(await observe(51, 51, "A"), undefined);
  await observe(51, 72, "Sample Meadow");
  await observe(51, 71, "old");
  await observe(51, 51, "A");
  await observe(53, 53, "Sample Meadow");
  await observe(54, 54, "https://unsafe.invalid");
  const resolve = (q: string) =>
    routePrivateTopic(incoming({ text: `/topics ${q}` }), p, env);
  const listed = await resolve("sample   meadow");
  assert.match(listed!.text, /несколько/u);
  assert.match(listed!.text, /sample_bot\/51/u);
  assert.match(listed!.text, /sample_bot\/53/u);
  assert.doesNotMatch((await resolve(""))!.text, /old|unsafe/u);
  assert.doesNotMatch((await resolve("53"))!.text, /\/51/u);
  assert.doesNotMatch((await resolve("sample"))!.text, /t\.me/u);
  const other = await routePrivateTopic(
    incoming({ text: "/topics" }),
    { ...p, botId: "73" },
    env,
  );
  assert.doesNotMatch(other!.text, /Sample Meadow/u);
  const spoof = await routePrivateTopic(
    incoming({ text: "/topics", forward_origin: {}, message_thread_id: 54 }),
    p,
    env,
  );
  assert.equal(spoof, undefined);
});

void test("All: Reply to a confirmed General post after two different topics keeps all three contexts", async () => {
  const p = { ...bot, botId: "78" };
  for (const [message_id, topic] of [
    [120, null],
    [122, 85],
    [124, 86],
  ] as const) {
    if (topic !== null) {
      const post = incoming({
        message_id: message_id - 1,
        message_thread_id: topic,
      });
      assert.equal(await routePrivateTopic(post, p, env), undefined);
      assert.equal(chatKey(post), `41:${topic}`);
    }
    await rememberPrivatePost(
      p,
      "41",
      topic,
      { ok: true, result: { chat, message_id } },
      env,
    );
  }
  for (const [message_id, topic] of [
    [120, undefined],
    [122, 85],
    [124, 86],
  ] as const) {
    const reply = incoming({
      message_id: message_id + 10,
      reply_to_message: {
        message_id,
        chat,
        from: { ...author, id: 78 },
        date: 1,
        text: "posted",
      },
    });
    const prepared = await preparePeerBotWebhookRequest(request(reply), {
      env,
      resolvedBot: p,
      authenticated: true,
      fetchImpl: () => {
        throw new Error("unexpected API");
      },
    });
    assert.ok(!prepared.topicHandled);
    const update = (await prepared.request.json()) as TelegramQueueUpdate;
    assert.equal(update.message!.message_thread_id, topic);
    assert.equal(chatKey(update), `41:${topic ?? ""}`);
    assert.equal(inboxKeyFor(update), `41:${topic ?? ""}:41`);
    const parsed = parseTelegramUpdate(update);
    assert.ok(parsed?.kind === "message");
    assert.equal(
      telegramContinuationToken({
        chatId: parsed.message.chat.id,
        messageThreadId: parsed.message.messageThreadId,
      }),
      `41:${topic ?? ""}:`,
    );
  }
});

void test("private service message ID is only a receipt; owner service never dispatches, including absent thread", async (t) => {
  const p = { ...bot, botId: "79" };
  const old = process.env.TELEGRAM_ALLOWED_USER_IDS;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "41";
  t.after(() => {
    if (old === undefined) delete process.env.TELEGRAM_ALLOWED_USER_IDS;
    else process.env.TELEGRAM_ALLOWED_USER_IDS = old;
  });
  let calls = 0;
  const unexpected = () => {
    calls++;
    throw new Error("No dispatch");
  };
  t.mock.method(globalThis, "fetch", unexpected);
  for (const [index, fields] of [
    { message_thread_id: 44, forum_topic_created: { name: "First" } },
    { message_thread_id: 44, forum_topic_edited: { name: "Next" } },
    { forum_topic_created: { name: "No address" } },
    { message_thread_id: 1, forum_topic_created: { name: "Wrong" } },
    {
      message_thread_id: 44,
      forum_topic_edited: { name: "Foreign" },
      forward_origin: {},
    },
    {
      message_thread_id: 44,
      forum_topic_edited: { name: "Mixed" },
      text: "/topics",
    },
  ].entries()) {
    const update = incoming({
      text: undefined,
      message_id: 700 + index,
      ...fields,
    });
    update.update_id += index;
    const result = await processTelegramUpdate(update, update.update_id, {
      topicBot: p,
      saveOffsetImpl: () => Promise.resolve(),
      askTopicImpl: unexpected,
      handleControlImpl: unexpected,
      admitImpl: unexpected,
    });
    assert.equal(result.offset, update.update_id + 1);
    const prepared = await preparePeerBotWebhookRequest(request(update), {
      env,
      resolvedBot: p,
      authenticated: true,
      fetchImpl: unexpected,
    });
    assert.equal(prepared.topicHandled, true);
  }
  assert.equal(calls, 0);
  const listing = await routePrivateTopic(
    incoming({ text: "/topics" }),
    p,
    env,
  );
  assert.match(listing!.text, /Next .*sample_bot\/44/u);
  assert.doesNotMatch(
    listing!.text,
    /No address|Foreign|Wrong|Mixed|First|70\d/u,
  );
  for (const [message_id, message_thread_id, expected] of [
    [700, undefined, 44],
    [702, undefined, null],
    [703, 48, 48],
  ] as const) {
    const update = incoming({
      message_id: message_id + 20,
      reply_to_message: {
        chat,
        from: owner,
        message_id,
        message_thread_id,
        forum_topic_created: { name: "A" },
      },
    });
    const choice = await routePrivateTopic(update, p, env);
    if (expected === null) assert.ok(choice);
    else {
      assert.equal(choice, undefined);
      assert.equal(update.message!.message_thread_id, expected);
    }
  }
});

void test("/topics response and receipt stay in the originating thread through the direct webhook", async () => {
  const p = { ...bot, botId: "80" };
  const sent: unknown[] = [];
  const prepared = await preparePeerBotWebhookRequest(
    request(
      incoming({ message_id: 700, message_thread_id: 91, text: "/topics" }),
    ),
    {
      env,
      resolvedBot: p,
      authenticated: true,
      fetchImpl: (_url, init) => {
        assert.ok(typeof init?.body === "string");
        sent.push(JSON.parse(init.body));
        return Promise.resolve(
          Response.json({
            ok: true,
            result: { chat, message_id: 701, message_thread_id: 91 },
          }),
        );
      },
    },
  );
  assert.equal(prepared.topicHandled, true);
  assert.deepEqual(sent, [
    {
      chat_id: "41",
      message_thread_id: 91,
      text: "Известные темы:\nИмя неизвестно (ID 91) https://t.me/sample_bot/91",
    },
  ]);
  const u = incoming({
    message_id: 702,
    reply_to_message: { chat, from: { ...author, id: 80 }, message_id: 701 },
  });
  assert.equal(await routePrivateTopic(u, p, env), undefined);
  assert.equal(chatKey(u), "41:91");
});
