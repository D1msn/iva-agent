import { test } from "node:test";
import assert from "node:assert/strict";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import { edit, type Book } from "./private-topic-book.ts";
import { routePrivateTopic } from "./private-topics.ts";
import { eventOf } from "./general-route.ts";
import { topicSource } from "./topic-request.ts";
import {
  createTopic,
  forwardCreatedOriginal,
  topicsExecute,
} from "./topics-tool.ts";

process.env.ASSISTANT_DATA_DIR = tempDir("iva-general-forward-");
let seq = 75230;
const ok = (result: unknown) => Response.json({ ok: true, result });
const name = "Мастерская";
const make = { action: "create", name };
async function scenario(
  response: () => Response | Promise<Response> = () =>
    ok([{ message_id: 140 }]),
  destination = 120,
) {
  const botId = String(++seq);
  const address = { botId, chatId: "41" };
  const bot = { botId, isPrimary: true, username: "fixture_bot" };
  const env = {
    TELEGRAM_ALLOWED_USER_IDS: "41,42",
    TELEGRAM_BOT_TOKEN: `${botId}:test`,
    TELEGRAM_GENERAL_ROUTING: "topics",
    TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
  };
  const message = {
    message_id: 100,
    from: { id: 41, is_bot: false },
    chat: { id: 41, type: "private" },
    date: Math.floor(Date.now() / 1000),
    text: "Создай тему Мастерская и перешли туда это сообщение",
  };
  const original = { update_id: 700, message };
  await edit(address, () => undefined);
  await routePrivateTopic(original, bot, env);
  const event = eventOf(original, bot, env)!;
  const principal = {
    authenticator: "telegram-webhook",
    principalType: "user",
    principalId: "telegram:41",
    attributes: {
      chat_type: "private",
      chat_id: "41",
      user_id: "41",
      message_id: "100",
      iva_topic_source: topicSource(message, botId),
    },
  };
  const ctx = {
    channel: { kind: "channel:telegram" },
    session: {
      id: `s-${botId}`,
      turn: { id: `t-${botId}` },
      auth: { initiator: principal, current: principal },
    },
  };
  await edit(address, (b) => {
    b.topics = [77];
    b.labels = { 77: { project: "Другое", projectEvent: 10 } };
    b.messages[99] = null;
    b.messages[101] = null;
    b.posts![99] = { author: "owner", kind: "text", at: message.date };
    b.posts![101] = { author: "bot", kind: "text", at: message.date };
    b.generalRoutes = {
      100: {
        fingerprint: event.fingerprint,
        update: event.update,
        claimed: true,
      },
    };
  });
  const calls: unknown[] = [];
  const fetchImpl: typeof fetch = (url, init) => {
    assert.ok(typeof url === "string" && typeof init?.body === "string");
    const method = url.split("/").at(-1);
    calls.push({ method, ...JSON.parse(init.body) });
    if (method === "createForumTopic")
      return Promise.resolve(ok({ name, message_thread_id: destination }));
    if (method === "forwardMessages") return Promise.resolve(response());
    throw new Error("unexpected API");
  };
  const deps = { env, fetchImpl };
  const run = (input: unknown) => topicsExecute(input, ctx, deps);
  let live = true;
  const receiver = {
    address,
    bot: { ...bot, token: env.TELEGRAM_BOT_TOKEN },
    revision: 100,
    fetchImpl,
    replay: false,
    live: () => live,
  };
  const result = await createTopic(
    receiver,
    { name, project: name, request: 100 },
    undefined,
    () => true,
  );
  const forward = (receipt: unknown = result, update: unknown = original) =>
    forwardCreatedOriginal(
      receipt,
      update as Record<string, unknown>,
      receiver,
      () => true,
      env,
    );
  return {
    address,
    calls,
    receiver,
    env,
    forward,
    original,
    result,
    run,
    revoke: () => {
      live = false;
    },
  };
}

void test("only the original General request is forwarded, once, before admission", async () => {
  const f = await scenario();
  const continueRoute = async () => {
    const r = await f.forward();
    if (r.ok) f.calls.push("admit");
  };
  await Promise.all([continueRoute(), continueRoute()]);
  await continueRoute();
  assert.deepEqual(f.calls, [
    { method: "createForumTopic", chat_id: "41", name },
    {
      method: "forwardMessages",
      chat_id: "41",
      from_chat_id: "41",
      message_thread_id: 120,
      message_ids: [100],
    },
    "admit",
  ]);
  await edit(f.address, (b) => {
    assert.equal(b.messages[100], null);
    assert.equal(b.posts?.[100].author, "owner");
    assert.equal(b.messages[140], 120);
    assert.equal(b.posts?.[140].author, "transfer");
    assert.doesNotMatch(JSON.stringify(b), /перешли туда/u);
    const steps = b.writes?.[100];
    assert.ok(Array.isArray(steps));
    assert.deepEqual(
      steps.map((s) => [s.slot, s.done]),
      [["forward:120:100", true]],
    );
  });
});

void test("forged result, existing topic, callback and another owner's turn do not authorize a forward", async () => {
  const f = await scenario();
  const other = await scenario();
  for (const receipt of [
    { ok: false, status: "uncertain" },
    { ok: true, status: "created", topic: { id: 77 } },
    structuredClone(f.result),
    await f.run(make),
    other.result,
  ])
    assert.equal((await f.forward(receipt)).ok, false);
  for (const id of [99, 101, 102]) {
    assert.equal(
      (
        await f.forward(f.result, {
          ...f.original,
          message: { ...f.original.message, message_id: id },
        })
      ).ok,
      false,
    );
  }
  assert.equal(
    (
      await f.forward(f.result, {
        update_id: 701,
        callback_query: { message: f.original.message },
      })
    ).ok,
    false,
  );
  f.revoke();
  assert.equal((await f.forward()).ok, false);
  assert.equal(f.calls.length, 1);
  assert.equal(other.calls.length, 1);
});

void test("direct tools cannot opt into the route, transfer the General post or its history", async () => {
  const f = await scenario();
  for (const action of ["forward", "copy"])
    for (const messages of [[100], [99], [99, 100]]) {
      const input = { action, id: 120, messages };
      for (const attempt of [input, { ...input, originalForward: true }])
        assert.equal((await f.run(attempt)).ok, false);
    }
  assert.equal(f.calls.length, 1);
});

void test("changed source, target or reservation, stale owner and prior claims stop before HTTP", async () => {
  const changes: ((b: Book) => void)[] = [
    (b) => {
      b.messages[100] = 77;
    },
    (b) => {
      b.posts![100].author = "bot";
    },
    (b) => {
      b.labels![120].createdBy = 99;
    },
    (b) => {
      b.labels![120].archived = true;
      b.labels![120].archiveEvent = 102;
    },
    (b) => {
      b.labels![120].project = "Другая";
    },
    (b) => {
      b.latestOwner = 102;
    },
    (b) => {
      b.generalRoutes![100].fingerprint = "f".repeat(64);
    },
    (b) => {
      b.generalRoutes![100].update = 701;
    },
    (b) => {
      (b.writes ??= {})[100] = [
        { slot: "forward:120:100", digest: "a".repeat(64) },
      ];
    },
  ];
  for (const change of changes) {
    const f = await scenario();
    await edit(f.address, change);
    assert.equal((await f.forward()).ok, false);
    assert.equal(f.calls.length, 1);
  }
  const existing = await scenario(undefined, 77);
  assert.equal((await existing.forward()).ok, false);
  assert.equal(existing.calls.length, 1);
});

void test("skip, rejection, wrong receipt and transport uncertainty never admit, retry or copy", async () => {
  for (const response of [
    () => ok([]),
    () => ok([{ message_id: 100 }]),
    () => ok([{ message_id: 101 }]),
    () => ok([{ message_id: 140 }, { message_id: 141 }]),
    () => Response.json({ ok: false, error_code: 400 }, { status: 400 }),
    () => {
      throw new Error("lost receipt");
    },
  ]) {
    const f = await scenario(response);
    const res = await f.forward();
    assert.ok(
      !res.ok &&
        "status" in res &&
        ["rejected", "partial", "uncertain"].includes(res.status ?? ""),
    );
    assert.equal((await f.forward()).ok, false);
    assert.equal((await f.forward(await f.run(make))).ok, false);
    assert.equal(f.calls.length, 2);
    await edit(f.address, (b) => {
      const steps = b.writes?.[100];
      assert.ok(Array.isArray(steps) && steps.length === 1 && !steps[0].done);
    });
  }
});

void test("a real receipt with a substituted thread cannot be redirected; late revocation cannot admit", async () => {
  const tampered = await scenario();
  const result = tampered.result;
  assert.ok(result.ok && "topic" in result && result.topic);
  result.topic.id = 77;
  assert.equal((await tampered.forward()).ok, false);
  result.topic.id = 120;
  assert.equal((await tampered.forward()).ok, false);
  assert.equal(tampered.calls.length, 1);

  const race = await scenario(async () => {
    await edit(race.address, (b) => {
      b.latestOwner = 120;
    });
    return ok([{ message_id: 140 }]);
  });
  const late = await race.forward();
  assert.ok(!late.ok && "status" in late && late.status === "uncertain");
  assert.equal((await race.forward()).ok, false);
  assert.equal(race.calls.length, 2);
});

void test("only the same live Bridge issuer in topics mode may spend a receipt", async () => {
  const f = await scenario();
  assert.equal(
    (
      await forwardCreatedOriginal(
        f.result,
        f.original,
        { ...f.receiver },
        () => true,
        f.env,
      )
    ).ok,
    false,
  );
  assert.equal((await f.forward()).ok, false);
  assert.equal(f.calls.length, 1);
  for (const changed of [
    { TELEGRAM_GENERAL_ROUTING: "on" },
    { TELEGRAM_BOT_TOKEN: "999:other" },
    { TELEGRAM_WEBHOOK_SECRET_TOKEN: "" },
  ]) {
    const g = await scenario();
    Object.assign(g.env, changed);
    assert.equal((await g.forward()).ok, false);
    assert.equal(g.calls.length, 1);
  }
});
