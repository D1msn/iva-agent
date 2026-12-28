import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startIvaServer } from "eve/core/server";
import { tempDir } from "./fixtures/temp-dir.ts";
import type { TelegramQueueUpdate } from "./lib/telegram-queue.ts";

// Real poller, authenticated queue delivery, channel, session and broker. Only
// Telegram, the model and the disk inbox boundary are replaced by fixtures.
void test("private topic requests through the poller and a reused live session", async (t) => {
  const root = tempDir("iva-private-flow-");
  const chat = { type: "private", id: 42 };
  const from = { id: 42, is_bot: false, first_name: "User" };
  const bot = { id: 66, is_bot: true, first_name: "Iva" };
  Object.assign(process.env, {
    ASSISTANT_DATA_DIR: join(root, "data"),
    ASSISTANT_VAULT_DIR: join(root, "vault"),
    TELEGRAM_ALLOWED_USER_IDS: "42",
    TELEGRAM_BOT_TOKEN: "66:fixture",
    TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
    TELEGRAM_BOT_USERNAME: "fixture_bot",
    IVA_HEALTH_PROBE: "1",
  });
  for (const sub of [
    "agent/channels",
    "agent/tools",
    "agent/instructions",
    "vault",
    "data",
  ])
    mkdirSync(join(root, sub), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
  for (const file of [
    "channels/telegram",
    "tools/topics",
    "instructions/42-topic-handoff",
  ])
    writeFileSync(
      join(root, "agent", `${file}.ts`),
      `export {default} from ${JSON.stringify(join(process.cwd(), "agent", `${file}.ts`))};`,
    );
  type Raw = Record<string, unknown>;
  const plans: Raw[] = [];
  const prompts: string[] = [];
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 3, text: 3, reasoning: 0 },
  };
  const model = {
    specificationVersion: "v3",
    provider: "fixture",
    modelId: "fixture",
    supportedUrls: {},
    doStream(opts: { prompt: unknown }) {
      prompts.push(JSON.stringify(opts.prompt));
      const input = plans.shift();
      const id = String(prompts.length);
      const parts = input
        ? [
            {
              type: "tool-call",
              toolCallId: `call-${id}`,
              toolName: "topics",
              input: JSON.stringify(input),
            },
          ]
        : [
            { type: "text-start", id },
            { type: "text-delta", id, delta: "done" },
            { type: "text-end", id },
          ];
      const reason = input ? "tool-calls" : "stop";
      return Promise.resolve({
        stream: new ReadableStream({
          start(c) {
            for (const x of parts) c.enqueue(x);
            c.enqueue({
              type: "finish",
              finishReason: { unified: reason, raw: reason },
              usage,
            });
            c.close();
          },
        }),
      });
    },
  };
  (globalThis as Record<string, unknown>).__topicModel = model;
  writeFileSync(
    join(root, "agent/agent.ts"),
    `import {executeToolWithOwnerAuthority} from ${JSON.stringify(join(process.cwd(), "agent/lib/owner-action-auth.ts"))}; export default {model:globalThis.__topicModel,toolExecutor:executeToolWithOwnerAuthority,limits:{maxStepsPerTurn:5}};`,
  );
  const real = globalThis.fetch;
  const methods: string[] = [];
  const creations: Raw[] = [];
  const transfers: Raw[] = [];
  let post = 800;
  let host = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const dest = url instanceof Request ? url.url : String(url);
      if (host && dest.startsWith(host + "/")) return real(url, init);
      assert.ok(dest.startsWith("https://api.telegram.org/bot66:fixture/"));
      const method = dest.split("/").at(-1)!;
      methods.push(method);
      assert.ok(typeof init?.body === "string");
      const body = JSON.parse(init.body) as Raw;
      if (method === "createForumTopic") creations.push(body);
      if (
        method === "sendMessage" &&
        body.message_thread_id === 101 &&
        String(body.text).startsWith("Цель:")
      )
        transfers.push(body);
      const result =
        method === "createForumTopic"
          ? { message_thread_id: 101, name: body.name }
          : method.startsWith("send")
            ? {
                message_id: ++post,
                chat,
                from: bot,
                message_thread_id: body.message_thread_id,
              }
            : true;
      return Response.json({ ok: true, result });
    },
  );
  const srv = await startIvaServer({
    rootDir: root,
    port: 0,
    host: "127.0.0.1",
  });
  t.after(async () => {
    await srv.close();
  });
  const compact = (await srv.broker.listTools({ compact: true })).find(
    (t) => t.name === "topics",
  );
  for (const action of [
    "list",
    "create",
    "icons",
    "icon",
    "archive",
    "restore",
    "rename",
    "uncertain",
    "link",
    "bind",
    "handoff",
  ])
    assert.ok(compact?.description.includes(action));
  host = `http://127.0.0.1:${srv.port}`;
  process.env.ASSISTANT_HOST = host;
  const { processTelegramUpdate } = await import("./poller/main.ts");
  const { admitTelegramUpdate, selectReadyInboxBatch } =
    await import("./poller/inbox.ts");
  const { deliver } = await import("./poller/deliver.ts");
  let seq = 110;
  const send = async (fields: Raw, plan: Raw, thread?: number) => {
    plans.push(plan);
    const id = ++seq;
    const update: TelegramQueueUpdate = {
      update_id: id,
      message: {
        date: 1,
        message_id: id,
        chat,
        from,
        ...(thread
          ? { is_topic_message: true, message_thread_id: thread }
          : {}),
        ...fields,
      },
    };
    const batches: TelegramQueueUpdate[] = [];
    await processTelegramUpdate(update, 0, {
      saveOffsetImpl: () => Promise.resolve(),
      admitImpl: (u) =>
        admitTelegramUpdate(u, {
          enqueueImpl: (key, candidate) => {
            const batch = selectReadyInboxBatch(
              key,
              [{ version: 1, updateId: id, enqueuedAt: 1, update: candidate }],
              99999,
            );
            assert.ok(batch);
            batches.push(batch.update);
            return Promise.resolve();
          },
        }),
    });
    assert.equal(batches.length, 1);
    assert.equal(await deliver(batches[0], { retry: false }), true);
    const session = srv.sessions.resolveByToken(`42:${thread ?? ""}:`);
    assert.ok(session);
    return session;
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await delay(20);
    }
    assert.fail(
      `timeout: ${JSON.stringify({ methods, steps: prompts.length })}`,
    );
  };
  const list = { action: "list" };
  const thread = 86;
  for (const [text, topic, extra, ok] of [
    ["Покажи мне темы", undefined, {}, true],
    ["Покажи мне темы", thread, {}, true],
    ["Покажи темы", thread, {}, true],
    [
      "Покажи темы",
      thread,
      {
        reply_to_message: {
          chat,
          from,
          message_id: 64,
          message_thread_id: thread + 1,
          forum_topic_created: { name: "A" },
        },
      },
      false,
    ],
    [
      "Покажи темы",
      thread,
      {
        reply_to_message: {
          chat,
          from,
          message_id: 64,
          message_thread_id: thread,
          text: "quoted",
          forum_topic_created: { name: "A" },
        },
      },
      false,
    ],
    [
      "Какие у нас есть ветки?",
      thread,
      {
        reply_to_message: {
          message_id: 70,
          chat,
          from,
          message_thread_id: thread,
          forum_topic_created: { name: "A" },
        },
      },
      true,
    ],
    [
      "/topics",
      thread,
      { entities: [{ type: "bot_command", offset: 0, length: 7 }] },
      true,
    ],
    [
      "Покажи темы",
      thread,
      { reply_to_message: { message_id: 70, chat, from, text: "example" } },
      false,
    ],
    [
      "Покажи темы",
      thread,
      { forward_origin: { type: "hidden_user", sender_user_name: "Other" } },
      false,
    ],
  ] as const) {
    const before = prompts.length;
    const s = await send({ text, ...extra }, list, topic);
    await until(() => prompts.length >= before + 2 && s.status !== "running");
    assert.ok(prompts[before].includes(text));
    assert.ok(prompts[before].includes(`message_id: ${seq}`));
    if (topic)
      assert.ok(prompts[before].includes(`message_thread_id: ${topic}`));
    const results = s.events.filter((e) => e.type === "action.result");
    assert.match(
      JSON.stringify(results.at(-1)),
      ok ? /"topics":\[/u : /"ok":false/u,
      text,
    );
  }
  const create = { action: "create", name: "Lake" };
  const session = await send(
    { text: "Давай заведём отдельную ветку Lake" },
    create,
    thread,
  );
  await until(
    () =>
      !!session.channelState.questionPreviews && session.status !== "running",
  );
  const pending = session.pendingInputs![0];
  assert.match(pending.prompt, /Lake/u);
  const preview = (
    session.channelState.questionPreviews as Record<
      string,
      { messageId: number }
    >
  )[pending.requestId];
  const callback = Object.entries(
    session.channelState.hitlCallbacks as Record<string, { optionId: string }>,
  ).find(([, r]) => r.optionId === "apply")![0];
  const tap = (id: number, data = callback, extra: Raw = {}) =>
    deliver(
      {
        update_id: ++seq,
        callback_query: {
          id: `cb${seq}`,
          data,
          from,
          message: {
            chat,
            from: bot,
            message_id: id,
            message_thread_id: thread,
            is_topic_message: true,
            date: 1,
            ...extra,
          },
        },
      },
      { retry: false },
    );
  assert.equal(await tap(777), true);
  assert.equal(
    await tap(Number(preview.messageId), callback, {
      forward_origin: { type: "hidden_user" },
    }),
    true,
  );
  await delay(80);
  assert.equal(pending.response, undefined);
  assert.equal(methods.includes("createForumTopic"), false);
  plans.push({ ...create, name: "Other" }, create);
  assert.equal(await tap(Number(preview.messageId)), true);
  await until(() => !session.pendingInputs && session.status !== "running");
  assert.deepEqual(creations, [{ chat_id: "42", name: "Lake" }]);
  assert.ok(prompts.some((p) => p.includes("confirmedTool")));
  assert.ok(prompts.at(-1)?.includes("created"));
  // The model cannot turn a mention into a write, nor a dismissal or a
  // freeform reply into approval. Simulate an erroneous repeated tool call.
  for (const button of [true, false]) {
    const proposed = { action: "create", name: "Other" };
    await send({ text: "Обсудим проект Other" }, proposed, thread);
    await until(
      () =>
        !!session.pendingInputs?.some(
          (p) =>
            !p.response &&
            !!(session.channelState.questionPreviews as Raw)?.[p.requestId],
        ) && session.status !== "running",
    );
    if (button) {
      const q = session.pendingInputs![0];
      const ref = (
        session.channelState.questionPreviews as Record<
          string,
          { messageId: number }
        >
      )[q.requestId];
      const cancel = Object.entries(
        session.channelState.hitlCallbacks as Record<
          string,
          { optionId: string }
        >,
      ).find(([, r]) => r.optionId === "cancel")![0];
      plans.push(proposed);
      assert.equal(await tap(Number(ref.messageId), cancel), true);
    } else await send({ text: "Да" }, proposed, thread);
    await until(() => !session.pendingInputs && session.status !== "running");
    assert.equal(creations.length, 1);
  }

  // Continue an existing conversation in the other private session. A link
  // alone transfers nothing. Only a tap on the complete note can post it.
  const note = {
    goal: "Finish the sample",
    decisions: "Use cobalt",
    next: "Check the swatch",
  };
  const handoff = { action: "handoff", id: 101, note };
  const before = prompts.length;
  const target = await send(
    { text: "Открой ветку про озеро" },
    { action: "link", query: "Lake" },
    101,
  );
  await until(
    () => prompts.length >= before + 2 && target.status !== "running",
  );
  assert.notEqual(target.id, session.id);
  assert.ok(!prompts.at(-1)?.includes("cobalt"));
  await send({ text: "Давай дальше про образцы там, в Lake" }, handoff, thread);
  await until(
    () =>
      !!session.pendingInputs?.length &&
      !!(session.channelState.questionPreviews as Record<string, unknown>)?.[
        session.pendingInputs[0].requestId
      ] &&
      session.status !== "running",
  );
  const approval = session.pendingInputs![0];
  for (const value of Object.values(note))
    assert.ok(approval.prompt.includes(value));
  const ref = (
    session.channelState.questionPreviews as Record<
      string,
      { messageId: number }
    >
  )[approval.requestId];
  const apply = Object.entries(
    session.channelState.hitlCallbacks as Record<string, { optionId: string }>,
  ).find(([, r]) => r.optionId === "apply")![0];
  assert.deepEqual(transfers, []);
  plans.push({ ...handoff, id: thread }, handoff, handoff);
  assert.equal(await tap(Number(ref.messageId), apply), true);
  await until(() => !session.pendingInputs && session.status !== "running");
  assert.deepEqual(transfers, [
    {
      chat_id: "42",
      message_thread_id: 101,
      text: "Цель: Finish the sample\nРешения: Use cobalt\nСледующий шаг: Check the swatch",
    },
  ]);
  seq = post + 10;
  for (const dest of [undefined, 87, 101, 101]) {
    const index = prompts.length;
    const s = await send({ text: "Продолжай" }, list, dest);
    await until(() => prompts.length >= index + 2 && s.status !== "running");
    const prompt = prompts[index];
    assert.equal(prompt.includes("cobalt"), dest === 101);
    assert.equal(
      prompt.split("One-time topic handoff").length - 1,
      dest === 101 ? 1 : 0,
    );
    assert.ok(!prompt.includes("Давай дальше про образцы там"));
  }
});
