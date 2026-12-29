// TLA+ conformance: specs/SendFileFallback.tla (FallbackRequiresPhotoRejection)
import "./fixtures/no-host-env.ts";
import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolContext } from "eve/tools";

import type {
  SendFileAnswer,
  SendFileInput,
} from "../agent/tools/send_file.ts";

// Тесты тулов живут в scripts/: файл рядом с тулами eve счёл бы ещё одним тулом и сборка
// упала бы. Хук резолвинга идёт первым — тулы тянут соседей NodeNext-спецификаторами.
import "./lib/ts-esm-hooks.ts";
import { tempDir } from "./fixtures/temp-dir.ts";

const vault = tempDir("iva-send-file-vault-");
mkdirSync(join(vault, "attachments", "2026-09-24"), { recursive: true });
writeFileSync(join(vault, "attachments", "2026-09-24", "report.pdf"), "%PDF-1");
process.env.ASSISTANT_VAULT_DIR = vault;
process.env.TELEGRAM_BOT_TOKEN = "123:secret";
const API = "https://api.telegram.org/bot123:secret/";

const {
  default: sendFileTool,
  sendFile,
  PHOTO_MAX_BYTES,
} = await import("../agent/tools/send_file.ts");

const REPO = resolve(import.meta.dirname, "..");
const turnCtx = (attributes: Record<string, unknown>) =>
  ({
    session: { auth: { current: { attributes } } },
  }) as unknown as ToolContext;
const noTurn = {} as unknown as ToolContext;

type Call = { url: string; method: string; form: FormData };

// Ответы по очереди, последний повторяется.
function stubFetch(t: TestContext, ...replies: unknown[]): Call[] {
  const queue = replies;
  const calls: Call[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    (url: string, init: { method: string; body: FormData }) => {
      calls.push({ url, method: init.method, form: init.body });
      const reply = queue[calls.length - 1] ??
        queue.at(-1) ?? {
          ok: true,
          result: {
            message_id: 77,
            chat: { type: "private", id: Number(init.body.get("chat_id")) },
            message_thread_id:
              Number(init.body.get("message_thread_id")) || undefined,
          },
        };
      return Promise.resolve(
        reply instanceof Response ? reply : Response.json(reply),
      );
    },
  );
  return calls;
}

function withChatEnv(
  t: TestContext,
  env: { digest?: string; allowed?: string },
): void {
  const before = {
    digest: process.env.TELEGRAM_DIGEST_CHAT_ID,
    allowed: process.env.TELEGRAM_ALLOWED_USER_IDS,
  };
  process.env.TELEGRAM_DIGEST_CHAT_ID = env.digest ?? "";
  process.env.TELEGRAM_ALLOWED_USER_IDS = env.allowed ?? "";
  t.after(() => {
    process.env.TELEGRAM_DIGEST_CHAT_ID = before.digest;
    process.env.TELEGRAM_ALLOWED_USER_IDS = before.allowed;
  });
}

const run = (input: SendFileInput, ctx: ToolContext) =>
  sendFileTool.execute(input, ctx) as Promise<SendFileAnswer>;

const REFUSAL =
  /^Для send_file выбери файл из вложений Vault за нужную дату или временного каталога\.$/u;

void test("файл из Vault уходит документом в чат и тему хода", async (t) => {
  const calls = stubFetch(t);
  const answer = await run(
    { path: "attachments/2026-09-24/report.pdf", caption: "отчёт" },
    turnCtx({ chat_id: "-100500", message_thread_id: "12" }),
  );
  assert.deepEqual(answer, {
    ok: true,
    name: "report.pdf",
    bytes: 6,
    message_id: 77,
  });
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, `${API}sendDocument`);
  assert.equal(call.method, "POST");
  assert.equal(call.form.get("chat_id"), "-100500");
  assert.equal(call.form.get("message_thread_id"), "12");
  assert.equal(call.form.get("caption"), "отчёт");
  const document = call.form.get("document");
  assert.ok(document instanceof File);
  assert.equal(document.name, "report.pdf");
  assert.equal(await document.text(), "%PDF-1");
});

void test("абсолютный путь в Vault доходит до файла, без caption и темы поля не шлются", async (t) => {
  const calls = stubFetch(t);
  const absolute = await run(
    { path: join(vault, "attachments", "2026-09-24", "report.pdf") },
    turnCtx({ chat_id: "1" }),
  );
  assert.equal(absolute.ok, true);
  assert.equal(calls[0].form.get("caption"), null);
  assert.equal(calls[0].form.get("message_thread_id"), null);
});

void test("файл из временного каталога ОС разрешён", async (t) => {
  stubFetch(t);
  const dir = tempDir("iva-send-file-tmp-");
  writeFileSync(join(dir, "out.csv"), "a,b");
  const answer = await run(
    { path: join(dir, "out.csv") },
    turnCtx({ chat_id: "1" }),
  );
  assert.equal(answer.ok, true);
});

void test("файл вне Vault и tmp - отказ с подсказкой, fetch не зовётся", async (t) => {
  const calls = stubFetch(t);
  for (const path of [join(REPO, "package.json"), join(REPO, ".env")]) {
    const answer = await run({ path }, turnCtx({ chat_id: "1" }));
    assert.equal(answer.ok, false);
    assert.match(answer.ok ? "" : answer.error, REFUSAL);
  }
  assert.equal(calls.length, 0);
});

void test("симлинк из Vault наружу - отказ по реальному пути", async (t) => {
  const calls = stubFetch(t);
  const link = join(vault, "attachments", "leak.json");
  symlinkSync(join(REPO, "package.json"), link);
  const answer = await run(
    { path: "attachments/leak.json" },
    turnCtx({ chat_id: "1" }),
  );
  assert.equal(answer.ok, false);
  assert.match(answer.ok ? "" : answer.error, REFUSAL);
  assert.equal(calls.length, 0);
});

void test("нет файла и каталог вместо файла - понятная ошибка", async (t) => {
  const calls = stubFetch(t);
  const missing = await run(
    { path: "attachments/2026-09-24/nope.pdf" },
    turnCtx({ chat_id: "1" }),
  );
  assert.equal(missing.ok, false);
  assert.equal(
    missing.ok ? "" : missing.error,
    "Проверь имя и расположение файла во вложениях или временном каталоге.",
  );
  const directory = await run(
    { path: "attachments/2026-09-24" },
    turnCtx({ chat_id: "1" }),
  );
  assert.equal(directory.ok, false);
  assert.match(directory.ok ? "" : directory.error, /каталог/);
  assert.equal(calls.length, 0);
});

void test("файл больше предела Bot API - отказ до отправки", async (t) => {
  const calls = stubFetch(t);
  const answer = await sendFile(
    { path: "attachments/2026-09-24/report.pdf" },
    { id: "1", threadId: null },
    { maxBytes: 5 },
  );
  assert.equal(answer.ok, false);
  assert.match(answer.ok ? "" : answer.error, /50 МБ/);
  assert.equal(calls.length, 0);
});

void test("без чата хода - чат уведомлений; нет и его - ошибка", async (t) => {
  const calls = stubFetch(t);
  withChatEnv(t, { allowed: "42, 43" });
  const answer = await run(
    { path: "attachments/2026-09-24/report.pdf" },
    noTurn,
  );
  assert.equal(answer.ok, true);
  assert.equal(calls[0].form.get("chat_id"), "42");

  withChatEnv(t, {});
  const orphan = await run(
    { path: "attachments/2026-09-24/report.pdf" },
    noTurn,
  );
  assert.equal(orphan.ok, false);
  assert.match(orphan.ok ? "" : orphan.error, /TELEGRAM_DIGEST_CHAT_ID/);
  assert.equal(calls.length, 1);
});

void test("ответ Telegram ok:false - {ok:false,error} с его текстом", async (t) => {
  stubFetch(t, {
    ok: false,
    error_code: 400,
    description: "Bad Request: chat not found",
  });
  const answer = await run(
    { path: "attachments/2026-09-24/report.pdf" },
    turnCtx({ chat_id: "1" }),
  );
  assert.deepEqual(answer, {
    ok: false,
    error: "Telegram: Bad Request: chat not found",
  });
});

void test("сбой сети - ошибка без токена, исключение наружу не летит", async (t) => {
  t.mock.method(globalThis, "fetch", () =>
    Promise.reject(
      new Error("connect to https://api.telegram.org/bot123:secret failed"),
    ),
  );
  const answer = await run(
    { path: "attachments/2026-09-24/report.pdf" },
    turnCtx({ chat_id: "1" }),
  );
  assert.equal(answer.ok, false);
  assert.doesNotMatch(answer.ok ? "" : answer.error, /123:secret/);
});

void test("подпись проходит тот же гейт секретов, что Outbox", async (t) => {
  const calls = stubFetch(t);
  const secret = "sk-ant-api03-" + "A".repeat(40);
  const answer = await run(
    { path: "attachments/2026-09-24/report.pdf", caption: `ключ ${secret}` },
    turnCtx({ chat_id: "1" }),
  );
  assert.equal(answer.ok, true);
  const caption = calls[0]?.form.get("caption");
  assert.equal(typeof caption, "string");
  assert.ok(!(caption as string).includes(secret), caption as string);
});

void test("жёсткая ссылка на файл снаружи - отказ", async (t) => {
  const calls = stubFetch(t);
  // Снаружи Vault, но на его разделе: между разделами жёсткую ссылку не создать (EXDEV).
  const outside = mkdtempSync(join(tmpdir(), "iva-send-file-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "secret.env"), "TOKEN=1");
  const link = join(vault, "attachments", "hard.txt");
  linkSync(join(outside, "secret.env"), link);
  t.after(() => rmSync(link, { force: true }));
  const answer = await run(
    { path: "attachments/hard.txt" },
    turnCtx({ chat_id: "1" }),
  );
  assert.equal(answer.ok, false);
  assert.equal(calls.length, 0);
});

void test("копии .env и промпт CLI во временном каталоге не уходят", async (t) => {
  const calls = stubFetch(t);
  const dirs = ["iva-env.x1", "iva-config-x2", "iva-claude-x3"].map((name) =>
    mkdtempSync(join(tmpdir(), name)),
  );
  t.after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const files = [
    join(dirs[0], "env"),
    join(dirs[1], ".env"),
    join(dirs[2], "system.md"),
  ];
  for (const file of files) writeFileSync(file, "x");
  for (const path of files) {
    const answer = await run({ path }, turnCtx({ chat_id: "1" }));
    assert.equal(answer.ok, false, path);
    assert.match(answer.ok ? "" : answer.error, REFUSAL);
  }
  assert.equal(calls.length, 0);
});

void test("текстовый файл с секретом получает отказ до sendDocument", async (t) => {
  const secret = "fixtureFileBearerWithoutPrefix";
  const before = process.env.ASSISTANT_BEARER;
  process.env.ASSISTANT_BEARER = secret;
  t.after(() => {
    if (before === undefined) delete process.env.ASSISTANT_BEARER;
    else process.env.ASSISTANT_BEARER = before;
  });
  for (const [index, content] of [
    `ASSISTANT_BEARER=${secret}\n`,
    secret,
    `| ASSISTANT_BEARER | ${secret} |`,
  ].entries()) {
    await t.test(`secret document carrier ${index}`, async (t) => {
      const calls = stubFetch(t);
      writeFileSync(join(vault, "attachments", "notes.txt"), content);
      const answer = await run(
        { path: "attachments/notes.txt" },
        turnCtx({ chat_id: "1" }),
      );
      assert.equal(answer.ok, false, "secret document sent");
      assert.match(answer.ok ? "" : answer.error, /секрет/u);
      assert.equal(calls.length, 0);
    });
  }
});

void test("обычный текст и двоичный файл отправляются исходными байтами", async (t) => {
  const calls = stubFetch(t);
  const contents = [
    Buffer.from("Отчёт: всё готово\nuser@example.com"),
    Buffer.from([0, 255, 254, 1, 2]),
  ];
  for (const [index, bytes] of contents.entries()) {
    writeFileSync(join(vault, "attachments", "safe.dat"), bytes);
    const answer = await run(
      { path: "attachments/safe.dat" },
      turnCtx({ chat_id: "1" }),
    );
    assert.equal(answer.ok, true);
    const document = calls[index].form.get("document");
    assert.ok(document instanceof File);
    assert.deepEqual(Buffer.from(await document.arrayBuffer()), bytes);
  }
});

function writeAttachment(name: string, bytes: Buffer | string): string {
  writeFileSync(join(vault, "attachments", name), bytes);
  return `attachments/${name}`;
}

void test("картинка JPG/PNG/WebP уходит фото с подписью и темой", async (t) => {
  const calls = stubFetch(t);

  for (const name of ["pic.png", "pic.JPG", "pic.jpeg", "pic.webp"]) {
    const answer = await run(
      { path: writeAttachment(name, "img"), caption: "вот" },
      turnCtx({ chat_id: "1", message_thread_id: "5" }),
    );
    assert.deepEqual(answer, { ok: true, name, bytes: 3, message_id: 77 });
  }

  assert.equal(calls.length, 4);

  for (const call of calls) {
    assert.equal(call.url, `${API}sendPhoto`);
    assert.equal(call.form.get("caption"), "вот");
    assert.equal(call.form.get("message_thread_id"), "5");
    assert.equal(call.form.get("document"), null);
    assert.ok(call.form.get("photo") instanceof File);
  }
});

void test("отказ sendPhoto - тот же файл уходит документом", async (t) => {
  const calls = stubFetch(
    t,
    Response.json(
      {
        ok: false,
        error_code: 400,
        description: "Bad Request: PHOTO_INVALID_DIMENSIONS",
      },
      { status: 400 },
    ),
    { ok: true, result: { message_id: 78, chat: { type: "private", id: 1 } } },
  );
  const answer = await run(
    { path: writeAttachment("wide.png", "img") },
    turnCtx({ chat_id: "1" }),
  );
  assert.deepEqual(answer, {
    ok: true,
    name: "wide.png",
    bytes: 3,
    message_id: 78,
  });

  const urls = calls.map((call) => call.url);
  assert.deepEqual(urls, [`${API}sendPhoto`, `${API}sendDocument`]);

  const document = calls[1].form.get("document");
  assert.ok(document instanceof File);
  assert.equal(document.name, "wide.png");
});

void test("отказ и фото, и документа - ошибка документа", async (t) => {
  stubFetch(
    t,
    Response.json(
      {
        ok: false,
        error_code: 400,
        description: "Bad Request: PHOTO_INVALID_DIMENSIONS",
      },
      { status: 400 },
    ),
    { ok: false, description: "Bad Request: chat not found" },
  );
  const answer = await run(
    { path: writeAttachment("lost.png", "img") },
    turnCtx({ chat_id: "1" }),
  );
  assert.deepEqual(answer, {
    ok: false,
    error: "Telegram: Bad Request: chat not found",
  });
});

void test("сбой сети на sendPhoto - без повтора документом", async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string) => {
    urls.push(url);
    return Promise.reject(new Error("socket hang up"));
  });
  const answer = await run(
    { path: writeAttachment("net.png", "img") },
    turnCtx({ chat_id: "1" }),
  );
  assert.equal(answer.ok, false);
  assert.deepEqual(urls, [`${API}sendPhoto`]);
  assert.match(answer.error, /socket hang up/);
});

void test("sendPhoto без подтверждённого ответа не повторяется документом", async (t) => {
  const path = writeAttachment("uncertain.png", "img");
  await t.test("обрыв чтения тела HTTP 200", async (t) => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new TypeError("response body interrupted"));
      },
    });
    const calls = stubFetch(t, new Response(body, { status: 200 }), {
      ok: true,
      result: { message_id: 78 },
    });
    const answer = await run({ path }, turnCtx({ chat_id: "1" }));
    assert.deepEqual(
      calls.map((call) => call.url),
      [`${API}sendPhoto`],
    );
    assert.deepEqual(answer, {
      ok: false,
      error: "отправка не удалась: response body interrupted",
    });
  });

  await t.test("JSON без поля ok", async (t) => {
    const calls = stubFetch(t, {}, { ok: true, result: { message_id: 78 } });
    const answer = await run({ path }, turnCtx({ chat_id: "1" }));
    assert.deepEqual(
      calls.map((call) => call.url),
      [`${API}sendPhoto`],
    );
    assert.equal(answer.ok, false);
  });
});

void test("as: document шлёт картинку документом", async (t) => {
  const calls = stubFetch(t);
  await run(
    { path: writeAttachment("orig.png", "img"), as: "document" },
    turnCtx({ chat_id: "1" }),
  );
  const urls = calls.map((call) => call.url);
  assert.deepEqual(urls, [`${API}sendDocument`]);
});

void test("картинка больше предела sendPhoto уходит документом", async (t) => {
  const calls = stubFetch(t);
  const big = Buffer.alloc(PHOTO_MAX_BYTES + 1);
  await run(
    { path: writeAttachment("big.jpg", big) },
    turnCtx({ chat_id: "1" }),
  );
  const urls = calls.map((call) => call.url);
  assert.deepEqual(urls, [`${API}sendDocument`]);
});

void test("topic stop fences a late file before fetch, even after resume", async (t) => {
  const calls = stubFetch(t);
  withChatEnv(t, { allowed: "42" });
  const { controlDiscussion } = await import("#lib/telegram-discussion.ts");
  const msg = {
    chat: { id: -100981, type: "supergroup" },
    message_thread_id: 17,
    from: { id: 42, is_bot: false },
  };
  const send = (id: number) =>
    run(
      { path: "attachments/2026-09-24/report.pdf" },
      turnCtx({
        chat_id: "-100981",
        message_thread_id: "17",
        message_id: String(id),
      }),
    );
  await controlDiscussion({ ...msg, message_id: 7, text: "/stop" }, []);
  assert.equal((await send(6)).ok, false);
  await controlDiscussion({ ...msg, message_id: 9, text: "/resume" }, []);
  assert.equal((await send(8)).ok, false);
  assert.equal(calls.length, 0);
  assert.equal((await send(10)).ok, true);
  assert.equal(calls.length, 1);
});

void test("pinned helper file and outcome: no notification fallback, even after rename or lost acknowledgement", async (t) => {
  const dir = tempDir("iva-helper-file-");
  process.env.ASSISTANT_DATA_DIR = dir;
  withChatEnv(t, { allowed: "41", digest: "91" });
  const s = await import("../agent/lib/helper-store.ts");
  const { helperExecute } = await import("../agent/lib/helper-tool.ts");
  const { routePrivateTopic } = await import("../agent/lib/private-topics.ts");
  const calls = stubFetch(
    t,
    {
      ok: true,
      result: {
        message_id: 501,
        chat: { type: "private", id: 41 },
        message_thread_id: 82,
      },
    },
    {
      ok: true,
      result: {
        message_id: 502,
        chat: { type: "private", id: 41 },
        is_topic_message: false,
      },
    },
    {
      ok: true,
      result: {
        message_id: 503,
        chat: { type: "private", id: 41 },
        message_thread_id: 82,
      },
    },
  );
  const origin = (thread: string, message = "199") => ({
    authenticator: "telegram-webhook",
    principalType: "user",
    attributes: {
      chat_type: "private",
      chat_id: "41",
      message_thread_id: thread,
      message_id: message,
    },
  });
  const ctx = (p: object, id = "worker") =>
    ({
      session: { id, turn: { id: "t" }, auth: { initiator: p, current: p } },
    }) as unknown as ToolContext;
  const receipt = await helperExecute(
    { action: "start", task: "file", may: "send requested report" },
    ctx(origin("82"), "chat"),
    { now: 1000, tick: () => Promise.resolve() },
  );
  const id = receipt.slice(0, 8);
  const added = await s.claimHelper(id, { ownerStartedAt: 1001 }, 1001);
  assert.ok(added?.run);
  assert.equal(added.chat.receiver?.botId, "123");
  await s.recordHelperSession(id, 1001, "worker");
  const p = {
    authenticator: "iva-bearer",
    principalType: "service",
    attributes: { iva_turn: "helper", iva_helper: id },
  };
  const input = { path: "attachments/2026-09-24/report.pdf" };
  await routePrivateTopic(
    {
      update_id: 300,
      message: {
        message_id: 300,
        chat: { type: "private", id: 41 },
        from: { is_bot: false, id: 41 },
        message_thread_id: 82,
        forum_topic_edited: { name: "New name" },
      },
    },
    { isPrimary: true, botId: "123" },
  );
  assert.equal((await run(input, ctx(p, "wrong"))).ok, false);
  assert.equal(
    (await run(input, ctx({ ...p, attributes: { iva_turn: "helper" } }))).ok,
    false,
  );
  const token = process.env.TELEGRAM_BOT_TOKEN!;
  process.env.TELEGRAM_BOT_TOKEN = "456:other";
  try {
    assert.equal((await run(input, ctx(p))).ok, false);
  } finally {
    process.env.TELEGRAM_BOT_TOKEN = token;
  }
  assert.equal(calls.length, 0);
  const delivered = await Promise.all([run(input, ctx(p)), run(input, ctx(p))]);
  assert.equal(delivered.filter((x) => x.ok).length, 1);
  assert.equal(calls.length, 1);
  await s.finalizeHelper(
    id,
    { kind: "running", firedAt: 1001 },
    {
      outcome: "done",
      summary: "Report",
      reason: null,
      model: null,
      steps: 1,
      tokens: 1,
    },
    1101,
  );
  const wake = String(2 ** 52 + parseInt(id.slice(2), 16));
  const target = ctx(origin("82", wake), "result");
  const envelope = await helperExecute({ action: "outcome", id }, target);
  assert.match(envelope, /"files":\[501\]/u);
  assert.equal((await run(input, target)).ok, false);
  const other = { path: join(vault, "extra.txt") };
  writeFileSync(other.path, "second file");
  assert.equal((await run(other, ctx(origin("83", wake)))).ok, false);
  assert.equal((await run(other, ctx(p))).ok, false);
  assert.equal(calls.length, 1);
  assert.equal((await run(other, target)).ok, false);
  assert.equal((await run(other, target)).ok, false);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.form.get("chat_id"), "41");
    assert.equal(call.form.get("message_thread_id"), "82");
    assert.equal(call.url, `${API}sendDocument`);
  }
  await s.mutateHelpers((state) => {
    s.deliveryFor(state, added).attempted = true;
    return { save: true, value: undefined };
  });
  const readAgain = async (sid: string) => {
    const owner = ctx(origin("82"), sid);
    const outcome = await helperExecute({ action: "outcome", id }, owner);
    assert.match(outcome, /"files":\[501,"unconfirmed"\]/u);
    assert.equal((await run(input, owner)).ok, false);
    assert.equal((await run(other, owner)).ok, false);
  };
  await readAgain("unconfirmed");
  await s.markHelperDelivered(id, added.chat, 1200);
  await readAgain("delivered");
  assert.equal((await run(input, target)).ok, false);
  assert.equal(calls.length, 2);
  // New owner request without an outcome read is not a replay.
  assert.equal((await run(input, ctx(origin("82", "200"), "new"))).ok, true);
  assert.equal(calls.length, 3);
});

void test("a fired task's file uses its stored topic, never a different firing or digest", async (t) => {
  process.env.ASSISTANT_DATA_DIR = tempDir("iva-task-file-");
  withChatEnv(t, { allowed: "41", digest: "91" });
  const s = await import("../agent/lib/reminder-store.ts");
  const id = "r-123abc";
  await s.add({
    id,
    text: "synthetic report",
    content: "task",
    schedule: { kind: "at", atMs: 1000 },
    chat: { id: "41", threadId: "82" },
  });
  const [row] = await s.fireDue(1200, 1);
  const calls = stubFetch(t);
  const send = (at: number) => {
    const p = {
      authenticator: "iva-bearer",
      principalType: "service",
      attributes: {
        iva_turn: "reminder",
        iva_reminder_id: id,
        iva_fired_at: String(at),
      },
    };
    return run({ path: "attachments/2026-09-24/report.pdf" }, {
      session: { auth: { initiator: p, current: p } },
    } as unknown as ToolContext);
  };
  assert.equal((await send(999)).ok, false);
  assert.equal((await send(row.firedAt!)).ok, true);
  assert.equal((await send(row.firedAt!)).ok, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].form.get("chat_id"), "41");
  assert.equal(calls[0].form.get("message_thread_id"), "82");
});

void test("a background reminder without an identity cannot fall through to a private file transfer", async () => {
  const { backgroundFile } = await import("../agent/lib/helper-file.ts");
  const { readAllowed } = await import("../agent/lib/outbound-file.ts");
  const reminder = {
    authenticator: "iva-bearer",
    attributes: { iva_turn: "reminder" },
  };
  const ctx = {
    session: { auth: { current: reminder, initiator: reminder } },
  } as unknown as ToolContext;
  await assert.rejects(backgroundFile(ctx), /Не отправляй/u);
  const file = await readAllowed("attachments/2026-09-24/nope.pdf", 1024);
  assert.ok("ok" in file && !file.ok && !file.error.includes("nope.pdf"));
});
