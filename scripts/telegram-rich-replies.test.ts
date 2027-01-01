// TELEGRAM_RICH_REPLIES: auto (прежнее поведение) | never (ответы в текущем чате
// всегда HTML/plain). Здесь оба пути и отказ старта на кривом значении.
/* eslint-disable @typescript-eslint/require-await -- двойник хендла повторяет асинхронную границу eve. */
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  TelegramSendError,
  type TelegramApiResponse,
  type TelegramHandle,
} from "eve/channels/telegram";
import { freePort } from "./lib/eve-app.ts";
import { listAgentWakes } from "../agent/lib/agent-wake.ts";
import { sendThroughOutbox } from "../agent/lib/outbox.ts";
import { richRepliesMode } from "../agent/lib/telegram-rich-replies.ts";

const vault = mkdtempSync(join(tmpdir(), "iva-rich-replies-"));
const dataDir = mkdtempSync(join(tmpdir(), "iva-rich-replies-data-"));
process.env.ASSISTANT_DATA_DIR = dataDir;
process.env.ASSISTANT_VAULT_DIR = vault;
process.env.TELEGRAM_ALLOWED_USER_IDS = "9";
process.env.TELEGRAM_BOT_TOKEN = `424242:${randomUUID()}`;
process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = `webhook-${randomUUID()}`;
process.env.TELEGRAM_BOT_USERNAME = "my_bot";
process.env.AGENT_LANGUAGE = "en";
// Проводка канала проверяется в режиме auto: так литерал вместо константы на вызове
// виден сразу, а сам режим живёт в одном месте файла.
process.env.TELEGRAM_RICH_REPLIES = "auto";

after(() => {
  rmSync(vault, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

// Разметка rich-конструкции: таблица уходит rich-сообщением, когда шов её видит.
const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";

type SentBody = {
  readonly disable_notification?: boolean;
  readonly parse_mode?: string;
  readonly text?: string;
};
type ApiCall =
  | {
      readonly kind: "request";
      readonly method: string;
      readonly body: unknown;
    }
  | { readonly kind: "post"; readonly body: SentBody };

// Спецификатор в переменной — как в scripts/telegram-reply-context.test.ts. Канал один
// на файл: константа режима вычисляется при импорте, и вторая копия с другим query
// получила бы то же значение.
const telegramModule = "../agent/channels/telegram.ts?rich-replies-test";
const loadChannel = () =>
  import(telegramModule) as Promise<
    typeof import("../agent/channels/telegram.ts")
  >;

// Хендл eve, каким его видит канал: ответ модели приходит событием message.completed,
// и только этот путь проверяет, что режим доехал до транспорта вместе с констант
// (agent/channels/telegram.ts).
type WiringAdapter = {
  state: Record<string, unknown>;
  createAdapterContext: (base: {
    ctx: unknown;
    session: unknown;
    state: Record<string, unknown>;
  }) => unknown;
  "message.completed": (
    data: Record<string, unknown>,
    context: unknown,
  ) => Promise<void>;
};

type WiringCall = { readonly method: string; readonly body: unknown };

// Двойник Bot API: записываем все попытки, даже если соединение не установлено.
function installBotApiDouble(
  calls: WiringCall[],
  failure: () => "reset" | "refused" | undefined,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
    const requestUrl = String(url);
    const method = new URL(requestUrl).pathname.split("/").at(-1) ?? "";
    calls.push({
      method,
      body: init.body
        ? JSON.parse(
            // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
            String(init.body),
          )
        : undefined,
    });
    const fault = failure();
    if (fault === "refused")
      return original(`http://127.0.0.1:${await freePort()}/`);
    if (fault === "reset")
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), {
          code: "ECONNRESET",
        }),
      });
    const sent = calls.at(-1)?.body as {
      chat_id: string;
      message_thread_id?: number;
    };
    return Response.json({
      ok: true,
      result: {
        message_id: calls.length,
        chat: { id: Number(sent.chat_id), type: "private" },
        message_thread_id: sent.message_thread_id,
        from: { id: 424242, is_bot: true },
      },
    });
  };
  return () => {
    globalThis.fetch = original;
  };
}

// Двойник хендла eve: помнит вызовы Bot API, отвечает успехом.
function telegramDouble() {
  const raw = {
    ok: true,
    result: { message_id: 1, chat: { id: 1, type: "private" } },
  };
  const calls: ApiCall[] = [];
  const tg: Pick<
    TelegramHandle,
    "chatId" | "messageThreadId" | "request" | "post"
  > = {
    chatId: "1",
    messageThreadId: undefined,
    request: async (method, body): Promise<TelegramApiResponse> => {
      calls.push({ kind: "request", method, body });
      return { ok: true, status: 200, body: raw };
    },
    post: async (body) => {
      calls.push({
        kind: "post",
        body: typeof body === "string" ? { text: body } : { ...body },
      });
      return { id: "1", raw };
    },
  };
  return { calls, tg };
}

const callLine = (call: ApiCall) =>
  call.kind === "request"
    ? `request:${call.method}`
    : `post:${String(call.body.parse_mode ?? "")}`;

void test("richRepliesMode: auto по умолчанию, never по значению, мусор — ошибка с именем переменной", () => {
  assert.equal(richRepliesMode(undefined), "auto");
  assert.equal(richRepliesMode("auto"), "auto");
  assert.equal(richRepliesMode("never"), "never");

  for (const raw of ["", " ", "Never", "NEVER", "always", "false", "0"]) {
    assert.throws(
      () => richRepliesMode(raw),
      (error: Error) =>
        error.message.includes("TELEGRAM_RICH_REPLIES") &&
        error.message.includes(JSON.stringify(raw)),
      `richRepliesMode(${JSON.stringify(raw)}) обязан отказывать`,
    );
  }
});

void test("кривое TELEGRAM_RICH_REPLIES валит старт", () => {
  const run = (value: string) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "./scripts/lib/ts-esm-hooks.ts",
        "--input-type=module",
        "--eval",
        'import("./agent/lib/telegram-rich-replies.ts")',
      ],
      {
        cwd: join(import.meta.dirname, ".."),
        encoding: "utf8",
        env: { ...process.env, TELEGRAM_RICH_REPLIES: value },
      },
    );

  const broken = run("always");
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /TELEGRAM_RICH_REPLIES/);

  // Контроль: значение из списка импортируется молча — иначе тест держит ноль.
  const allowed = run("never");
  assert.equal(allowed.status, 0, allowed.stderr);
});

void test("never: таблица уходит HTML, auto: rich", async () => {
  const { outboxTransport } = await loadChannel();

  const off = telegramDouble();
  const plainPath = outboxTransport(off.tg, "never");
  const offResult = await sendThroughOutbox(TABLE, plainPath);
  assert.equal(offResult.ok, true);
  assert.equal(offResult.delivered, 1);
  assert.equal(
    off.calls.filter((call) => call.kind === "request").length,
    0,
    "never не должен звать sendRichMessage",
  );
  assert.equal(
    off.calls.filter((call) => call.kind === "post").length,
    1,
    "never шлёт ровно один post",
  );
  assert.deepEqual(off.calls.map(callLine), ["post:HTML"]);

  // Кнопка живёт только в rich-сообщении (ADR-0015): при never ответ с <tg-button>
  // всё равно уходит sendRichMessage, иначе тег доехал бы текстом.
  const buttons = telegramDouble();
  const buttonResult = await sendThroughOutbox(
    'Поставил.\n\n<tg-button type="callback_data" data="Отмени">Отменить</tg-button> — сниму напоминание.',
    outboxTransport(buttons.tg, "never"),
  );
  assert.equal(buttonResult.ok, true);
  assert.equal(
    buttons.calls.filter((call) => call.kind === "post").length,
    0,
    "кнопка при never не должна идти HTML-путём",
  );

  const on = telegramDouble();
  const richPath = outboxTransport(on.tg, "auto");
  const onResult = await sendThroughOutbox(TABLE, richPath);
  assert.equal(onResult.ok, true);
  assert.equal(onResult.delivered, 1);
  assert.equal(
    on.calls.filter((call) => call.kind === "post").length,
    0,
    "auto не должен идти HTML-путём",
  );
  assert.equal(
    on.calls.filter((call) => call.kind === "request").length,
    1,
    "auto шлёт ровно один sendRichMessage",
  );
  assert.deepEqual(on.calls.map(callLine), ["request:sendRichMessage"]);
});

void test("тихий режим сохраняется на rich, HTML и plain-фолбэке", async () => {
  const { outboxTransport } = await loadChannel();
  const rich = telegramDouble();
  await sendThroughOutbox(TABLE, outboxTransport(rich.tg, "auto", true));
  assert.equal(rich.calls[0].kind, "request");
  assert.equal(
    (rich.calls[0].body as { disable_notification?: boolean })
      .disable_notification,
    true,
  );

  const html = telegramDouble();
  await sendThroughOutbox(
    "обычный ответ",
    outboxTransport(html.tg, "never", true),
  );
  assert.equal(html.calls[0].kind, "post");
  assert.equal(html.calls[0].body.disable_notification, true);

  const fallback = telegramDouble();
  let first = true;
  const tg = {
    ...fallback.tg,
    post: async (body: Parameters<typeof fallback.tg.post>[0]) => {
      const result = await fallback.tg.post(body);
      if (first) {
        first = false;
        throw new TelegramSendError({
          ok: false,
          status: 400,
          body: { ok: false, description: "HTML rejected" },
        });
      }
      return result;
    },
  };
  const delivered = await sendThroughOutbox(
    "обычный ответ",
    outboxTransport(tg, "never", true),
  );
  assert.equal(delivered.ok, true);
  assert.deepEqual(
    fallback.calls.map((call) =>
      call.kind === "post" ? call.body.disable_notification : undefined,
    ),
    [true, true],
  );
});

async function replyContext(
  chatId: string,
  sessionId: string,
  thread: number | null = 82,
) {
  process.env.TELEGRAM_ALLOWED_USER_IDS = chatId;
  const { bind, edit } = await import("../agent/lib/private-topic-book.ts");
  await edit({ botId: "424242", chatId }, (book) => bind(book, 123, thread));
  const principal = {
    authenticator: "telegram-webhook",
    principalId: `telegram:${chatId}`,
    principalType: "user" as const,
    issuer: "telegram",
    attributes: {
      chat_id: chatId,
      chat_type: "private",
      message_id: "123",
      user_id: chatId,
      iva_receiver_bot: "424242",
      ...(thread ? { message_thread_id: String(thread) } : {}),
    },
  };
  const auth = { current: principal, initiator: principal };
  const channel = (await loadChannel()).default;
  const adapter = (channel as unknown as { adapter: WiringAdapter }).adapter;
  const [{ ContextContainer, contextStorage }, { SessionKey }] =
    await Promise.all([import("eve/core/context"), import("eve/core/context")]);

  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth,
    sessionId,
    turn: { id: "turn_0", sequence: 0 },
  });
  const context = adapter.createAdapterContext({
    ctx,
    session: {
      id: sessionId,
      auth,
      continuation: {
        token: `telegram:${chatId}:${thread ?? ""}:`,
        rekey() {},
      },
    },
    state: {
      ...adapter.state,
      chatId,
      chatType: "private",
      messageThreadId: thread,
    },
  });

  return { adapter, contextStorage, ctx, context };
}

void test("канал: rich в режиме auto, а неизвестная доставка будит агента без сообщения в чат", async (t) => {
  const calls: WiringCall[] = [];
  let loseResponse = false;
  t.after(
    installBotApiDouble(calls, () => (loseResponse ? "reset" : undefined)),
  );
  const { adapter, contextStorage, ctx, context } = await replyContext(
    "77",
    "rich-replies-wiring",
  );

  // Таблица — та же разметка, что в тестах шва: режим решает только проводка.
  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      {
        finishReason: "stop",
        message: TABLE,
        sequence: 1,
        stepIndex: 0,
        turnId: "turn_rich",
      },
      context,
    ),
  );

  const rendered = JSON.stringify(calls);
  assert.equal(
    calls.filter((call) => call.method === "sendRichMessage").length,
    1,
    `auto должен отдать таблицу одним sendRichMessage: ${rendered}`,
  );
  assert.equal(
    calls.filter((call) => call.method === "sendMessage").length,
    0,
    `auto не должен идти HTML-путём: ${rendered}`,
  );
  assert.equal(
    (calls[0].body as { disable_notification?: boolean }).disable_notification,
    undefined,
  );

  const beforeQuiet = calls.length;
  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      {
        finishReason: "stop",
        message: "Проверяю.\n<!-- iva:none -->\nДля журнала",
        sequence: 2,
        stepIndex: 0,
        turnId: "turn_none",
      },
      context,
    ),
  );
  assert.equal(calls.length, beforeQuiet);

  for (const [message, method] of [
    [`Проверяю.\n<!-- iva:silent -->\n${TABLE}`, "sendRichMessage"],
    [`<!-- iva:silent -->\n${TABLE}`, "sendRichMessage"],
    ["<!-- iva:silent -->\nОбычный ответ", "sendMessage"],
  ]) {
    const beforeSilent = calls.length;
    await contextStorage.run(ctx, () =>
      adapter["message.completed"](
        {
          finishReason: "stop",
          message,
          sequence: 2,
          stepIndex: 0,
          turnId: "turn_silent",
        },
        context,
      ),
    );
    assert.equal(calls.length, beforeSilent + 1);
    const sent = calls.at(-1);
    assert.equal(sent?.method, method);
    assert.equal(
      (sent?.body as { disable_notification?: boolean }).disable_notification,
      true,
    );
    assert.doesNotMatch(JSON.stringify(sent?.body), /iva:silent|Проверяю/u);
  }

  const beforeReset = calls.length;
  loseResponse = true;
  t.mock.method(console, "error", () => {});
  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      {
        finishReason: "stop",
        message: TABLE,
        sequence: 3,
        stepIndex: 0,
        turnId: "turn_reset",
      },
      context,
    ),
  );
  assert.deepEqual(
    calls.slice(beforeReset).map((call) => call.method),
    ["sendRichMessage"],
  );
  const wakes = listAgentWakes(dataDir).filter(
    (row) => row.source === "outbox",
  );
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].where, /rich-replies-wiring, turn turn_reset/u);
  assert.match(wakes[0].reason, /delivery outcome unknown:.*ECONNRESET/u);
  assert.match(wakes[0].done ?? "", /Do not resend/u);
});

void test("канал: ECONNREFUSED для rich, HTML и plain будит агента один раз без ошибки в чат", async (t) => {
  const calls: WiringCall[] = [];
  t.after(installBotApiDouble(calls, () => "refused"));
  t.mock.method(console, "error", () => {});
  const { adapter, contextStorage, ctx, context } = await replyContext(
    "78",
    "all-refused",
  );
  const message = 'до <tg-emoji emoji-id="123">💡</tg-emoji> после';
  const before = listAgentWakes(dataDir).length;

  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      {
        finishReason: "stop",
        message,
        sequence: 1,
        stepIndex: 0,
        turnId: "turn_refused",
      },
      context,
    ),
  );

  assert.deepEqual(
    calls.map(({ method }) => method),
    ["sendRichMessage", "sendMessage", "sendMessage"],
  );
  assert.equal(
    (calls[0].body as { rich_message: { markdown: string } }).rich_message
      .markdown,
    message,
  );
  assert.deepEqual(
    calls.slice(1).map(({ body }) => {
      const { parse_mode, text } = body as SentBody;
      return [parse_mode, text];
    }),
    [
      ["HTML", "до 💡 после"],
      [undefined, "до 💡 после"],
    ],
  );
  const wakes = listAgentWakes(dataDir);
  assert.equal(wakes.length, before + 1);
  const wake = wakes.find((row) =>
    row.where.includes("all-refused, turn turn_refused"),
  );
  assert.ok(wake);
  assert.equal(wake.source, "outbox");
  assert.match(wake.reason, /plain.*ECONNREFUSED/u);
  assert.match(wake.done ?? "", /not delivered/u);
});

void test("канал: частичный отказ доставки будит агента один раз без ошибки в чат", async (t) => {
  const calls: WiringCall[] = [];
  t.after(
    installBotApiDouble(calls, () =>
      calls.length > 1 ? "refused" : undefined,
    ),
  );
  t.mock.method(console, "error", () => {});
  const { adapter, contextStorage, ctx, context } = await replyContext(
    "79",
    "partially-refused",
  );
  const first = "Первая часть. ".repeat(200).trimEnd();
  const second = "Вторая часть. ".repeat(200).trimEnd();
  const before = listAgentWakes(dataDir).length;

  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      {
        finishReason: "stop",
        message: `${first}\n\n${second}`,
        sequence: 1,
        stepIndex: 0,
        turnId: "turn_partial",
      },
      context,
    ),
  );

  assert.deepEqual(
    calls.map(({ method, body }) => {
      const { parse_mode, text } = body as SentBody;
      return [method, parse_mode, text];
    }),
    [
      ["sendMessage", "HTML", first],
      ["sendMessage", "HTML", second],
      ["sendMessage", undefined, second],
    ],
  );
  const wakes = listAgentWakes(dataDir);
  assert.equal(
    wakes.length,
    before + 1,
    "частичный отказ должен разбудить агента ровно один раз",
  );
  const wake = wakes.find((row) =>
    row.where.includes("partially-refused, turn turn_partial"),
  );
  assert.ok(wake);
  assert.equal(wake.source, "outbox");
  assert.equal(wake.recovery?.mode, "audit");
  assert.deepEqual(wake.telegramOrigin, {
    chatId: "79",
    threadId: 82,
    botId: "424242",
    isPrimary: true,
  });
  assert.match(wake.reason, /plain.*ECONNREFUSED/u);
  assert.doesNotMatch(wake.reason, /delivery outcome unknown/u);
  assert.match(
    wake.done ?? "",
    /1 message\(s\) confirmed.*only partially delivered/u,
  );
});

// Telegram на проводе: callback_data длиннее 64 байт UTF-8 роняет всё rich-сообщение
// ответом 400 BUTTON_DATA_INVALID (c1, 06.10.2026).
function installStrictBotApi(calls: WiringCall[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
    const method = new URL(String(url)).pathname.split("/").at(-1) ?? "";
    const body: unknown = init.body
      ? JSON.parse(
          // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
          String(init.body),
        )
      : undefined;
    calls.push({ method, body });
    const markdown =
      (body as { rich_message?: { markdown?: string } } | undefined)
        ?.rich_message?.markdown ?? "";
    const tooLong = [...markdown.matchAll(/\sdata="([^"]*)"/gu)].some(
      (match) => Buffer.byteLength(match[1]) > 64,
    );
    return tooLong
      ? Response.json(
          {
            ok: false,
            error_code: 400,
            description: "Bad Request: BUTTON_DATA_INVALID",
          },
          { status: 400 },
        )
      : Response.json({
          ok: true,
          result: { message_id: 1, chat: { id: 77, type: "private" } },
        });
  };
  return () => {
    globalThis.fetch = original;
  };
}

const LONG_DATA = "Задачи: закрыть тесты, привычки без срока";

void test("провод: кнопка с data в 75 байт уходит одним sendRichMessage, data укорочен до 64", async (t) => {
  t.mock.method(console, "error", () => {});
  const calls: WiringCall[] = [];
  t.after(installStrictBotApi(calls));
  const { outboxTransport } = await loadChannel();
  const tg: Pick<
    TelegramHandle,
    "chatId" | "messageThreadId" | "request" | "post"
  > = {
    chatId: "77",
    messageThreadId: undefined,
    request: async (method, body) => {
      const response = await fetch(`https://api.telegram.org/botX/${method}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return {
        ok: response.ok,
        status: response.status,
        body: await response.json(),
      };
    },
    post: async (body) => {
      await fetch("https://api.telegram.org/botX/sendMessage", {
        method: "POST",
        body: JSON.stringify(typeof body === "string" ? { text: body } : body),
      });
      return { id: "1", raw: {} };
    },
  };

  const result = await sendThroughOutbox(
    `Готово.\n\n<tg-button type="callback_data" data="${LONG_DATA}">Закрыть</tg-button> — закрою оба.`,
    outboxTransport(tg, "auto"),
  );

  assert.equal(result.ok, true);
  assert.equal(result.fellBack, false);
  assert.equal(result.error, "");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["sendRichMessage"],
  );
  const markdown = (calls[0].body as { rich_message: { markdown: string } })
    .rich_message.markdown;
  const data = /\sdata="([^"]*)"/u.exec(markdown)?.[1] ?? "";
  assert.ok(Buffer.byteLength(data) <= 64, data);
  assert.ok(LONG_DATA.startsWith(data));
  assert.match(markdown, />Закрыть<\/tg-button> — закрою оба\./u);
});

void test("General and named topic confirmations do not substitute for each other", async () => {
  const { outboxTransport } = await loadChannel();
  for (const thread of [undefined, 82]) {
    for (const text of ["plain", TABLE]) {
      const { tg, calls } = telegramDouble();
      const raw = {
        ok: true,
        result: {
          chat: { id: 1, type: "private" },
          message_id: 7,
          message_thread_id: thread ? 1 : 82,
        },
      };
      const transport = outboxTransport(
        {
          ...tg,
          messageThreadId: thread,
          post: async (body) => ({ ...(await tg.post(body)), raw }),
          request: async (method, body) => ({
            ...(await tg.request(method, body)),
            body: raw,
          }),
        },
        "auto",
      );
      const result = await sendThroughOutbox(text, transport);
      assert.equal(result.ok, false);
      assert.equal(result.fellBack, false);
      assert.equal(calls.length, 1);
    }
  }
});

void test("lost acknowledgement stops delivery without sending a second rendering", async () => {
  const { outboxTransport } = await loadChannel();
  for (const text of ["first", TABLE]) {
    const { tg, calls } = telegramDouble();
    const result = await sendThroughOutbox(
      text,
      outboxTransport(
        {
          ...tg,
          post: async (body) => {
            await tg.post(body);
            throw new Error("lost ack");
          },
          request: async (method, body) => {
            await tg.request(method, body);
            throw new Error("lost ack");
          },
        },
        "auto",
      ),
    );
    assert.equal(result.ok, false);
    assert.equal(result.fellBack, false);
    assert.equal(calls.length, 1);
  }
});

void test("отказ Telegram по кнопкам: причина и fellBack доходят до результата шва", async (t) => {
  t.mock.method(console, "error", () => {});
  const { outboxTransport } = await loadChannel();
  const refused = telegramDouble();
  const tg = {
    ...refused.tg,
    request: async (
      ...call: Parameters<typeof refused.tg.request>
    ): Promise<TelegramApiResponse> => {
      await refused.tg.request(...call);
      return {
        ok: false,
        status: 400,
        body: { ok: false, description: "Bad Request: BUTTON_URL_INVALID" },
      };
    },
  };

  const result = await sendThroughOutbox(
    'Ссылка: <tg-button type="url" url="javascript:x">Открыть</tg-button>',
    outboxTransport(tg, "auto"),
  );

  assert.equal(result.ok, true);
  assert.equal(result.fellBack, true);
  assert.equal(
    result.error,
    "buttons dropped: sendRichMessage 400: Bad Request: BUTTON_URL_INVALID",
  );
  assert.deepEqual(refused.calls.map(callLine), [
    "request:sendRichMessage",
    "post:HTML",
  ]);
});

void test("no fallback for HTTP success without a valid Bot API receipt, or for a proxy error", async () => {
  const { outboxTransport } = await loadChannel();
  for (const [status, body] of [
    [200, { ok: false }],
    [400, "proxy"],
    [408, { ok: false }],
    [503, { ok: false }],
  ] as const) {
    const { tg, calls } = telegramDouble();
    const result = await sendThroughOutbox(
      "a".repeat(5000),
      outboxTransport(
        {
          ...tg,
          post: async (data) => {
            await tg.post(data);
            throw new TelegramSendError({ status, ok: status === 200, body });
          },
        },
        "auto",
      ),
    );
    assert.equal(result.outcomeUnknown, true);
    assert.equal(calls.length, 1);
    assert.equal(result.delivered, 0);
  }
});
void test("a real failure in General does not generate an outbox wake", async (t) => {
  const calls: WiringCall[] = [];
  t.after(installBotApiDouble(calls, () => "reset"));
  const before = listAgentWakes(dataDir).length;
  const { adapter, contextStorage, ctx, context } = await replyContext(
    "81",
    "general",
    null,
  );
  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      {
        finishReason: "stop",
        message: TABLE,
        sequence: 1,
        stepIndex: 0,
        turnId: "turn_root",
      },
      context,
    ),
  );
  assert.equal(calls.length, 1);
  assert.equal(listAgentWakes(dataDir).length, before);
});

void test("outbox scope and recovery never accept General, an alias or a secondary bot", async () => {
  const { outboxKey, validRecovery } =
    await import("../agent/lib/telegram-recovery.ts");
  const origin = { botId: "66", chatId: "42", threadId: 82, isPrimary: true };
  const data = { origin, message: 200, mode: "reply" as const };
  assert.ok(validRecovery(data));
  assert.equal(outboxKey(data), "outbox:66:42:82");
  for (const candidate of [
    { threadId: null },
    { threadId: 1 },
    { threadId: "82" },
    { isPrimary: false },
    { chatId: "042" },
    { botId: "066" },
  ])
    assert.equal(
      validRecovery({ ...data, origin: { ...origin, ...candidate } }),
      false,
    );
});
