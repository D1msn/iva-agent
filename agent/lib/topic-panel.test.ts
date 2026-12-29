import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import { panelRequest } from "./topic-panel.ts";
import { edit, bind, label, topicsRelease } from "./private-topic-book.ts";
import { routePrivateTopic } from "./private-topics.ts";
process.env.ASSISTANT_DATA_DIR = tempDir("iva-panel-");
const env = { TELEGRAM_ALLOWED_USER_IDS: "41", TELEGRAM_BOT_TOKEN: "991:test" };
const address = { botId: "991", chatId: "41" };
const frame = async (input: unknown, extra = {}) => {
  const snapshot = await edit(address, (b) =>
    createHash("sha256")
      .update(JSON.stringify(b, null, 2))
      .digest("hex"),
  );
  const body = JSON.stringify({
    input,
    nonce: randomBytes(16).toString("hex"),
    owner: "41",
    bot: "991",
    release: topicsRelease,
    snapshot,
    expires: Date.now() + 90000,
    ...extra,
  });
  return (
    createHmac("sha256", env.TELEGRAM_BOT_TOKEN)
      .update("iva-topic-panel/v1\n" + body)
      .digest("hex") +
    " " +
    body
  );
};
void test("panel: wrong address, stale, duplicate, lost acknowledgement and one real tap gate on the exact named target", async () => {
  await edit(address, (b) => {
    bind(b, 11, 55);
    bind(b, 12, 66);
    Object.assign(label(b, 55), { event: 11, name: "Lake" });
  });
  const chat = { type: "private", id: 41 };
  let msg: Record<string, unknown> = {};
  const calls: string[] = [];
  const api: typeof fetch = (url, init) => {
    assert.ok(typeof url === "string" && typeof init?.body === "string");
    const method = url.split("/").at(-1)!;
    calls.push(method);
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (body.text === "Test") throw new Error("lost");
    if (method === "deleteForumTopic")
      return Promise.resolve(Response.json({ ok: true, result: true }));
    msg = {
      ...body,
      chat,
      from: { id: 991, is_bot: true },
      message_id: 82,
      date: 1,
    };
    return Promise.resolve(Response.json({ ok: true, result: msg }));
  };
  const post = (line: string) => panelRequest(line, env, api);
  const input = { action: "send", text: "Test", id: 55 };
  for (const extra of [
    { owner: "42" },
    { bot: "992" },
    { expires: 1 },
    { release: "stale" },
    { chatId: "41" },
    { input: { ...input, id: 1 } },
    { input: { ...input, id: 54 } },
    { input: { ...input, admin: true } },
    { input: { action: "copy", id: 66, messages: [11] }, source: 66 },
  ])
    assert.equal((await post(await frame(input, extra))).ok, false);
  const stale = await frame(input);
  await edit(address, (b) => {
    label(b, 55).project = "Project";
  });
  assert.ok(!(await post(stale)).ok);
  assert.ok(!(await post(stale.replace("Test", "Other"))).ok);
  assert.deepEqual(calls, []);
  const send = await frame(input);
  const results = await Promise.all([post(send), post(send)]);
  assert.equal(
    results.filter((r) => "status" in r && r.status === "uncertain").length,
    1,
  );
  assert.deepEqual(calls, ["sendMessage"]);
  const del = await frame({ action: "delete", id: 55 });
  const preview = await post(del);
  assert.ok(
    preview.ok &&
      "status" in preview &&
      preview.status === "awaiting_confirmation",
  );
  assert.ok(!(await post(del)).ok);
  assert.equal(msg.message_thread_id, 55);
  assert.match(String(msg.text), /Lake.*ID 55.*безвозвратно/su);
  assert.equal(await edit(address, (b) => b.latestOwner), undefined);
  const data = (
    msg.reply_markup as { inline_keyboard: { callback_data: string }[][] }
  ).inline_keyboard[0][1].callback_data;
  const tap = (id: number) =>
    routePrivateTopic(
      {
        update_id: 300,
        callback_query: {
          id: "tap",
          from: { id, is_bot: false },
          message: msg,
          data,
        },
      },
      { botId: "991", isPrimary: true },
      env,
      api,
    );
  await tap(42);
  assert.equal(calls.length, 2);
  await Promise.all([tap(41), tap(41)]);
  assert.deepEqual(calls, ["sendMessage", "sendMessage", "deleteForumTopic"]);
  assert.equal(await edit(address, (b) => b.removed?.[55]), "deleted");
});

void test("only signed, unspent owner settings can change layout, without topic or other fields", async () => {
  const calls: unknown[] = [];
  const post = (line: string) =>
    panelRequest(line, env, (url, init) => {
      assert.ok(typeof url === "string" && typeof init?.body === "string");
      assert.match(url, /\/setMySettings$/u);
      calls.push(JSON.parse(init.body));
      return Promise.resolve(Response.json({ ok: true, result: true }));
    });
  const input = { action: "sidebar", enabled: true };
  for (const extra of [
    { owner: "42" },
    { source: 66 },
    { expires: 1 },
    { input: { ...input, id: 66 } },
    { input: { ...input, enabled: 1 } },
    { input: { ...input, can_manage_topics: true } },
  ])
    assert.ok(!(await post(await frame(input, extra))).ok);
  for (const enabled of [true, false]) {
    const line = await frame({ ...input, enabled });
    assert.ok(
      !(await post(line.replace(String(enabled), String(!enabled)))).ok,
    );
    assert.deepEqual(await post(line), {
      ok: true,
      scope: "all_private_chats",
      enabled,
    });
    assert.ok(!(await post(line)).ok);
  }
  assert.deepEqual(calls, [
    { has_topic_sidebar: true },
    { has_topic_sidebar: false },
  ]);
});
