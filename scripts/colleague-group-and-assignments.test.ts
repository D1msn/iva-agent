/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// TLA+ conformance: specs/GroupAndAssignments.tla (AtMostOneOwnerNotice, DoneAssignmentNotifiedOwner)
// Интеграционные тесты T911 (шаг 4/6: общая группа и поручения между ботами):
//   п.2 — в группе без @ каждый бот сам решает ответить или промолчать (`<!-- iva:none -->`
//         без отправки сообщения; лимита и счётчика кругов ботов нет);
//   п.3 — поручение одного бота другому идёт личным сообщением бота (Bot API DM),
//         видимая строка о поручении уходит владельцу в чат коллеги (на заглушке Bot API),
//         повтор после обрыва не дублирует ход и строку владельцу;
//   п.4 — боты, добавленные владельцем в группу, принимают её сообщения (и не пересекаются
//         по времени благодаря сериализации очереди группы).
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, afterEach } from "node:test";
import type { RouteHandlerArgs, Session } from "eve/channels";
import type { TelegramChannelState } from "eve/channels/telegram";
import {
  parseBotScopedKey,
  TELEGRAM_BOT_ID_HEADER,
  TELEGRAM_PEER_BOT_FROM_FIELD,
  type TelegramBotConfig,
} from "../packages/telegram-bots/index.ts";
import { telegramAddressFromChatKey } from "./lib/telegram-reset.ts";

const root = mkdtempSync(join(tmpdir(), "iva-t911-group-assign-"));
const dataPath = join(root, "data");
const vaultPath = join(root, "vault");
mkdirSync(dataPath, { recursive: true });
mkdirSync(vaultPath, { recursive: true });

const IVA_BOT_ID = "111111111";
const IVA_TOKEN = `${IVA_BOT_ID}:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
const CRITIC_BOT_ID = "222222222";
const CRITIC_TOKEN = `${CRITIC_BOT_ID}:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;
const CODER_BOT_ID = "333333333";
const CODER_TOKEN = `${CODER_BOT_ID}:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC`;
const OWNER_ID = 42;
const WEBHOOK_SECRET = "t911-webhook-secret";

// Локальная заглушка Telegram Bot API: фиксирует каждый вызов с токеном бота, методом и телом.
interface StubBotApiCall {
  readonly token: string;
  readonly method: string;
  readonly body: Record<string, unknown>;
}
interface StubBotApiControlResult {
  readonly status?: number;
  readonly payload?: Record<string, unknown>;
}
type StubBotApiControl = (
  call: StubBotApiCall,
) => StubBotApiControlResult | null | Promise<StubBotApiControlResult | null>;
const botApiCalls: StubBotApiCall[] = [];
let botApiControl: StubBotApiControl | null = null;
let stubMessageId = 500;

const botApiServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk: Buffer) => {
    raw += chunk.toString("utf8");
  });
  req.on("end", () => {
    void (async () => {
      const match = /^\/bot([^/]+)\/([A-Za-z0-9_]+)$/u.exec(req.url ?? "");
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      if (!match) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, description: "not found" }));
        return;
      }
      const call = { token: match[1], method: match[2], body };
      botApiCalls.push(call);
      let controlled: StubBotApiControlResult | null;
      try {
        controlled = (await botApiControl?.(call)) ?? null;
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            description: error instanceof Error ? error.message : String(error),
          }),
        );
        return;
      }
      stubMessageId += 1;
      res.writeHead(controlled?.status ?? 200, {
        "content-type": "application/json",
      });
      res.end(
        JSON.stringify(
          controlled?.payload ?? {
            ok: true,
            result: {
              message_id: stubMessageId,
              chat: {
                id: body.chat_id ?? OWNER_ID,
                type: Number(body.chat_id) < 0 ? "supergroup" : "private",
              },
              text: body.text ?? "",
            },
          },
        ),
      );
    })();
  });
});
await new Promise<void>((resolve) =>
  botApiServer.listen(0, "127.0.0.1", resolve),
);
botApiServer.unref();
const botApiPort = (botApiServer.address() as AddressInfo).port;
const botApiBaseUrl = `http://127.0.0.1:${botApiPort}`;
// A typing tick is fire-and-forget. Keep the current stub and its call log
// until requests already sent by this test have reached the HTTP server.
const pendingBotCalls = new Set<Promise<Response>>();
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = originalFetch(input, init);
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith(`${botApiBaseUrl}/bot`)) return request;
  pendingBotCalls.add(request);
  return request.finally(() => pendingBotCalls.delete(request));
};
after(() => {
  globalThis.fetch = originalFetch;
  botApiServer.close();
});
afterEach(async () => {
  // Some fixtures stop at acceptance, without the turn.started event that
  // normally takes over the chat and closes its periodic typing stream.
  for (const { chatKey, status } of listChatStatuses()) {
    if (status.status !== "running" || status.sessionId !== undefined) continue;
    const { botId, key } = parseBotScopedKey(chatKey);
    const address = telegramAddressFromChatKey(key);
    assert.ok(address);
    closeTelegramAcceptedTyping(
      {
        ...address,
        botId,
        request: () => assert.fail("unexpected cleanup request"),
      },
      status.ingressId,
    );
    setChatStatus(chatKey, {
      status: "idle",
      ...TURN_FIELDS_CLEARED,
      ...QUEUED_STATUS_CLEARED,
    });
  }
  await Promise.all(pendingBotCalls);
  botApiControl = null;
});

process.env.ASSISTANT_DATA_DIR = dataPath;
process.env.ASSISTANT_VAULT_DIR = vaultPath;
process.env.ASSISTANT_TIMEZONE = "UTC";
process.env.AGENT_LANGUAGE = "ru";
process.env.TELEGRAM_ALLOWED_USER_IDS = String(OWNER_ID);
process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = WEBHOOK_SECRET;
process.env.TELEGRAM_BOT_TOKEN = IVA_TOKEN;
process.env.TELEGRAM_BOT_USERNAME = "iva_main_bot";
process.env.TELEGRAM_COLLEAGUE_BOT_TOKENS = [
  `critic_bot=${CRITIC_TOKEN}`,
  `coder_bot=${CODER_TOKEN}`,
].join(",");
process.env.TELEGRAM_API_BASE_URL = botApiBaseUrl;
process.env.TELEGRAM_RICH_REPLIES = "never";
process.env.TELEGRAM_WIDGETS = "never";

process.on("exit", () => {
  botApiServer.close();
  rmSync(root, { recursive: true, force: true });
});

const [
  { withColleague, withColleaguesEnabled },
  { colleagueExecuteAsync },
  { listColleagueAssignments },
  { createTelegramChannel },
  { addTelegramQueueReceipt, TELEGRAM_ACCEPTANCE_ROUTE },
  teamInstructionModule,
  { admitTelegramUpdate, inboxKeyFor, promoteReadyInbox },
  { drainReadyQueueHeads, routeMessageUpdate },
  { emptyQueueDocument, enqueueItem, createQueueItem, removeQueueItems },
  { joinUpdates },
  {
    chatKeyOf,
    getChatStatus,
    listChatStatuses,
    setChatStatus,
    TURN_FIELDS_CLEARED,
    QUEUED_STATUS_CLEARED,
  },
  { closeTelegramAcceptedTyping },
  { ContextContainer, contextStorage },
  { SessionKey },
] = await Promise.all([
  import("#lib/colleagues.ts"),
  import("#lib/colleague-tool.ts"),
  import("#lib/colleague-assignments.ts"),
  import("../agent/channels/telegram.ts"),
  import("#lib/telegram-acceptance.ts"),
  import("../agent/instructions/02-colleague-team.ts"),
  import("./poller/inbox.ts"),
  import("./poller/routing.ts"),
  import("./lib/telegram-queue.ts"),
  import("./lib/telegram-collect.ts"),
  import("#lib/run-status.ts"),
  import("#lib/telegram-draft.ts"),
  import("eve/core/context"),
  import("eve/core/context"),
]);

const settingsFile = join(dataPath, "settings.json");

function writeTeamSettings(enabled: boolean): void {
  const cfg = withColleague(
    withColleague(withColleaguesEnabled({}, enabled), {
      botId: CRITIC_BOT_ID,
      role: "critic",
      provider: "ollama",
      model: "deepseek-v4-pro",
      name: "Критик",
      username: "critic_bot",
    }),
    {
      botId: CODER_BOT_ID,
      role: "programmer",
      provider: "codex",
      model: "gpt-5.5",
      name: "Программист",
      username: "coder_bot",
    },
  );
  writeFileSync(settingsFile, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
}

function makeHarness() {
  const channel = createTelegramChannel({
    api: { apiBaseUrl: botApiBaseUrl },
  });
  const acceptanceRoute = channel.routes.find(
    (route) =>
      route.transport !== "websocket" &&
      route.method === "POST" &&
      route.path === TELEGRAM_ACCEPTANCE_ROUTE,
  );
  assert.ok(acceptanceRoute && acceptanceRoute.transport !== "websocket");

  const sentTurns: Array<{
    readonly address: string;
    readonly message: unknown;
    readonly state: TelegramChannelState | undefined;
    readonly auth: unknown;
    readonly context: readonly string[] | undefined;
  }> = [];
  const sessions = new Map<
    string,
    { id: string; state: TelegramChannelState }
  >();
  let seq = 0;

  const args = {
    attachSession: (id: string) => ({ id }) as Session,
    from: (address: string) => ({
      cancel: () => Promise.resolve({ status: "not-found" as const }),
      clear: () => Promise.resolve({ status: "not-found" as const }),
      compact: () => Promise.resolve({ status: "not-found" as const }),
      reset: () => Promise.resolve({ status: "not-found" as const }),
      respond: () =>
        Promise.resolve({
          id: "resp",
          status: "ignored" as const,
        } as unknown as Session),
      send: (
        message: unknown,
        options?: {
          state?: TelegramChannelState;
          auth?: unknown;
          context?: readonly string[];
        },
      ) => {
        seq += 1;
        const id = `sess_${seq}`;
        const state = options?.state as TelegramChannelState;
        sessions.set(address, { id, state });
        sentTurns.push({
          address,
          message,
          state,
          auth: options?.auth,
          context: options?.context,
        });
        return Promise.resolve({ id } as Session);
      },
    }),
    resolveSession: (address: string) => {
      const found = sessions.get(address);
      if (!found) return Promise.resolve(undefined);
      return Promise.resolve({
        id: found.id,
        respond: () =>
          Promise.resolve({
            status: "accepted" as const,
            sessionId: found.id,
          }),
      });
    },
    waitUntil: () => undefined,
  } as unknown as RouteHandlerArgs<TelegramChannelState>;

  const compiledAdapter = (
    channel as unknown as {
      adapter: {
        createAdapterContext: (base: {
          state: TelegramChannelState;
          session: {
            id: string;
            continuation: { token: string; rekey: (t: string) => void };
          };
          ctx: Record<string, unknown>;
        }) => {
          state: TelegramChannelState;
          telegram: unknown;
          session: unknown;
        };
        "turn.started": (
          data: { turnId: string },
          adapterCtx: unknown,
        ) => Promise<void>;
        "message.completed": (
          data: {
            turnId: string;
            stepIndex?: number;
            finishReason: string;
            message: string;
          },
          adapterCtx: unknown,
        ) => Promise<void>;
        "turn.completed": (
          data: { turnId: string },
          adapterCtx: unknown,
        ) => Promise<void>;
      };
    }
  ).adapter;

  async function postUpdate(
    update: Record<string, unknown>,
    botId?: string,
  ): Promise<Response> {
    assert.ok(acceptanceRoute && acceptanceRoute.transport !== "websocket");
    const res = await acceptanceRoute.handler(
      new Request(`http://localhost${TELEGRAM_ACCEPTANCE_ROUTE}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
          ...(botId ? { [TELEGRAM_BOT_ID_HEADER]: botId } : {}),
        },
        body: JSON.stringify(update),
      }),
      args,
    );
    return res;
  }

  async function completeTurn(
    state: TelegramChannelState,
    sessionId: string,
    turnId: string,
    replyText: string,
    options?: {
      readonly onStarted?: () => Promise<void>;
      readonly toolCallProgress?: {
        readonly ageMs: number;
        readonly text: string;
        readonly chatKey: string;
      };
    },
  ): Promise<void> {
    const container = new ContextContainer();
    container.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId,
      turn: { id: turnId, sequence: 0 },
    });
    const session = {
      id: sessionId,
      auth: { current: null, initiator: null },
      continuation: { token: "tok", rekey: () => undefined },
    };
    await contextStorage.run(container, async () => {
      const adapterCtx = compiledAdapter.createAdapterContext({
        state,
        session,
        ctx: container as unknown as Record<string, unknown>,
      });
      await compiledAdapter["turn.started"]({ turnId }, adapterCtx);
      await options?.onStarted?.();
      if (options?.toolCallProgress) {
        setChatStatus(options.toolCallProgress.chatKey, {
          turnAt: Date.now() - options.toolCallProgress.ageMs,
        });
        await compiledAdapter["message.completed"](
          {
            turnId,
            stepIndex: 0,
            finishReason: "tool-calls",
            message: options.toolCallProgress.text,
          },
          adapterCtx,
        );
      }
      await compiledAdapter["message.completed"](
        {
          turnId,
          stepIndex: options?.toolCallProgress ? 1 : 0,
          finishReason: "stop",
          message: replyText,
        },
        adapterCtx,
      );
      await compiledAdapter["turn.completed"]({ turnId }, adapterCtx);
    });
  }

  return { sentTurns, postUpdate, completeTurn };
}

const ivaBot: TelegramBotConfig = {
  botId: IVA_BOT_ID,
  token: IVA_TOKEN,
  username: "iva_main_bot",
  isPrimary: true,
};
const criticBot: TelegramBotConfig = {
  botId: CRITIC_BOT_ID,
  token: CRITIC_TOKEN,
  username: "critic_bot",
  isPrimary: false,
};
const coderBot: TelegramBotConfig = {
  botId: CODER_BOT_ID,
  token: CODER_TOKEN,
  username: "coder_bot",
  isPrimary: false,
};

// --- Пункт 2: в группе без @ каждый бот сам решает, ответить или промолчать; без лимита кругов ---
test("п.2: group without @ lets each bot decide reply vs silence (iva:none sends nothing), with no round limit", async () => {
  writeTeamSettings(true);
  botApiCalls.length = 0;
  const harness = makeHarness();

  const groupMsgFromOwner = {
    message_id: 10,
    date: 1700000000,
    chat: { id: -100777, type: "supergroup", title: "Team Iva" },
    from: { id: OWNER_ID, is_bot: false, username: "owner" },
    text: "Ребята, оцените идею без упоминаний",
  };

  // Both Iva and Critic accept the group message without @mention.
  const ivaResp = await harness.postUpdate({
    update_id: 1001,
    message: groupMsgFromOwner,
  });
  assert.equal(ivaResp.status, 204);
  assert.equal(ivaResp.headers.get("x-iva-telegram-acceptance"), "turn");

  const criticResp = await harness.postUpdate(
    { update_id: 2001, message: groupMsgFromOwner },
    CRITIC_BOT_ID,
  );
  assert.equal(criticResp.status, 204);
  assert.equal(criticResp.headers.get("x-iva-telegram-acceptance"), "turn");
  assert.equal(harness.sentTurns.length, 2);

  // Unaddressed group turns must NOT flash noisy typing indicators before deciding.
  assert.equal(
    botApiCalls.filter((c) => c.method === "sendChatAction").length,
    0,
    "unaddressed group turn should not send typing before deciding",
  );

  // Outcome A: Critic chooses to reply in the group -> sent with Critic's token.
  const criticTurn = harness.sentTurns[1];
  assert.match(criticTurn.context?.join("\n") ?? "", /turn_role: discussion/u);
  await harness.completeTurn(
    criticTurn.state!,
    "sess_critic_g1",
    "turn_critic_g1",
    "Есть узкое место в миграции данных.",
  );
  const criticSends = botApiCalls.filter(
    (c) => c.token === CRITIC_TOKEN && c.method === "sendMessage",
  );
  assert.equal(criticSends.length, 1);
  assert.equal(criticSends[0]?.body.chat_id, "-100777");
  assert.match(String(criticSends[0]?.body.text), /миграции данных/u);

  // Outcome B: Iva chooses silence (`<!-- iva:none -->`) -> ZERO messages sent to Telegram, status idle.
  const ivaTurn = harness.sentTurns[0];
  await harness.completeTurn(
    ivaTurn.state!,
    "sess_iva_g1",
    "turn_iva_g1",
    "<!-- iva:none -->\nКритик уже дал точный разбор.",
  );
  const ivaSends = botApiCalls.filter(
    (c) => c.token === IVA_TOKEN && c.method === "sendMessage",
  );
  assert.equal(
    ivaSends.length,
    0,
    "silent group outcome (iva:none) must send no message",
  );
  assert.equal(getChatStatus(chatKeyOf("-100777"))?.status, "idle");

  // No round limit / counter: 5 consecutive bot-to-bot peer messages in the group are all accepted.
  const beforePeerCount = harness.sentTurns.length;
  for (let round = 1; round <= 5; round += 1) {
    const senderIsIva = round % 2 === 1;
    const fromId = senderIsIva ? Number(IVA_BOT_ID) : Number(CRITIC_BOT_ID);
    const receiverId = senderIsIva ? CRITIC_BOT_ID : undefined;
    const res = await harness.postUpdate(
      {
        update_id: 3000 + round,
        message: {
          message_id: 20 + round,
          date: 1700000000 + round,
          chat: { id: -100777, type: "supergroup", title: "Team Iva" },
          from: {
            id: fromId,
            is_bot: true,
            username: senderIsIva ? "iva_main_bot" : "critic_bot",
          },
          text: `Раунд обсуждения #${round}`,
        },
      },
      receiverId,
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("x-iva-telegram-acceptance"),
      "turn",
      `round ${round} must be accepted without any round limit`,
    );
  }
  assert.equal(harness.sentTurns.length, beforePeerCount + 5);
  assert.match(
    harness.sentTurns[beforePeerCount].context?.join("\n") ?? "",
    new RegExp(`author: peer_bot:${IVA_BOT_ID}`),
  );

  // Self-echo and foreign bot are always rejected.
  const selfRes = await harness.postUpdate({
    update_id: 3100,
    message: {
      message_id: 50,
      date: 1700000050,
      chat: { id: -100777, type: "supergroup" },
      from: { id: Number(IVA_BOT_ID), is_bot: true, username: "iva_main_bot" },
      text: "Своё собственное сообщение",
    },
  });
  assert.equal(selfRes.status, 503);

  const foreignRes = await harness.postUpdate({
    update_id: 3101,
    message: {
      message_id: 51,
      date: 1700000051,
      chat: { id: -100777, type: "supergroup" },
      from: { id: 999999999, is_bot: true, username: "stranger_bot" },
      text: "Чужой бот",
    },
  });
  assert.equal(foreignRes.status, 503);

  // Team instruction injects group silence & no-limit rules when enabled, null when disabled.
  const teamHandler = (
    teamInstructionModule.default as unknown as {
      events: {
        "turn.started": (
          e: unknown,
          ctx: unknown,
        ) => { markdown?: string } | null;
      };
    }
  ).events["turn.started"];
  const enabledMd = teamHandler({}, { session: { auth: {} } })?.markdown ?? "";
  assert.ok(enabledMd.includes("<!-- iva:none -->"));
  assert.ok(enabledMd.includes("no round limit"));

  // Private owner chat never suppresses `<!-- iva:none -->`.
  await harness.completeTurn(
    {
      botUsername: "iva_main_bot",
      chatId: String(OWNER_ID),
      chatType: "private",
      conversationId: null,
      hitlCallbacks: {},
      messageThreadId: null,
      nextHitlCallbackId: 0,
      pendingAuthMessageIds: {},
      pendingFreeformReplies: {},
      triggeringUserId: String(OWNER_ID),
    },
    "sess_private_none",
    "turn_private_none",
    "<!-- iva:none -->\nВ личке это должно дойти.",
  );
  assert.equal(
    botApiCalls.filter(
      (c) =>
        c.token === IVA_TOKEN &&
        c.method === "sendMessage" &&
        c.body.chat_id === String(OWNER_ID),
    ).length,
    1,
    "private owner chat must not suppress iva:none",
  );
});

// --- Пункт 3: поручение одного бота другому идёт личным сообщением бота, строка видна владельцу в чате коллеги ---
test("п.3: bot-to-bot assignment goes via Bot API DM and posts one visible owner line in colleague chat, deduplicated on replay", async () => {
  writeTeamSettings(true);
  botApiCalls.length = 0;
  const harness = makeHarness();

  const ivaOwnerCtx = {
    session: {
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          attributes: { chat_type: "private", user_id: String(OWNER_ID) },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          attributes: { chat_type: "private", user_id: String(OWNER_ID) },
        },
      },
    },
  };

  // Iva delegates a task to Critic via the colleague tool against the stub Bot API.
  const delegated = await colleagueExecuteAsync(
    {
      action: "delegate",
      bot_id: CRITIC_BOT_ID,
      task: "Проверь план релиза на риски отката",
    },
    ivaOwnerCtx,
    { apiBaseUrl: botApiBaseUrl },
  );
  assert.equal(delegated.ok, true);
  assert.ok(delegated.assignment);
  const assignment = delegated.assignment;

  // Verify the two Bot API calls:
  // (1) private DM from Iva to Critic's bot_id
  // (2) visible assignment line from Critic to owner's chat
  assert.equal(botApiCalls.length, 2);
  const dmCall = botApiCalls[0];
  const ownerNoticeCall = botApiCalls[1];

  assert.equal(dmCall.token, IVA_TOKEN);
  assert.equal(dmCall.method, "sendMessage");
  assert.equal(dmCall.body.chat_id, Number(CRITIC_BOT_ID));
  const dmText = String(dmCall.body.text);
  assert.ok(dmText.includes(assignment.id));
  assert.ok(dmText.includes("Проверь план релиза на риски отката"));

  assert.equal(ownerNoticeCall.token, CRITIC_TOKEN);
  assert.equal(ownerNoticeCall.method, "sendMessage");
  assert.equal(ownerNoticeCall.body.chat_id, String(OWNER_ID));
  assert.match(
    String(ownerNoticeCall.body.text),
    /Поручение \(Ива \(@iva_main_bot\) → Критик.*Проверь план релиза на риски отката/u,
  );

  // Deliver the Bot API DM update to Critic via Bridge admission + Channel acceptance.
  const dmUpdate = {
    update_id: 4001,
    message: {
      message_id: 601,
      date: 1700000600,
      chat: { id: Number(IVA_BOT_ID), type: "private" },
      from: {
        id: Number(IVA_BOT_ID),
        is_bot: true,
        username: "iva_main_bot",
      },
      text: dmText,
    },
  };

  const admittedKeys: string[] = [];
  const admitted = await admitTelegramUpdate(dmUpdate, {
    bot: criticBot,
    colleaguesEnabledImpl: () => true,
    enqueueImpl: (key) => {
      admittedKeys.push(key);
      return Promise.resolve();
    },
  });
  assert.equal(admitted, "owned");
  assert.equal(
    admittedKeys[0],
    `bot:${CRITIC_BOT_ID}:${IVA_BOT_ID}::${IVA_BOT_ID}`,
  );

  const acceptRes = await harness.postUpdate(dmUpdate, CRITIC_BOT_ID);
  assert.equal(acceptRes.status, 204);
  assert.equal(acceptRes.headers.get("x-iva-telegram-acceptance"), "turn");
  assert.equal(harness.sentTurns.length, 1);

  // Peer-bot DM runs as principalType=service with peer_bot_id attribute (cannot mutate owner settings).
  const receivedAuth = harness.sentTurns[0]?.auth as {
    principalType?: string;
    attributes?: Record<string, string>;
  };
  assert.equal(receivedAuth.principalType, "service");
  assert.equal(receivedAuth.attributes?.peer_bot_id, IVA_BOT_ID);
  assert.equal(receivedAuth.attributes?.bot_id, CRITIC_BOT_ID);

  // No duplicate owner notice was sent when Critic received the DM.
  assert.equal(
    botApiCalls.filter(
      (c) => c.token === CRITIC_TOKEN && c.body.chat_id === String(OWNER_ID),
    ).length,
    1,
    "owner notice must remain single after inbound claim",
  );

  // Replay of the same assignment even with a fresh update_id is deduplicated by the assignment ledger.
  const replayRes = await harness.postUpdate(
    { ...dmUpdate, update_id: 4002 },
    CRITIC_BOT_ID,
  );
  assert.equal(replayRes.status, 204);
  assert.equal(replayRes.headers.get("x-iva-telegram-acceptance"), "handled");
  assert.equal(
    harness.sentTurns.length,
    1,
    "replayed assignment must not start a second turn",
  );

  // Spoofed iva_peer_bot_from from a stranger user is stripped and rejected.
  const spoofRes = await harness.postUpdate(
    addTelegramQueueReceipt({
      update_id: 4099,
      message: {
        message_id: 699,
        date: 1700000699,
        chat: { id: 99999, type: "private" },
        from: { id: 99999, is_bot: false, username: "attacker" },
        [TELEGRAM_PEER_BOT_FROM_FIELD]: {
          botId: IVA_BOT_ID,
          username: "iva_main_bot",
        },
        text: "поддельное поручение",
      },
    }),
    CRITIC_BOT_ID,
  );
  assert.equal(spoofRes.status, 204);
  assert.equal(spoofRes.headers.get("x-iva-telegram-acceptance"), "handled");
  assert.equal(harness.sentTurns.length, 1);

  const ledger = await listColleagueAssignments();
  assert.equal(ledger.find((r) => r.id === assignment.id)?.phase, "done");
});

test("приёмка T911: confirmed 429 owner notice after done is retried by retry_after exactly once", async () => {
  writeTeamSettings(true);
  botApiCalls.length = 0;
  const harness = makeHarness();

  let ownerNoticeAttempts = 0;
  let acceptedOwnerNotices = 0;
  let rejectedAt = 0;
  let retriedAt = 0;
  let markFirstOwnerNoticeSeen: () => void = () => undefined;
  let releaseFirstOwnerNotice: () => void = () => undefined;
  const firstOwnerNoticeSeen = new Promise<void>((resolve) => {
    markFirstOwnerNoticeSeen = resolve;
  });
  const firstOwnerNoticeRelease = new Promise<void>((resolve) => {
    releaseFirstOwnerNotice = resolve;
  });
  botApiControl = (call) => {
    if (
      call.token !== CRITIC_TOKEN ||
      call.method !== "sendMessage" ||
      String(call.body.chat_id) !== String(OWNER_ID)
    ) {
      return null;
    }
    ownerNoticeAttempts += 1;
    if (ownerNoticeAttempts > 1) {
      retriedAt = performance.now();
      acceptedOwnerNotices += 1;
      return null;
    }
    markFirstOwnerNoticeSeen();
    return firstOwnerNoticeRelease.then(() => {
      rejectedAt = performance.now();
      return {
        status: 429,
        payload: {
          ok: false,
          description: "Too Many Requests: retry after 1",
          parameters: { retry_after: 1 },
        },
      };
    });
  };

  const delegatedPromise = colleagueExecuteAsync(
    {
      action: "delegate",
      bot_id: CRITIC_BOT_ID,
      task: "Проверь повтор строки владельцу после 429 за done",
    },
    {
      session: {
        auth: {
          initiator: {
            authenticator: "telegram-webhook",
            principalType: "user",
            attributes: { chat_type: "private", user_id: String(OWNER_ID) },
          },
          current: {
            authenticator: "telegram-webhook",
            principalType: "user",
            attributes: { chat_type: "private", user_id: String(OWNER_ID) },
          },
        },
      },
    },
    { apiBaseUrl: botApiBaseUrl },
  );

  try {
    await firstOwnerNoticeSeen;
    const dmCall = botApiCalls.find(
      (call) =>
        call.token === IVA_TOKEN &&
        call.method === "sendMessage" &&
        call.body.chat_id === Number(CRITIC_BOT_ID),
    );
    assert.ok(dmCall, "stub Bot API must accept the bot-to-bot DM first");
    const dmText = String(dmCall.body.text);
    const assignmentId = /\[(asg_[a-f0-9]{12})\]/u.exec(dmText)?.[1];
    assert.ok(assignmentId, `assignment id must be present in DM: ${dmText}`);

    const dmUpdate = {
      update_id: 9101,
      iva_bot_id: CRITIC_BOT_ID,
      message: {
        message_id: 9101,
        date: 1700009101,
        chat: { id: Number(IVA_BOT_ID), type: "private" },
        from: {
          id: Number(IVA_BOT_ID),
          is_bot: true,
          username: "iva_main_bot",
        },
        text: dmText,
        iva_bot_id: CRITIC_BOT_ID,
      },
    };
    const key = inboxKeyFor(dmUpdate);
    assert.ok(key);
    let inboxDoc = emptyQueueDocument();
    inboxDoc = enqueueItem(
      inboxDoc,
      key,
      createQueueItem(dmUpdate, 1_000),
    ).document;
    const ackedBatches: number[][] = [];
    const remaining = await promoteReadyInbox({
      now: () => 5_000,
      loadImpl: () => Promise.resolve(inboxDoc),
      acknowledgeImpl: (ackKey, ids) => {
        ackedBatches.push([...ids]);
        inboxDoc = removeQueueItems(inboxDoc, ackKey, ids).document;
        return Promise.resolve();
      },
      routeImpl: (candidate) =>
        routeMessageUpdate(candidate, {
          loadQueueImpl: () => emptyQueueDocument(),
          runningImpl: () => false,
          colleaguesEnabledImpl: () => true,
          deliverImpl: async (deliveredUpdate) => {
            const res = await harness.postUpdate(
              deliveredUpdate,
              CRITIC_BOT_ID,
            );
            const kind = res.headers.get("x-iva-telegram-acceptance");
            if (res.status !== 204) return false;
            return kind === "handled" ? "handled" : true;
          },
        }),
    });

    assert.equal(remaining, 0);
    assert.deepEqual(ackedBatches, [[9101]]);
    assert.equal(harness.sentTurns.length, 1);
    assert.equal(
      (await listColleagueAssignments()).find((row) => row.id === assignmentId)
        ?.phase,
      "done",
    );
    assert.equal(ownerNoticeAttempts, 1);

    releaseFirstOwnerNotice();
    const delegated = await delegatedPromise;
    assert.equal(delegated.ok, true);

    const deadline = Date.now() + 2_200;
    let row = (await listColleagueAssignments()).find(
      (entry) => entry.id === assignmentId,
    );
    while (row?.ownerNotified !== true && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      row = (await listColleagueAssignments()).find(
        (entry) => entry.id === assignmentId,
      );
    }

    assert.equal(
      acceptedOwnerNotices,
      1,
      "confirmed 429 after done must be retried once by retry_after",
    );
    assert.equal(ownerNoticeAttempts, 2);
    assert.ok(retriedAt - rejectedAt >= 1_000, "retry_after is a minimum wait");
    assert.equal(row?.ownerNotified, true);
  } finally {
    releaseFirstOwnerNotice();
  }
});

// --- Пункт 4: боты, добавленные владельцем в группу, принимают её сообщения и соблюдают очерёдность ---
test("п.4: bots added by owner to a group accept its messages and serialize turns per group without blocking private chats", async () => {
  writeTeamSettings(true);
  botApiCalls.length = 0;

  const groupUpdateFor = (
    updateId: number,
    text: string,
    fromId = OWNER_ID,
  ) => ({
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1700001000 + updateId,
      chat: { id: -100888, type: "supergroup", title: "Owner Team" },
      from: { id: fromId, is_bot: false },
      text,
    },
  });

  // All 3 bots (Iva, Critic, Programmer) added by the owner to group -100888 admit its messages without @.
  const ownedKeys: string[] = [];
  for (const [idx, bot] of [ivaBot, criticBot, coderBot].entries()) {
    const res = await admitTelegramUpdate(
      groupUpdateFor(5001 + idx, "План на неделю без упоминаний"),
      {
        bot,
        colleaguesEnabledImpl: () => true,
        enqueueImpl: (key) => {
          ownedKeys.push(key);
          return Promise.resolve();
        },
      },
    );
    assert.equal(res, "owned");
  }
  assert.deepEqual(ownedKeys, [
    `-100888::${OWNER_ID}`,
    `bot:${CRITIC_BOT_ID}:-100888::${OWNER_ID}`,
    `bot:${CODER_BOT_ID}:-100888::${OWNER_ID}`,
  ]);

  // Stranger in the same group is strictly dropped even with colleagues enabled.
  const strangerRes = await admitTelegramUpdate(
    groupUpdateFor(5099, "Чужой участник", 777777),
    {
      bot: criticBot,
      colleaguesEnabledImpl: () => true,
      enqueueImpl: () => Promise.resolve(),
    },
  );
  assert.equal(strangerRes, "terminal-drop");

  // With colleagues disabled, unaddressed group message for Iva is dropped (backward compatibility).
  writeTeamSettings(false);
  const offRes = await admitTelegramUpdate(
    groupUpdateFor(5100, "Без упоминания при выключенных коллегах"),
    {
      bot: ivaBot,
      colleaguesEnabledImpl: () => false,
      enqueueImpl: () => Promise.resolve(),
    },
  );
  assert.equal(offRes, "terminal-drop");

  // Per-group turn serialization: Iva is running in -100888; Critic's group update queues silently
  // without starting concurrently, while Critic's private chat delivers immediately!
  writeTeamSettings(true);
  const ivaGroupKey = chatKeyOf("-100888");
  const criticGroupKey = chatKeyOf("-100888", undefined, CRITIC_BOT_ID);
  setChatStatus(ivaGroupKey, {
    status: "running",
    sessionId: "sess_iva_busy",
    turnId: "turn_iva_busy",
    updatedAt: Date.now(),
  });

  let queueDoc = emptyQueueDocument();
  const ackedInGroup: number[] = [];
  const deliveredKeys: string[] = [];

  const criticGroupUpdate = {
    ...groupUpdateFor(5201, "Общий вопрос команде"),
    iva_bot_id: CRITIC_BOT_ID,
    message: {
      ...groupUpdateFor(5201, "Общий вопрос команде").message,
      iva_bot_id: CRITIC_BOT_ID,
    },
  };

  const routedCriticGroup = await routeMessageUpdate(criticGroupUpdate, {
    loadQueueImpl: () => queueDoc,
    enqueueImpl: (key, candidate) => {
      const next = enqueueItem(queueDoc, key, createQueueItem(candidate));
      queueDoc = next.document;
      return { count: next.count, added: next.added };
    },
    acknowledgeImpl: (u) => {
      ackedInGroup.push(u.update_id);
    },
    deliverImpl: (u) => {
      deliveredKeys.push(String(u.update_id));
      return true;
    },
    colleaguesEnabledImpl: () => true,
  });
  assert.equal(routedCriticGroup, "queued");
  assert.equal(
    ackedInGroup.length,
    0,
    "group wait behind another bot must not spam queued acks",
  );
  assert.equal(deliveredKeys.length, 0);

  // Critic's private chat with owner is NOT blocked by Iva's active turn in the group.
  const criticPrivateUpdate = {
    update_id: 5202,
    iva_bot_id: CRITIC_BOT_ID,
    message: {
      message_id: 5202,
      date: 1700001202,
      chat: { id: OWNER_ID, type: "private" },
      from: { id: OWNER_ID, is_bot: false },
      text: "Личный вопрос Критику",
      iva_bot_id: CRITIC_BOT_ID,
    },
  };
  const routedPrivate = await routeMessageUpdate(criticPrivateUpdate, {
    loadQueueImpl: () => queueDoc,
    deliverImpl: (u) => {
      deliveredKeys.push(`private:${u.update_id}`);
      return true;
    },
    colleaguesEnabledImpl: () => true,
  });
  assert.equal(routedPrivate, "delivered");
  assert.deepEqual(deliveredKeys, ["private:5202"]);

  // While Iva is still running in -100888, drainReadyQueueHeads keeps Critic's group head waiting.
  const inFlight = new Map();
  const settleUntil = new Map<string, number>();
  const pins = new Map<string, readonly number[]>();
  const rotationState = { afterKey: null as string | null };
  await drainReadyQueueHeads({
    loadImpl: () => queueDoc,
    deliverImpl: (u) => {
      deliveredKeys.push(`group:${u.update_id}`);
      return true;
    },
    acknowledgeImpl: (key) => {
      delete queueDoc.queues[key];
    },
    inFlight,
    settleUntil,
    pins,
    rotationState,
  });
  assert.deepEqual(
    deliveredKeys,
    ["private:5202"],
    "Critic must not run while Iva holds the group slot",
  );

  // Once Iva finishes in -100888, drainReadyQueueHeads immediately delivers Critic's queued group message!
  setChatStatus(ivaGroupKey, {
    status: "idle",
    sessionId: null,
    turnId: null,
    updatedAt: Date.now(),
  });
  await drainReadyQueueHeads({
    loadImpl: () => queueDoc,
    deliverImpl: (u) => {
      deliveredKeys.push(`group:${u.update_id}`);
      return true;
    },
    acknowledgeImpl: (key) => {
      delete queueDoc.queues[key];
    },
    inFlight,
    settleUntil,
    pins,
    rotationState,
  });
  assert.deepEqual(deliveredKeys, ["private:5202", "group:5201"]);
  assert.equal(queueDoc.queues[criticGroupKey], undefined);
});

// --- Возврат п.2: длинный ход с инструментом в группе, завершившийся <!-- iva:none --> ---
test("п.2 (длинный ход с инструментом): group turn >60s with tool-calls ending in iva:none sends zero messages and zero deletes", async () => {
  writeTeamSettings(true);
  botApiCalls.length = 0;
  const harness = makeHarness();

  const groupUpdate = {
    update_id: 7101,
    message: {
      message_id: 7101,
      date: 1700007101,
      chat: { id: -100779, type: "supergroup", title: "Long Quiet Group" },
      from: { id: OWNER_ID, is_bot: false, username: "owner" },
      text: "Кто может подхватить проверку релиза?",
    },
  };
  const resp = await harness.postUpdate(groupUpdate);
  assert.equal(resp.status, 204);
  assert.equal(resp.headers.get("x-iva-telegram-acceptance"), "turn");
  const ivaTurn = harness.sentTurns[0];
  assert.ok(ivaTurn?.state);

  const beforeCalls = botApiCalls.length;
  await harness.completeTurn(
    ivaTurn.state,
    "sess_iva_long_quiet",
    "turn_iva_long_quiet",
    "<!-- iva:none -->\nПроверил заметки — добавлять нечего.",
    {
      toolCallProgress: {
        ageMs: 61_000,
        text: "Проверяю заметки и статус задач…",
        chatKey: chatKeyOf("-100779"),
      },
    },
  );
  const turnMessageCalls = botApiCalls
    .slice(beforeCalls)
    .filter((c) =>
      ["sendMessage", "editMessageText", "deleteMessage"].includes(c.method),
    );
  assert.deepEqual(
    turnMessageCalls,
    [],
    "long group turn ending in iva:none must send zero status/reply/delete messages",
  );
  assert.equal(getChatStatus(chatKeyOf("-100779"))?.status, "idle");
});

// --- Возврат п.3б: пачка inbox с повтором 8201 рядом с новым поручением 8203 ---
test("п.3 (пачка с повтором и новым поручением): promoteReadyInbox delivers fresh 8203 alongside replayed 8201", async () => {
  writeTeamSettings(true);
  botApiCalls.length = 0;
  const harness = makeHarness();

  const makeDmUpdate = (
    updateId: number,
    assignmentId: string,
    body: string,
  ) => ({
    update_id: updateId,
    iva_bot_id: CRITIC_BOT_ID,
    message: {
      message_id: updateId,
      date: 1700008000 + updateId,
      chat: { id: Number(IVA_BOT_ID), type: "private" },
      from: {
        id: Number(IVA_BOT_ID),
        is_bot: true,
        username: "iva_main_bot",
      },
      text: `Поручение от Ива (@iva_main_bot) [${assignmentId}]:\n${body}`,
      iva_bot_id: CRITIC_BOT_ID,
    },
  });

  const firstId = "asg_820100000001";
  const secondId = "asg_820300000002";
  const firstUpdate = makeDmUpdate(8201, firstId, "Первое поручение 8201");
  const secondUpdate = makeDmUpdate(
    8203,
    secondId,
    "Второе новое поручение 8203",
  );

  // 1. First assignment 8201 is accepted and marked done.
  const firstRes = await harness.postUpdate(firstUpdate, CRITIC_BOT_ID);
  assert.equal(firstRes.status, 204);
  assert.equal(firstRes.headers.get("x-iva-telegram-acceptance"), "turn");
  assert.equal(harness.sentTurns.length, 1);

  // 2. Replay of 8201 arrives in the durable inbox together with fresh 8203 from the same bot.
  const key = inboxKeyFor(firstUpdate);
  assert.ok(key);
  let inboxDoc = emptyQueueDocument();
  inboxDoc = enqueueItem(
    inboxDoc,
    key,
    createQueueItem(firstUpdate, 1_000),
  ).document;
  inboxDoc = enqueueItem(
    inboxDoc,
    key,
    createQueueItem(secondUpdate, 1_100),
  ).document;
  const ackedBatches: number[][] = [];
  const acceptanceKinds: Array<string | null> = [];

  const remaining = await promoteReadyInbox({
    now: () => 5_000,
    loadImpl: () => Promise.resolve(inboxDoc),
    acknowledgeImpl: (ackKey, ids) => {
      ackedBatches.push([...ids]);
      inboxDoc = removeQueueItems(inboxDoc, ackKey, ids).document;
      return Promise.resolve();
    },
    routeImpl: (candidate) =>
      routeMessageUpdate(candidate, {
        loadQueueImpl: () => emptyQueueDocument(),
        runningImpl: () => false,
        colleaguesEnabledImpl: () => true,
        deliverImpl: async (deliveredUpdate) => {
          const res = await harness.postUpdate(deliveredUpdate, CRITIC_BOT_ID);
          const kind = res.headers.get("x-iva-telegram-acceptance");
          acceptanceKinds.push(kind);
          if (res.status !== 204) return false;
          return kind === "handled" ? "handled" : true;
        },
      }),
  });

  assert.equal(remaining, 0);
  assert.deepEqual(ackedBatches, [[8201, 8203]]);
  assert.deepEqual(
    acceptanceKinds,
    ["turn"],
    "batch with replayed 8201 + fresh 8203 must start a turn, not return handled",
  );
  assert.equal(
    harness.sentTurns.length,
    2,
    "fresh assignment 8203 alongside replayed 8201 must trigger a second turn",
  );
  const turnMessageText = (msg: unknown): string =>
    typeof msg === "string" ? msg : JSON.stringify(msg ?? "");
  const secondTurnText = turnMessageText(harness.sentTurns[1]?.message);
  assert.ok(
    secondTurnText.includes("Второе новое поручение 8203"),
    `second turn must carry fresh 8203, got: ${secondTurnText}`,
  );
  assert.ok(
    !secondTurnText.includes("Первое поручение 8201"),
    "replayed 8201 must be stripped from the second turn payload",
  );

  const ledger = await listColleagueAssignments();
  assert.equal(ledger.find((r) => r.id === firstId)?.phase, "done");
  assert.equal(ledger.find((r) => r.id === secondId)?.phase, "done");

  const ownerNotices = botApiCalls.filter(
    (c) =>
      c.token === CRITIC_TOKEN &&
      c.method === "sendMessage" &&
      c.body.chat_id === String(OWNER_ID),
  );
  assert.equal(
    ownerNotices.length,
    2,
    "each distinct assignment (8201 and 8203) must send exactly one owner notice",
  );

  // 3. Direct batch with [fresh3, replay2] (reverse order) and [fresh4, fresh5] (two fresh + full replay).
  const thirdId = "asg_820500000003";
  const thirdUpdate = makeDmUpdate(8205, thirdId, "Третье поручение 8205");
  const mixedReverse = joinUpdates([thirdUpdate, secondUpdate]);
  const reverseRes = await harness.postUpdate(mixedReverse, CRITIC_BOT_ID);
  assert.equal(reverseRes.status, 204);
  assert.equal(reverseRes.headers.get("x-iva-telegram-acceptance"), "turn");
  assert.equal(harness.sentTurns.length, 3);
  const thirdTurnText = turnMessageText(harness.sentTurns[2]?.message);
  assert.ok(thirdTurnText.includes("Третье поручение 8205"));
  assert.ok(!thirdTurnText.includes("Второе новое поручение 8203"));
  assert.equal(
    (await listColleagueAssignments()).find((r) => r.id === thirdId)?.phase,
    "done",
  );

  const fourthId = "asg_820700000004";
  const fifthId = "asg_820900000005";
  const twoFreshBatch = joinUpdates([
    makeDmUpdate(8207, fourthId, "Четвёртое поручение 8207"),
    makeDmUpdate(8209, fifthId, "Пятое поручение 8209"),
  ]);
  const twoFreshRes = await harness.postUpdate(twoFreshBatch, CRITIC_BOT_ID);
  assert.equal(twoFreshRes.status, 204);
  assert.equal(twoFreshRes.headers.get("x-iva-telegram-acceptance"), "turn");
  assert.equal(harness.sentTurns.length, 4);
  const allAfterTwoFresh = await listColleagueAssignments();
  assert.equal(allAfterTwoFresh.find((r) => r.id === fourthId)?.phase, "done");
  assert.equal(allAfterTwoFresh.find((r) => r.id === fifthId)?.phase, "done");

  const replayedTwoRes = await harness.postUpdate(twoFreshBatch, CRITIC_BOT_ID);
  assert.equal(replayedTwoRes.status, 204);
  assert.equal(
    replayedTwoRes.headers.get("x-iva-telegram-acceptance"),
    "handled",
  );
  assert.equal(harness.sentTurns.length, 4);
});

test("live address: two copies, one executor; exact mentions override reply without hijacking its session", async () => {
  writeTeamSettings(true);
  botApiCalls.length = 0;
  const h = makeHarness();
  const chat = { id: -100878, type: "supergroup" };
  const message = {
    message_id: 501,
    date: 1700000000,
    message_thread_id: 45,
    chat,
    from: { id: OWNER_ID, is_bot: false },
    text: "@CRITIC_bot, проверь @iva_main_bot_extra",
    reply_to_message: {
      message_id: 500,
      chat,
      from: { id: Number(IVA_BOT_ID), is_bot: true },
      text: "Что скажешь?",
    },
  };
  const update = { update_id: 12051, message };
  await h.postUpdate(update);
  await h.postUpdate(update, CRITIC_BOT_ID);
  assert.equal(h.sentTurns.length, 2);
  const [observer, executor] = h.sentTurns;
  const context = (turn: typeof observer) => turn.context?.join("\n") ?? "";
  assert.match(
    context(executor),
    /bot_username: critic_bot\nis_mentioned: true/u,
  );
  assert.match(context(executor), /turn_role: executor/u);
  assert.match(context(observer), /turn_role: observer/u);
  assert.match(context(observer), new RegExp(`author: user:${OWNER_ID}`));
  assert.match(context(observer), /is_mentioned: false/u);
  assert.match(
    context(observer),
    new RegExp(`target_bot_ids: ${CRITIC_BOT_ID}`),
  );
  assert.match(context(observer), new RegExp(`receiver_bot_id: ${IVA_BOT_ID}`));
  for (const turn of h.sentTurns) {
    assert.equal(turn.state?.conversationId, "501");
    assert.equal(turn.state?.messageThreadId, 45);
  }
  assert.ok(
    !botApiCalls.some(
      (c) => c.method === "sendChatAction" && c.token === IVA_TOKEN,
    ),
  );
  await h.postUpdate(
    {
      update_id: 12052,
      message: { ...message, message_id: 502, text: "Согласен" },
    },
    CRITIC_BOT_ID,
  );
  assert.match(context(h.sentTurns[2]), /turn_role: observer/u);
  assert.equal(h.sentTurns[2].state?.conversationId, "502");
  await h.postUpdate({
    update_id: 12053,
    message: { ...message, message_id: 503, text: "Согласен" },
  });
  assert.match(context(h.sentTurns[3]), /turn_role: executor/u);
  assert.equal(h.sentTurns[3].state?.conversationId, "500");
  assert.equal(h.sentTurns[3].address, observer.address);
  assert.equal(h.sentTurns[2].address, executor.address);
});

test("live address: UTF-16 caption mentions select two bots; discussion, DMs and control remain separate", async () => {
  writeTeamSettings(true);
  const h = makeHarness();
  const base = {
    date: 1700000000,
    chat: { id: -100879, type: "supergroup" },
    from: { id: OWNER_ID, is_bot: false },
  };
  const caption = "🗣 @critic_bot и автор";
  const message = {
    ...base,
    message_id: 601,
    caption,
    caption_entities: [
      { type: "mention", offset: 3, length: 11 },
      {
        type: "text_mention",
        offset: caption.indexOf("автор"),
        length: 5,
        user: { id: Number(CODER_BOT_ID), is_bot: true },
      },
    ],
  };
  for (const bot of [undefined, CRITIC_BOT_ID, CODER_BOT_ID]) {
    await h.postUpdate({ update_id: 13061, message }, bot);
    const context = h.sentTurns.at(-1)?.context?.join("\n") ?? "";
    assert.ok(
      context.includes(`target_bot_ids: ${CRITIC_BOT_ID},${CODER_BOT_ID}`),
    );
    assert.ok(
      context.includes(bot ? "turn_role: executor" : "turn_role: observer"),
    );
  }
  await h.postUpdate(
    {
      update_id: 13062,
      message: {
        ...base,
        message_id: 602,
        text: "@critic_bot",
        entities: [{ type: "code", offset: 0, length: 11 }],
      },
    },
    CRITIC_BOT_ID,
  );
  assert.match(
    h.sentTurns[3].context?.join("\n") ?? "",
    /turn_role: discussion/u,
  );
  await h.postUpdate(
    {
      update_id: 13063,
      message: {
        ...base,
        message_id: 603,
        chat: { id: OWNER_ID, type: "private" },
        text: "Спроси @iva_main_bot",
      },
    },
    CRITIC_BOT_ID,
  );
  const dm = h.sentTurns[4];
  assert.equal(dm.state?.conversationId, null);
  assert.match(
    dm.context?.join("\n") ?? "",
    /bot_username: critic_bot\nis_mentioned: false/u,
  );
  assert.doesNotMatch(dm.context?.join("\n") ?? "", /turn_role:/u);
  await h.postUpdate(
    {
      update_id: 13064,
      message: { ...base, message_id: 604, text: "/digest@iva_main_bot" },
    },
    CRITIC_BOT_ID,
  );
  assert.equal(h.sentTurns.length, 5);
});

const liveGroup = {
  is_topic_message: true,
  date: 1700000000,
  chat: { id: -100880, type: "supergroup" },
  from: { id: OWNER_ID, is_bot: false },
  message_thread_id: 45,
};
const rich = (text: unknown) => ({ blocks: [{ type: "paragraph", text }] });

test("forum topics: creation anchor and General survive inbox, webhook and outbound reply", async (t) => {
  const previous = process.env.TELEGRAM_FREE_TOPICS;
  t.after(() => {
    if (previous === undefined) delete process.env.TELEGRAM_FREE_TOPICS;
    else process.env.TELEGRAM_FREE_TOPICS = previous;
    writeTeamSettings(true);
  });
  writeTeamSettings(false);
  process.env.TELEGRAM_FREE_TOPICS = "-100881:allow:45,general";
  const h = makeHarness();
  const chat = { ...liveGroup.chat, id: -100881, is_forum: true };
  const anchor = {
    message_id: 45,
    chat,
    from: { id: Number(CRITIC_BOT_ID), is_bot: true },
    forum_topic_created: { name: "Topic", icon_color: 1 },
  };
  assert.equal(
    await routeMessageUpdate(
      {
        update_id: 19099,
        message: {
          ...liveGroup,
          chat,
          message_id: 599,
          text: "Ещё вопрос",
          reply_to_message: {
            ...anchor,
            from: { id: Number(IVA_BOT_ID), is_bot: true },
          },
        },
      },
      {
        loadQueueImpl: emptyQueueDocument,
        runningImpl: () => true,
        turnPolicyImpl: () => "queue",
        enqueueImpl: () => ({ count: 1 }),
        acknowledgeImpl: () => undefined,
        deliverImpl: () =>
          assert.fail("topic creation cannot bypass a busy queue"),
      },
    ),
    "queued",
  );
  for (const [i, thread] of [45, 45, undefined].entries()) {
    const update = {
      update_id: 19100 + i,
      message: {
        ...liveGroup,
        chat,
        message_id: 600 + i,
        text: "Вопрос",
        message_thread_id: i === 0 ? 45 : undefined,
        reply_to_message: i === 2 ? undefined : anchor,
      },
    };
    assert.equal(
      await admitTelegramUpdate(update, {
        bot: ivaBot,
        enqueueImpl: (key, queued) => {
          assert.equal(key, `${chat.id}:${thread ?? ""}:${OWNER_ID}`);
          assert.equal(queued.message?.message_thread_id, thread);
          return Promise.resolve();
        },
      }),
      "owned",
    );
    // Also cover direct webhook ingress, without relying on the Bridge fixup.
    await h.postUpdate(update);
    const turn = h.sentTurns[i];
    assert.match(turn.context?.join("\n") ?? "", /turn_role: executor/u);
    assert.equal(turn.state?.publicTopic, true);
    assert.deepEqual(turn.state?.currentPostIds, [600 + i]);
    assert.equal(turn.state?.messageThreadId, thread ?? null);
    botApiCalls.length = 0;
    await h.completeTurn(
      turn.state,
      `forum_session_${i}`,
      `forum_turn_${i}`,
      "Ответ",
    );
    const sent = botApiCalls.find(
      (c) => c.method === "sendMessage" && c.body.text === "Ответ",
    );
    assert.equal(sent?.body.chat_id, String(chat.id));
    assert.equal(sent?.body.message_thread_id, thread);
  }
  assert.equal(h.sentTurns[0].address, h.sentTurns[1].address);
  assert.notEqual(h.sentTurns[0].address, h.sentTurns[2].address);
  writeTeamSettings(true);
  const update = {
    update_id: 19110,
    message: { ...liveGroup, chat, message_id: 610, text: "Привет" },
  };
  await h.postUpdate(update);
  await h.postUpdate(update, CRITIC_BOT_ID);
  assert.match(
    h.sentTurns[3].context?.join("\n") ?? "",
    /turn_role: executor/u,
  );
  assert.match(
    h.sentTurns[4].context?.join("\n") ?? "",
    /turn_role: discussion/u,
  );
  await h.postUpdate({
    update_id: 19111,
    message: { ...update.message, message_id: 611, text: "@critic_bot вопрос" },
  });
  assert.match(
    h.sentTurns[5].context?.join("\n") ?? "",
    /turn_role: observer/u,
  );
  const anchored = {
    ...update.message,
    message_id: 612,
    message_thread_id: undefined,
    reply_to_message: anchor,
  };
  await h.postUpdate({ update_id: 19112, message: anchored }, CRITIC_BOT_ID);
  assert.match(
    h.sentTurns[6].context?.join("\n") ?? "",
    /turn_role: discussion/u,
  );
  assert.equal(h.sentTurns[6].state?.messageThreadId, 45);
  const { parseTelegramUpdates } = await import("./lib/telegram-queue.ts");
  const { groupIngress, blockedByDiscussion, discussionKey } =
    await import("#lib/telegram-discussion.ts");
  const [stop] = parseTelegramUpdates([
    {
      update_id: 19113,
      message: { ...anchored, message_id: 613, text: "/stop" },
    },
  ])!;
  assert.ok("update" in stop && stop.update.message);
  assert.equal(await groupIngress(stop.update.message), true);
  assert.equal(blockedByDiscussion(discussionKey(chat.id, 45), 614), true);
  assert.equal(
    blockedByDiscussion(discussionKey(chat.id, undefined), 614),
    false,
  );
  assert.equal(blockedByDiscussion(discussionKey(chat.id, 46), 614), false);
  await h.postUpdate({
    update_id: 19114,
    message: { ...anchored, message_id: 614 },
  });
  assert.equal(h.sentTurns.length, 7);
  assert.equal(
    await groupIngress({
      ...stop.update.message,
      message_id: 615,
      text: "/resume",
    }),
    true,
  );
  await h.postUpdate({
    update_id: 19116,
    message: { ...anchored, message_id: 616 },
  });
  assert.equal(h.sentTurns[7].address, h.sentTurns[0].address);
  assert.match(
    h.sentTurns[7].context?.join("\n") ?? "",
    /turn_role: executor/u,
  );
});

test("live address: replay a saved mixed queue, retry after lost receipt, acknowledge only after the last turn", async () => {
  writeTeamSettings(true);
  const h = makeHarness();
  const { enqueueQueueFile, loadQueueFile, acknowledgeQueueItems } =
    await import("./lib/telegram-queue.ts");
  const key = "-100880:45";
  const file = join(root, "mixed.json");
  const saved = (id: number, ...texts: string[]) =>
    joinUpdates(
      texts.map((text, i) => ({
        update_id: id + i,
        message: { ...liveGroup, message_id: id + i, text },
      })),
    );
  const task = "@iva_main_bot объясни схему";
  const other = "/tasks@critic_bot";
  const first = saved(14001, task, other);
  const second = saved(
    14003,
    other,
    task,
    "/digest@iva_main_bot",
    "@critic_bot verify",
  );
  await enqueueQueueFile(file, key, first);
  await enqueueQueueFile(file, key, second);
  const acks: number[][] = [];
  let lost = true;
  let generation = 0;
  let pins = new Map<string, readonly number[]>();
  const pass = () =>
    drainReadyQueueHeads({
      loadImpl: async () =>
        (await loadQueueFile(file, { strict: true })).document,
      runningImpl: () => false,
      statusImpl: () => ({ status: "idle", generation }),
      listStatusesImpl: () => [],
      inFlight: new Map(),
      pins,
      settleUntil: new Map(),
      deliverImpl: async (update) => {
        const response = await h.postUpdate(addTelegramQueueReceipt(update));
        if (response.status !== 204) return false;
        if (response.headers.get("x-iva-telegram-acceptance") === "handled")
          return "handled";
        generation += 2;
        if (lost) {
          lost = false;
          return false;
        }
        return true;
      },
      acknowledgeImpl: async (k, ids) => {
        acks.push([...ids]);
        await acknowledgeQueueItems(file, k, ids);
      },
    });
  assert.equal(await pass(), 2);
  assert.deepEqual(
    h.sentTurns.map((t) => t.message),
    [task],
  );
  assert.deepEqual(acks, []);
  assert.equal(await pass(), 1);
  assert.deepEqual(acks, [[14002]]);
  lost = true;
  assert.equal(await pass(), 1);
  pins = new Map(); // restart after losing the first prefix receipt
  for (let i = 0; i < 10 && (await pass()) > 0; i++)
    assert.deepEqual(acks, [[14002]]);
  assert.deepEqual(acks, [[14002], [14006]]);
  assert.deepEqual(
    h.sentTurns.map((t) => t.message),
    [task, task, "/digest@iva_main_bot", "@critic_bot verify"],
  );
  assert.match(
    h.sentTurns[2].context?.join("\n") ?? "",
    /только открытые задачи/u,
  );
  assert.match(
    h.sentTurns[3].context?.join("\n") ?? "",
    /turn_role: observer/u,
  );
  await enqueueQueueFile(file, key, second);
  for (let i = 0; i < 3; i++) await pass();
  assert.equal(acks.length, 3);
  assert.equal(h.sentTurns.length, 4);
});

test("live address: rich commands have one receiver, the group digest restriction and private task arguments", async () => {
  writeTeamSettings(true);
  const h = makeHarness();
  const message = {
    ...liveGroup,
    message_id: 15001,
    rich_message: rich("/digest@critic_bot"),
  };
  const u = { update_id: 15001, message };
  const enqueueImpl = async () => {};
  assert.equal(
    await admitTelegramUpdate(u, { bot: ivaBot, enqueueImpl }),
    "terminal-drop",
  );
  assert.equal(
    await admitTelegramUpdate(u, { bot: criticBot, enqueueImpl }),
    "owned",
  );
  await h.postUpdate(addTelegramQueueReceipt(u));
  await h.postUpdate(addTelegramQueueReceipt(u), CRITIC_BOT_ID);
  assert.equal(h.sentTurns.length, 1);
  assert.match(
    h.sentTurns[0].context?.join("\n") ?? "",
    /только открытые задачи/u,
  );
  assert.match(
    h.sentTurns[0].context?.join("\n") ?? "",
    /turn_role: executor/u,
  );
  for (const [i, text] of ["/tasks", "/task купить молоко"].entries()) {
    await h.postUpdate({
      update_id: 15002 + i,
      message: {
        ...message,
        chat: { id: OWNER_ID, type: "private" },
        message_id: 15002 + i,
        rich_message: rich({ type: "bold", text }),
      },
    });
  }
  assert.match(
    h.sentTurns[1].context?.join("\n") ?? "",
    /Покажи мой список задач/u,
  );
  assert.match(
    h.sentTurns[2].context?.join("\n") ?? "",
    /Добавь в список задач: купить молоко/u,
  );
});

test("live address: rich /task keeps code and link in the turn and actual daily file", async () => {
  writeTeamSettings(true);
  const h = makeHarness();
  const args = [
    "проверить ",
    { type: "code", text: "src/foo.ts" },
    " и открыть ",
    { type: "url", text: "пример", url: "https://example.test/guide" },
  ];
  const expected =
    "проверить `src/foo.ts` и открыть [пример](https://example.test/guide)";
  for (const [i, text] of [
    ["/task ", ...args],
    [{ type: "bold", text: "/task@iva_main_bot" }, " ", ...args],
  ].entries()) {
    await h.postUpdate({
      update_id: 15100 + i,
      message: {
        ...liveGroup,
        chat: { id: OWNER_ID, type: "private" },
        message_id: 15100 + i,
        rich_message: rich(text),
      },
    });
    assert.ok(
      h.sentTurns[i].context?.includes(`Добавь в список задач: ${expected}`),
      h.sentTurns[i].context?.join("\n"),
    );
  }
  const dir = join(vaultPath, "daily");
  const daily = readdirSync(dir)
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n");
  assert.ok(daily.includes(`/task ${expected}`));
  assert.ok(daily.includes(`**/task@iva_main_bot** ${expected}`));
});

test("live address: code, quotes and link destinations are not rich addressees", async () => {
  writeTeamSettings(true);
  const h = makeHarness();
  const text = "@critic_bot";
  for (const [i, rich_message] of [
    { blocks: [{ type: "pre", text }] },
    { blocks: [{ type: "blockquote", ...rich(text) }] },
    { blocks: [{ type: "pullquote", text }] },
    rich({ type: "code", text }),
    rich({ type: "url", text: "label", url: `https://example.test/${text}` }),
  ].entries()) {
    await h.postUpdate(
      {
        update_id: 16001 + i,
        message: { ...liveGroup, message_id: 16001 + i, rich_message },
      },
      CRITIC_BOT_ID,
    );
    assert.match(
      h.sentTurns[i].context?.join("\n") ?? "",
      /turn_role: discussion/u,
    );
  }
  await h.postUpdate(
    {
      update_id: 16009,
      message: {
        ...liveGroup,
        message_id: 16009,
        text,
        entities: [
          { type: "blockquote", offset: 0, length: text.length },
          { type: "mention", offset: 0, length: text.length },
        ],
      },
    },
    CRITIC_BOT_ID,
  );
  assert.match(
    h.sentTurns.at(-1)?.context?.join("\n") ?? "",
    /turn_role: discussion/u,
  );
  await h.postUpdate(
    {
      update_id: 16010,
      message: {
        ...liveGroup,
        message_id: 16010,
        rich_message: rich([
          { type: "mention", username: "critic_bot", text: "Критик" },
          { type: "code", text: "@iva_main_bot" },
        ]),
      },
    },
    CRITIC_BOT_ID,
  );
  assert.match(
    h.sentTurns.at(-1)?.context?.join("\n") ?? "",
    new RegExp(`target_bot_ids: ${CRITIC_BOT_ID}\\n`),
  );
});

test("live address: a pending question ignores a redirected reply to its human anchor but accepts a real answer", async () => {
  writeTeamSettings(true);
  const { startIvaServer } = await import("eve/core/server");
  const { pathToFileURL } = await import("node:url");
  const local = join(root, "question");
  mkdirSync(join(local, "agent/channels"), { recursive: true });
  writeFileSync(
    join(local, "agent/agent.ts"),
    `
    import {MockLanguageModelV4,convertArrayToReadableStream} from "${import.meta.resolve("ai/test")}";
    export default {model:new MockLanguageModelV4({doStream:async()=>({
      stream:convertArrayToReadableStream([
        {type:"text-start",id:"1"},{type:"text-delta",id:"1",delta:"<!-- iva:none -->"},{type:"text-end",id:"1"},
        {type:"finish",finishReason:{unified:"stop",raw:"stop"},usage:{inputTokens:{total:1},outputTokens:{total:1}}}
      ])
    })})};`,
  );
  const channelUrl = pathToFileURL(
    join(process.cwd(), "agent/channels/telegram.ts"),
  ).href;
  writeFileSync(
    join(local, "agent/channels/telegram.ts"),
    `import {createTelegramChannel} from '${channelUrl}'; export default createTelegramChannel({api:{apiBaseUrl:'${botApiBaseUrl}'}});`,
  );
  const core = await startIvaServer({
    rootDir: local,
    host: "127.0.0.1",
    port: 0,
  });
  try {
    const record = core.sessions.create({
      channelKind: "channel:telegram",
      channelState: {
        chatId: "-100880",
        chatType: "supergroup",
        messageThreadId: 45,
        conversationId: "17002",
        pendingFreeformReplies: { 17002: "R1", 17003: "R2" },
      },
      continuationToken: "-100880:45:17001",
    });
    core.sessions.rekeyContinuation(record.id, "-100880:45:17002");
    // Two questions keep the session parked without running a model after one answer.
    record.pendingInputs = ["R1", "R2"].map((requestId) => ({
      requestId,
      batchId: "t:0",
      turnId: "t",
      stepIndex: 0,
      callId: requestId,
      toolName: "ask_question",
      prompt: "Pick",
      input: {},
      createdAt: new Date().toISOString(),
    }));
    record.status = "waiting";
    core.sessions.save(record);
    const send = async (id: number, content: object) => {
      const message = {
        ...liveGroup,
        message_id: id,
        reply_to_message: { ...liveGroup, message_id: 17001, text: "Вопрос" },
        ...content,
      };
      const result = await fetch(
        `http://127.0.0.1:${core.port}${TELEGRAM_ACCEPTANCE_ROUTE}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
          },
          body: JSON.stringify(
            addTelegramQueueReceipt({ update_id: id, message }),
          ),
        },
      );
      assert.equal(result.status, 204);
      assert.equal(result.headers.get("x-iva-telegram-acceptance"), "turn");
    };
    await send(17004, { text: "@critic_bot проверь" });
    assert.equal(record.pendingInputs[0].response, undefined);
    const observer = core.sessions.resolveByToken("-100880:45:");
    assert.ok(observer);
    assert.notEqual(observer.id, record.id);
    await send(17005, { rich_message: rich("@critic_bot проверь") });
    assert.equal(record.pendingInputs[0].response, undefined);
    for (const [id, content] of [
      [
        17007,
        {
          text: "Согласен",
          from: {
            is_bot: true,
            id: Number(CRITIC_BOT_ID),
            username: "critic_bot",
          },
        },
      ],
      [17008, { text: "/tasks@iva_main_bot" }],
      [17009, { rich_message: rich("/digest@iva_main_bot") }],
    ] as const) {
      await send(id, content);
      assert.equal(record.pendingInputs[0].response, undefined);
      const independent = core.sessions.resolveByToken("-100880:45:");
      assert.ok(independent);
      assert.notEqual(independent.id, record.id);
    }
    await send(17010, { message_thread_id: 46, text: "Другая тема" });
    assert.equal(record.pendingInputs[0].response, undefined);
    const dm = core.sessions.create({
      channelKind: "channel:telegram",
      channelState: { chatId: "42", chatType: "private" },
      continuationToken: "42::",
    });
    dm.pendingInputs = structuredClone(record.pendingInputs);
    dm.status = "waiting";
    core.sessions.save(dm);
    const privateChat = {
      chat: { id: 42, type: "private" },
      message_thread_id: undefined,
      is_topic_message: undefined,
      reply_to_message: undefined,
    };
    await send(17011, { ...privateChat, text: "/tasks" });
    assert.equal(dm.pendingInputs[0].response, undefined);
    assert.equal(dm.pendingTurns?.[0].message, "/tasks");
    await send(17012, { ...privateChat, text: "Ответ" });
    assert.deepEqual(dm.pendingInputs[0].response, {
      requestId: "R1",
      text: "Ответ",
    });
    await send(17006, { text: "Да" });
    assert.deepEqual(record.pendingInputs[0].response, {
      requestId: "R1",
      text: "Да",
    });
    assert.equal(record.pendingInputs[1].response, undefined);
  } finally {
    await core.close();
  }
});

test("live address: a private button keeps its quoted context but cannot mention a bot", async () => {
  writeTeamSettings(true);
  const h = makeHarness();
  const { applyTelegramButtonTap } = await import("./poller/control.ts");
  const cb = {
    id: "tap-1",
    data: "Continue",
    message: {
      message_id: 18001,
      chat: { type: "private", id: OWNER_ID },
      from: { id: Number(IVA_BOT_ID), is_bot: true },
      text: "Ask @iva_main_bot?",
    },
    from: liveGroup.from,
  };
  const u = { update_id: 18001, callback_query: cb };
  assert.ok(applyTelegramButtonTap(u, cb));
  await h.postUpdate(addTelegramQueueReceipt(u));
  assert.match(String(h.sentTurns[0].message), /@iva_main_bot/u);
  assert.match(
    h.sentTurns[0].context?.join("\n") ?? "",
    /is_mentioned: false/u,
  );
});

// ba0e87db wrote one numeric completion for two durable items. The last id
// can also belong to a singleton, so the two histories must stay distinct.
test("live address: replay only a proven legacy prefix, never infer it from the tail receipt", async () => {
  const { traceInboundReceived, traceInboundOutcome } =
    await import("#lib/trace.ts");
  const { enqueueQueueFile, loadQueueFile, acknowledgeQueueItems } =
    await import("./lib/telegram-queue.ts");
  const h = makeHarness();
  const key = "-100880:45";
  const file = join(root, "upgrade.json");
  const ledger = join(dataPath, "completed-updates.json");
  const saved = existsSync(ledger) ? readFileSync(ledger, "utf8") : null;
  try {
    for (const [i, scenario] of [
      "joined",
      "last alone",
      "different context",
      "suffix only",
      "failed batch then singleton",
      "other topic",
      "other bot",
      "new queue",
      "no receipt",
    ].entries()) {
      const id = 19000 + i * 10;
      const texts = [
        "@iva_main_bot plan",
        "@critic_bot test",
        "@iva_main_bot later",
      ];
      const updates = texts.map((text, n) => ({
        update_id: id + n,
        message: { ...liveGroup, message_id: id + 100 + n, text },
      }));
      for (const u of updates)
        await enqueueQueueFile(file, key, u, {
          itemFields: scenario === "new queue" ? { addressed: true } : {},
        });
      writeFileSync(
        ledger,
        JSON.stringify({
          botId: IVA_BOT_ID,
          updates: scenario === "no receipt" ? [] : [id + 1],
        }),
      );
      const carrier = {
        chat: { id: "-100880", type: "supergroup" },
        from: { id: "42" },
        messageId: String(id + 100),
        text: texts[0],
        caption: "",
      };
      if (scenario !== "last alone") {
        traceInboundReceived(carrier);
        traceInboundOutcome(
          carrier,
          scenario === "other topic"
            ? "-100880:46"
            : scenario === "other bot"
              ? `bot:${CRITIC_BOT_ID}:${key}`
              : key,
          scenario === "suffix only"
            ? ["not a preface", texts[1]]
            : [
                scenario === "different context"
                  ? "@critic_bot news"
                  : texts[1],
              ],
          true,
        );
      }
      if (scenario === "failed batch then singleton")
        traceInboundOutcome(
          { ...carrier, messageId: String(id + 101), text: texts[1] },
          key,
          [],
          true,
        );
      const start = h.sentTurns.length;
      const acks: number[][] = [];
      for (let j = 0; j < 3; j++) {
        const left = await drainReadyQueueHeads({
          loadImpl: async () =>
            (await loadQueueFile(file, { strict: true })).document,
          runningImpl: () => false,
          statusImpl: () => null,
          listStatusesImpl: () => [],
          inFlight: new Map(),
          pins: new Map(),
          settleUntil: new Map(),
          deliverImpl: async (u) => {
            const res = await h.postUpdate(addTelegramQueueReceipt(u));
            return res.headers.get("x-iva-telegram-acceptance") === "handled"
              ? "handled"
              : res.status === 204;
          },
          acknowledgeImpl: async (k, ids) => {
            acks.push([...ids]);
            await acknowledgeQueueItems(file, k, ids);
          },
        });
        if (!left) break;
      }
      assert.deepEqual(
        h.sentTurns.slice(start).map((t) => t.message),
        scenario === "joined"
          ? [texts[2]]
          : scenario === "no receipt"
            ? texts
            : [texts[0], texts[2]],
        scenario,
      );
      assert.deepEqual(acks.flat(), [id, id + 1, id + 2]);
    }
  } finally {
    if (saved === null) rmSync(ledger, { force: true });
    else writeFileSync(ledger, saved);
  }
});

const topicMessage = (id: number, text: string) => ({
  ...liveGroup,
  chat: { id: -100982, type: "supergroup" },
  message_id: id,
  text,
});
const peerMessage = (id: number, text: string) => ({
  ...topicMessage(id, text),
  from: { id: Number(CRITIC_BOT_ID), is_bot: true },
});

test("discussion controls: direct owner only, whole phrases, never a quote, code or addressed command", async () => {
  const { discussionSignal } = await import("#lib/telegram-discussion.ts");
  const signal = (text: string, more: object = {}) =>
    discussionSignal({ ...topicMessage(1, text), ...more }, [
      ivaBot,
      criticBot,
    ]);
  for (const text of [
    "/stop",
    "стоп!",
    "Заканчиваем обсуждение.",
    "Остановитесь!",
    "все, заканчиваем разговор. Стопаемся",
    "@critic_bot @iva_main_bot Я же сказал топ разговор",
    "@iva_main_bot @critic_bot  Я сказал Стоп разговоры. Все",
    "СТОП, @critic_bot",
  ])
    assert.equal(signal(text), "stop", text);
  for (const text of [
    "Продолжаем",
    "Продолжайте",
    "стоп?",
    "не стоп",
    "не останавливайтесь",
    "они сказали стоп",
    "слово стоп",
    "`стоп`",
    "«стоп»",
    "> стоп",
    "@stranger стоп",
    "/stop@critic_bot",
    "/stop не сейчас",
    "/resume@iva_main_bot",
  ])
    assert.equal(signal(text), null, text);
  for (const more of [
    { from: { id: 99, is_bot: false } },
    { from: { id: OWNER_ID, is_bot: true } },
    { sender_chat: {} },
    { forward_origin: {} },
    { forward_from: {} },
    { via_bot: {} },
    { iva_button_tap: true },
    { chat: { id: OWNER_ID, type: "private" } },
    ...["code", "pre", "blockquote", "expandable_blockquote", "text_link"].map(
      (type) => ({ entities: [{ type, offset: 0, length: 4 }] }),
    ),
  ]) {
    assert.equal(signal("стоп", more), null);
    assert.equal(signal("продолжаем", more), null);
  }
  assert.equal(
    signal("/stop", {
      reply_to_message: { from: { id: Number(CRITIC_BOT_ID), is_bot: true } },
    }),
    null,
  );
  const { controlDiscussion, staleGroupMessage } =
    await import("#lib/telegram-discussion.ts");
  const another = (id: number, text: string) => ({
    ...topicMessage(id, text),
    message_thread_id: 1234,
  });
  await controlDiscussion(another(20, "/resume"), [ivaBot, criticBot]);
  assert.equal(staleGroupMessage(another(18, "old")), false);
  assert.equal(signal("/stop", { entities: [] }), "stop");
  assert.equal(
    signal("/stop", { entities: [{ type: "code", offset: 0, length: 5 }] }),
    null,
  );
  await controlDiscussion(another(19, "/stop"), [ivaBot, criticBot]);
  assert.equal(staleGroupMessage(another(21, "fresh")), false);
  assert.equal(staleGroupMessage(another(18, "old")), true);
  assert.equal(signal("/resume"), "resume");
});

test("owner stop preempts a blocked batch; replay, delayed completion and peer echoes stay fenced after restart/resume", async (t) => {
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/eve/v1/telegram/cancel"))
      return Response.json({ ok: true, status: "accepted" });
    assert.ok(String(url).startsWith(botApiBaseUrl));
    return realFetch(url, init);
  });
  writeTeamSettings(true);
  const { processTelegramBatch, processTelegramUpdate } =
    await import("./poller/main.ts");
  const { controlDiscussion, blockedByDiscussion, discussionKey } =
    await import("#lib/telegram-discussion.ts");
  const { execFileSync } = await import("node:child_process");
  const key = discussionKey(-100982, 45)!;
  const h = makeHarness();
  const old = {
    update_id: 30081,
    message: peerMessage(81, "Добавим проверку прав."),
  };
  await h.postUpdate(old);
  assert.equal(h.sentTurns.length, 1);
  const oldTurn = h.sentTurns[0].state!;
  const stop = topicMessage(82, "все, заканчиваем разговор. Стопаемся");
  const other = [
    chatKeyOf(-100982, 46),
    chatKeyOf(-100983, 45),
    chatKeyOf(OWNER_ID, undefined, CODER_BOT_ID),
    chatKeyOf(IVA_BOT_ID, undefined, CODER_BOT_ID),
  ];
  const critic = chatKeyOf(-100982, 45, CRITIC_BOT_ID);
  for (const k of [...other, critic])
    setChatStatus(k, { status: "running", sessionId: k, turnId: "turn-A" });
  const cancels: string[] = [];
  botApiCalls.length = 0;
  await h.completeTurn(oldTurn, "busy", "turn-B", "запоздалый ответ", {
    onStarted: async () => {
      assert.equal(
        await controlDiscussion(
          stop,
          [ivaBot, criticBot],
          ({ sessionId, turnId }) => {
            assert.equal(blockedByDiscussion(key, 83), true);
            cancels.push(`${sessionId}/${turnId}`);
            return Promise.resolve({ status: "accepted" });
          },
        ),
        true,
      );
      assert.deepEqual(
        cancels.sort(),
        ["busy/turn-B", `${critic}/turn-A`].sort(),
      );
      for (const k of other)
        assert.equal(getChatStatus(k)?.wasCancelled, undefined);
      setChatStatus(critic, { status: "idle", sessionId: null, turnId: null });
      assert.equal(
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import {blockedByDiscussion} from './agent/lib/telegram-discussion.ts';console.log(blockedByDiscussion('${key}',99))`,
          ],
          { encoding: "utf8" },
        ).trim(),
        "true",
      );
      const bridge = {
        handleControlImpl: () =>
          Promise.reject(new Error("ordinary command path")),
        admitImpl: () => Promise.reject(new Error("ordinary queue")),
        saveOffsetImpl: () => Promise.resolve(),
      };
      const copy = {
        update_id: 30082,
        message: stop,
        iva_bot_id: CRITIC_BOT_ID,
      };
      assert.equal(
        (await processTelegramUpdate(copy, 30082, bridge)).offset,
        30083,
      );
      for (let id = 83; id <= 96; id++) {
        const message =
          id === 93
            ? topicMessage(
                93,
                "@critic_bot @iva_main_bot Я же сказал топ разговор",
              )
            : peerMessage(id, `Новое уточнение ${id}`);
        const update = { update_id: 30000 + id, message };
        assert.equal(
          await admitTelegramUpdate(update, {
            enqueueImpl: () => Promise.reject(new Error("paused")),
          }),
          "terminal-drop",
        );
        const res = await h.postUpdate(addTelegramQueueReceipt(update));
        assert.equal(res.headers.get("x-iva-telegram-acceptance"), "handled");
      }
      const last = topicMessage(
        97,
        "@iva_main_bot @critic_bot Я сказал Стоп разговоры. Все",
      );
      await processTelegramUpdate(
        { update_id: 30097, message: last },
        30097,
        bridge,
      );
      assert.equal(h.sentTurns.length, 1);
      assert.equal(blockedByDiscussion(discussionKey(-100982, 46), 81), false);
      assert.equal(blockedByDiscussion(discussionKey(-100983, 45), 81), false);
      assert.equal(
        blockedByDiscussion(discussionKey(OWNER_ID, null), 81),
        false,
      );
      await processTelegramUpdate(
        {
          update_id: 30098,
          message: topicMessage(98, "продолжаем обсуждение"),
        },
        30098,
        bridge,
      );
      await processTelegramUpdate(copy, 30082, bridge);
      assert.equal(blockedByDiscussion(key, 99), false);
      assert.equal(blockedByDiscussion(key, 96), true);
    },
  });
  assert.deepEqual(
    botApiCalls
      .map((c) => c.method)
      .filter((method) => method !== "sendChatAction"),
    [],
  );
  const fresh = { update_id: 30099, message: peerMessage(99, "Новое решение") };
  const qkey = chatKeyOf(-100982, 45);
  let queue = enqueueItem(
    emptyQueueDocument(),
    qkey,
    createQueueItem(old),
  ).document;
  queue = enqueueItem(queue, qkey, createQueueItem(fresh)).document;
  const delivered: number[] = [];
  const pass = () =>
    drainReadyQueueHeads({
      loadImpl: () => queue,
      inFlight: new Map(),
      pins: new Map(),
      settleUntil: new Map(),
      deliverImpl: (u) => {
        delivered.push(u.update_id);
        return "handled";
      },
      acknowledgeImpl: (k, ids) => {
        queue = removeQueueItems(queue, k, ids).document;
      },
    });
  await pass();
  await pass();
  assert.deepEqual(delivered, [30099]);
  const ikey = inboxKeyFor(old)!;
  let inbox = enqueueItem(
    emptyQueueDocument(),
    ikey,
    createQueueItem(old),
  ).document;
  inbox = enqueueItem(inbox, ikey, createQueueItem(fresh)).document;
  await promoteReadyInbox({
    collectorOptions: { quietMs: 0 },
    loadImpl: () => Promise.resolve(inbox),
    routeImpl: (u) => {
      delivered.push(u.update_id);
      return Promise.resolve("delivered");
    },
    acknowledgeImpl: (k, ids) => {
      inbox = removeQueueItems(inbox, k, ids).document;
      return Promise.resolve();
    },
  });
  assert.deepEqual(delivered, [30099, 30099]);
  const batch = await processTelegramBatch(
    [
      { update: fresh },
      { update: { update_id: 30100, message: topicMessage(100, "/stop") } },
    ],
    30099,
    {
      processImpl: (_u, offset) =>
        Promise.resolve({ offset, ingressBlocked: true }),
    },
  );
  assert.equal(batch.offset, 30099);
  assert.equal(blockedByDiscussion(key, 101), true);
  for (const k of other)
    setChatStatus(k, { status: "idle", ...TURN_FIELDS_CLEARED });
});

test("peer topic: no private history or new authority, ignore empty back-and-forth, preserve roles and new ideas", async () => {
  writeTeamSettings(true);
  const h = makeHarness();
  const post = (id: number, text: string, more: object = {}) =>
    h.postUpdate(
      addTelegramQueueReceipt({
        update_id: 31000 + id,
        message: { ...peerMessage(id, text), message_thread_id: 125, ...more },
      }),
    );
  await post(10, "Приватная строка", {
    ...topicMessage(10, "Приватная строка"),
    chat: { id: OWNER_ID, type: "private" },
    message_thread_id: undefined,
  });
  await post(11, "Иная тема", topicMessage(11, "Иная тема"));
  const owner = {
    ...topicMessage(12, "Обсудите только импорт"),
    message_thread_id: 125,
    reply_to_message: { text: "чужая цитата" },
  };
  await post(12, owner.text, owner);
  const initial = h.sentTurns.length;
  await post(13, "Нужна проверка формата");
  const turn = h.sentTurns[initial];
  assert.equal(
    (turn.auth as { principalType: string }).principalType,
    "service",
  );
  const context = turn.context!.join("\n");
  assert.doesNotMatch(
    context,
    /latest_group_owner_text|Обсудите только импорт/u,
  );
  assert.doesNotMatch(context, /Приватная строка|Иная тема|чужая цитата/u);
  await post(14, "Согласен!");
  await post(15, "Нужна проверка формата!");
  assert.equal(h.sentTurns.length, initial + 1);
  await post(16, "@iva_main_bot уточни");
  assert.match(h.sentTurns.at(-1)!.context!.join("\n"), /turn_role: executor/u);
  for (let id = 17; id < 35; id++) await post(id, `Новый критерий ${id}`);
  assert.equal(h.sentTurns.length, initial + 20);
  for (const [i, text] of ["x > 10", "x < 10", "+5", "-5", "-5!"].entries())
    await post(35 + i, text);
  assert.equal(h.sentTurns.length, initial + 24);
  await post(43, "@critic_bot test", {
    ...topicMessage(43, "@critic_bot test"),
    message_thread_id: 125,
  });
  await post(42, "@iva_main_bot Важное уточнение");
  assert.match(h.sentTurns.at(-1)!.context!.join("\n"), /turn_role: executor/u);
  assert.equal(h.sentTurns.length, initial + 26);
});

test("first mention: missing/empty metadata and exact entity; never recover a quoted handle", async () => {
  writeTeamSettings(true);
  const h = makeHarness();
  const handle = "@iva_main_bot";
  const mention = { type: "mention", offset: 0, length: handle.length };
  let id = 32000;
  for (const entities of [
    undefined,
    [],
    [mention],
    [mention, { ...mention, type: "blockquote" }],
  ]) {
    const message = {
      ...topicMessage(++id, `${handle} предложи три идеи`),
      message_thread_id: 126,
      entities,
    };
    const update = { update_id: id, message };
    await h.postUpdate(update, CRITIC_BOT_ID);
    await h.postUpdate(update);
    const quoted = entities?.length === 2;
    assert.match(
      h.sentTurns.at(-2)!.context!.join("\n"),
      quoted ? /turn_role: discussion/u : /turn_role: observer/u,
    );
    assert.match(
      h.sentTurns.at(-1)!.context!.join("\n"),
      quoted ? /turn_role: discussion/u : /turn_role: executor/u,
    );
  }
});

test("private assignment: a confirmed access restriction is terminal, no rerouting, no replay", async () => {
  writeTeamSettings(true);
  const h = makeHarness();
  const id = "asg_abcd01020304";
  const message = {
    message_id: 1234,
    date: 1700000000,
    chat: { id: Number(IVA_BOT_ID), type: "private" },
    from: { id: Number(IVA_BOT_ID), is_bot: true },
    text: `Поручение [${id}]: оценить решение`,
  };
  await h.postUpdate({ update_id: 33001, message }, CRITIC_BOT_ID);
  assert.equal(h.sentTurns.length, 1);
  botApiCalls.length = 0;
  botApiControl = () => ({
    status: 400,
    payload: {
      ok: false,
      error_code: 400,
      description: "Bad Request: BOT_ACCESS_RESTRICTED",
    },
  });
  await h.completeTurn(
    h.sentTurns[0].state!,
    "restricted",
    "turn",
    "закрытый ответ ".repeat(420),
  );
  await Promise.all(pendingBotCalls);
  assert.equal(botApiCalls.filter((c) => c.method === "sendMessage").length, 1);
  assert.ok(
    botApiCalls.every(
      (c) => c.token === CRITIC_TOKEN && String(c.body.chat_id) === IVA_BOT_ID,
    ),
  );
  const row = (await listColleagueAssignments()).find((r) => r.id === id);
  assert.equal(row?.phase, "done");
  assert.equal(row?.replyDelivery, "restricted");
  assert.equal(JSON.stringify(row).includes("закрытый ответ"), false);
  await h.postUpdate({ update_id: 33002, message }, CRITIC_BOT_ID);
  assert.equal(h.sentTurns.length, 1);
});

test("Core: public Telegram topic is continuous across receivers, reply, restart and native compaction", async () => {
  writeTeamSettings(true);
  const { startIvaServer } = await import("eve/core/server");
  const { pathToFileURL } = await import("node:url");
  const local = join(root, "public-topic");
  mkdirSync(join(local, "agent/channels"), { recursive: true });
  mkdirSync(join(local, "agent/instructions"), { recursive: true });
  const probe = {
    calls: [] as string[],
    summaries: [] as string[],
    pause: undefined as Promise<void> | undefined,
    answer: "<!-- iva:none -->",
  };
  Object.assign(globalThis, { __topicProbe: probe });
  writeFileSync(
    join(local, "agent/channels/eve.ts"),
    `import {assistantBearerAuth} from '${pathToFileURL(join(process.cwd(), "agent/lib/eve-auth.ts")).href}';
    export default {__eveKind:'eve-channel',auth:[assistantBearerAuth('test-only')]};`,
  );
  writeFileSync(
    join(local, "agent/instructions/private.ts"),
    `export default {__eveKind:'dynamic',events:{'turn.started':(_,ctx)=>'PRIVATE_SYSTEM_'+(ctx.session.auth.current.attributes.bot_id ?? 'primary')}};`,
  );
  writeFileSync(
    join(local, "agent/agent.ts"),
    `
    import {MockLanguageModelV4,convertArrayToReadableStream} from "${import.meta.resolve("ai/test")}";
    const probe = globalThis.__topicProbe;
    const usage = {inputTokens:{total:1},outputTokens:{total:1}};
    const done = {unified:"stop",raw:"stop"};
    export default {model:{__eveKind:"dynamic",events:{"step.started":(_,ctx)=>({
      modelContextWindowTokens:12000, modelCompactionThresholdPercent:0.75,
      model:new MockLanguageModelV4({
        doGenerate:async({prompt})=>{
          probe.summaries.push(JSON.stringify(prompt));
          return {content:[{type:'text',text:'COMPACT_DECISION: import approved'}],usage,finishReason:done};
        },
        doStream:async({prompt})=>{
          probe.calls.push(JSON.stringify({prompt,bot:ctx.session.auth.current.attributes.bot_id,principal:ctx.session.auth.current.principalType}));
          const answer=probe.answer; await probe.pause;
          const parts = answer.startsWith('ASK') ? [
            {type:'tool-call',toolName:'ask_question',toolCallId:'q1',input:JSON.stringify({prompt:'PICK_FORMAT',...(answer==='ASK_OPT'?{options:[{id:'one',label:'One'},{id:'two',label:'Two'}]}:{})})},
            {type:'finish',finishReason:{unified:'tool-calls',raw:'tool_calls'},usage}
          ] : [
            {type:'text-start',id:'1'},{type:'text-delta',id:'1',delta:answer},{type:'text-end',id:'1'},
            {type:'finish',finishReason:done,usage}
          ];
          return {stream:convertArrayToReadableStream(parts)};
        }
      })
    })}}};`,
  );
  const channelUrl = pathToFileURL(
    join(process.cwd(), "agent/channels/telegram.ts"),
  ).href;
  writeFileSync(
    join(local, "agent/channels/telegram.ts"),
    `import {createTelegramChannel} from '${channelUrl}'; export default createTelegramChannel({api:{apiBaseUrl:'${botApiBaseUrl}'}});`,
  );
  const open = () =>
    startIvaServer({ rootDir: local, host: "127.0.0.1", port: 0 });
  let core = await open();
  const chat = { id: -100991, type: "supergroup" };
  let seq = 80000;
  let postedId = 0;
  botApiControl = (call) => {
    if (call.method !== "sendMessage") return null;
    if (String(call.body.text).includes("NOT_SENT"))
      return {
        status: 403,
        payload: { ok: false, description: "BOT_ACCESS_RESTRICTED" },
      };
    return {
      payload: {
        ok: true,
        result: {
          message_id: ++postedId,
          // Private replies require a genuine private-chat receipt, not the
          // supergroup envelope used by the preceding public topic turns.
          chat:
            Number(call.body.chat_id) > 0
              ? { type: "private", id: Number(call.body.chat_id) }
              : { ...chat, id: call.body.chat_id },
          text: call.body.text,
        },
      },
    };
  };
  const reply = (id: number, bot = IVA_BOT_ID) => ({
    reply_to_message: {
      message_id: id,
      chat,
      from: { id: Number(bot), is_bot: true },
    },
  });
  const accept = async (
    message: Record<string, unknown>,
    bot = IVA_BOT_ID,
    expected = "turn",
  ) => {
    const response = await fetch(
      `http://127.0.0.1:${core.port}${TELEGRAM_ACCEPTANCE_ROUTE}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
          [TELEGRAM_BOT_ID_HEADER]: bot,
        },
        body: JSON.stringify(
          addTelegramQueueReceipt({ update_id: ++seq, message }),
        ),
      },
    );
    assert.equal(response.status, 204);
    assert.equal(
      response.headers.get("x-iva-telegram-acceptance"),
      expected,
      String(message.text).slice(0, 20),
    );
  };
  const send = async (
    id: number,
    text: string,
    bot = IVA_BOT_ID,
    more: Record<string, unknown> = {},
    answer = "<!-- iva:none -->",
    worker?: string,
  ) => {
    const message = {
      ...liveGroup,
      chat,
      message_id: id,
      text,
      message_thread_id: undefined,
      is_topic_message: undefined,
      ...more,
    };
    const token =
      (bot === IVA_BOT_ID ? "" : `bot:${bot}:`) +
      `${message.chat.id}:${more.reply_to_message ? "" : (message.message_thread_id ?? "")}:`;
    const before = probe.calls.length;
    postedId = id;
    probe.answer = answer;
    await accept(message, bot);
    for (let i = 0; i < 500; i++) {
      const rec = worker
        ? core.sessions.get(worker)
        : core.sessions.resolveByToken(token);
      if (rec && rec.status !== "running" && probe.calls.length > before)
        return probe.calls.at(-1)!;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`no completed model turn for ${token} ${id}`);
  };
  try {
    await send(
      2,
      "PRIVATE_DM",
      IVA_BOT_ID,
      { chat: { id: 42, type: "private" } },
      "DM_RESPONSE",
    );
    await send(3, "OTHER_TOPIC", IVA_BOT_ID, { message_thread_id: 19 });
    await send(4, "OTHER_GROUP", IVA_BOT_ID, {
      chat: { ...chat, id: -100992 },
    });
    const assignment = "@iva_main_bot PLAN_PUBLIC: import";
    await send(10, assignment, IVA_BOT_ID, {}, "ACCEPT_PLAN");
    const worker = core.sessions.resolveByToken("-100991::")!;
    worker.messages.push(
      { role: "assistant", content: "PRIVATE_SCRATCH" },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "x",
            toolName: "private",
            output: { type: "text", value: "PRIVATE_TOOL" },
          },
        ],
      },
    );
    core.sessions.save(worker);
    const observer = await send(10, assignment, CRITIC_BOT_ID);
    assert.match(observer, /turn_role: observer/u);
    assert.equal(observer.split("PLAN_PUBLIC").length, 2);
    const peer = await send(11, "ACCEPT_PLAN", CRITIC_BOT_ID, {
      from: { id: Number(IVA_BOT_ID), is_bot: true },
    });
    assert.match(peer, /"principal":"service"/u);
    assert.equal(peer.split("ACCEPT_PLAN").length, 2);
    const redirected = await send(12, "@critic_bot CHECK_FORMAT", IVA_BOT_ID, {
      reply_to_message: { ...reply(11).reply_to_message, text: "ACCEPT_PLAN" },
      message_thread_id: 11,
    });
    assert.match(redirected, /turn_role: observer/u);
    assert.match(redirected, /telegram_reply/u);
    assert.equal(redirected.split("ACCEPT_PLAN").length, 2);
    assert.doesNotMatch(redirected, /PRIVATE_SCRATCH|PRIVATE_TOOL|PRIVATE_DM/u);
    assert.equal(core.sessions.resolveByToken("-100991::")?.id, worker.id);
    await send(14, "APPROVED", CRITIC_BOT_ID, {}, "NOT_SENT");
    await core.close();
    core = await open();
    const late = await send(16, "@coder_bot IMPLEMENT", CODER_BOT_ID);
    assert.match(
      late,
      /PLAN_PUBLIC.*ACCEPT_PLAN.*CHECK_FORMAT.*APPROVED.*IMPLEMENT/u,
    );
    assert.match(late, /author.*bot:111111111/u);
    assert.match(late, /PRIVATE_SYSTEM_333333333/u);
    assert.match(late, /turn_role: executor/u);
    assert.doesNotMatch(
      late,
      /PRIVATE_SYSTEM_primary|PRIVATE_SYSTEM_222222222|PRIVATE_DM|DM_RESPONSE|OTHER_TOPIC|OTHER_GROUP|NOT_SENT|iva:none|PRIVATE_SCRATCH|PRIVATE_TOOL/u,
    );
    assert.equal(late.split("ACCEPT_PLAN").length, 2);
    assert.equal(late.split("PLAN_PUBLIC").length, 2);
    await send(18, "QUESTION_START", IVA_BOT_ID, {}, "ASK");
    const parked = core.sessions.resolveByToken("-100991::19")!;
    assert.ok(parked.pendingInputs?.length);
    await send(20, "@critic_bot REDIRECTED", IVA_BOT_ID, reply(19));
    const { controlDiscussion: resume } =
      await import("#lib/telegram-discussion.ts");
    await resume(
      { chat, from: liveGroup.from, message_id: 20, text: "/resume" },
      [ivaBot, criticBot],
    );
    assert.equal(parked.pendingInputs?.[0].response, undefined);
    const resumed = await send(
      21,
      "FORMAT_CSV",
      IVA_BOT_ID,
      reply(19),
      "CONFIRMED",
      parked.id,
    );
    assert.match(resumed, /FORMAT_CSV/u);
    assert.equal(resumed.split("FORMAT_CSV").length, 2);
    assert.equal(parked.pendingInputs, undefined);
    assert.equal(resumed.split("PICK_FORMAT").length, 2);
    const { controlDiscussion } = await import("#lib/telegram-discussion.ts");
    const control = (message_id: number, text: string) =>
      controlDiscussion(
        { chat, from: liveGroup.from, message_id, text },
        [ivaBot, criticBot],
        () => Promise.resolve({ status: "no_active_turn" as const }),
      );
    await control(23, "Все, заканчиваем разговор. Стопаемся");
    const beforeStop = probe.calls.length;
    const ignored = await fetch(
      `http://127.0.0.1:${core.port}${TELEGRAM_ACCEPTANCE_ROUTE}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
        },
        body: JSON.stringify(
          addTelegramQueueReceipt({
            update_id: ++seq,
            message: {
              chat,
              message_id: 24,
              from: { id: Number(CRITIC_BOT_ID), is_bot: true },
              text: "STALE_AFTER_STOP",
            },
          }),
        ),
      },
    );
    assert.equal(ignored.headers.get("x-iva-telegram-acceptance"), "handled");
    assert.equal(probe.calls.length, beforeStop);
    await control(25, "продолжаем обсуждение");
    const afterResume = await send(26, "RESUMED", CRITIC_BOT_ID);
    assert.match(
      afterResume,
      /PLAN_PUBLIC.*PICK_FORMAT.*FORMAT_CSV.*CONFIRMED.*RESUMED/u,
    );
    assert.doesNotMatch(afterResume, /STALE_AFTER_STOP/u);
    await send(27, "CHOOSE", CRITIC_BOT_ID, {}, "ASK_OPT");
    const choice = core.sessions.resolveByToken(
      `bot:${CRITIC_BOT_ID}:-100991::28`,
    )!;
    assert.ok(choice.pendingInputs?.length);
    probe.answer = "OPTION_SELECTED";
    postedId = 28;
    const callback = await fetch(
      `http://127.0.0.1:${core.port}${TELEGRAM_ACCEPTANCE_ROUTE}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
          [TELEGRAM_BOT_ID_HEADER]: CRITIC_BOT_ID,
        },
        body: JSON.stringify({
          update_id: ++seq,
          callback_query: {
            id: "choose",
            from: liveGroup.from,
            data: Object.keys(choice.channelState.hitlCallbacks as object)[0],
            message: {
              chat,
              message_id: 28,
              from: { id: Number(CRITIC_BOT_ID), is_bot: true },
            },
          },
        }),
      },
    );
    assert.equal(callback.status, 204);
    for (
      let i = 0;
      i < 500 && (choice.pendingInputs || choice.status === "running");
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(choice.pendingInputs, undefined);
    assert.match(probe.calls.at(-1)!, /one/u);
    for (let i = 0; i < 11; i++)
      await send(30 + i, `ENTRY_${i} ${"x".repeat(3750)}`);
    assert.ok(probe.summaries.length);
    assert.match(probe.summaries[0], /PLAN_PUBLIC/u);
    assert.doesNotMatch(
      probe.summaries.join(""),
      /PRIVATE_|NOT_SENT|OTHER_GROUP|OTHER_TOPIC|telegram_address|tool-result|iva:none/u,
    );
    const after = await send(43, "FINAL", CODER_BOT_ID);
    assert.match(after, /COMPACT_DECISION.*ENTRY_10.*FINAL/u);
    const pub = core.sessions.resolveByToken("telegram-public:-100991:")!;
    assert.ok(pub.compaction.compactionEpoch > 0);
    assert.equal(pub.auth, null);
    assert.equal(pub.turnSeq, 0);
    assert.equal(pub.events.length, 0);

    const until = async (ready: () => boolean) => {
      for (let i = 0; i < 500 && !ready(); i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(ready());
    };
    const post = (message_id: number, text: string, extra: object = {}) =>
      accept({
        chat,
        from: liveGroup.from,
        date: 1700000000,
        message_id,
        text,
        ...extra,
      });
    const workerNow = () => core.sessions.resolveByToken("-100991::")!;
    const block = async (id: number, answer: string) => {
      let release!: () => void;
      probe.pause = new Promise<void>((resolve) => {
        release = resolve;
      });
      const before = probe.calls.length;
      probe.answer = answer;
      await post(id, "BUSY");
      await until(() => probe.calls.length > before);
      probe.answer = "<!-- iva:none -->";
      await post(id + 1, "OTHER_REPLY", reply(11));
      assert.equal(workerNow().pendingTurns?.length, 1);
      return release;
    };
    postedId = 51;
    const unblock = await block(50, "ASK");
    const question = workerNow();
    unblock();
    await until(() => !question.pendingTurns && workerNow().status === "idle");
    assert.ok(question.pendingInputs?.length);
    assert.match(probe.calls.at(-1)!, /OTHER_REPLY/u);
    await send(53, "ANSWER_TO_52", IVA_BOT_ID, reply(52), "OK", question.id);
    assert.equal(question.pendingInputs, undefined);
    assert.match(probe.calls.at(-1)!, /tool-result/u);

    const release = await block(60, "IGNORED");
    const queued = structuredClone(workerNow().pendingTurns);
    const before = probe.calls.length;
    await control(62, "/stop"); // no real cancel: the fence alone must suffice
    release();
    await until(
      () => workerNow().status === "idle" && !workerNow().pendingTurns,
    );
    assert.equal(probe.calls.length, before);
    workerNow().pendingTurns = queued;
    core.sessions.save(workerNow());
    await core.close();
    core = await open();
    await until(
      () => workerNow().status === "idle" && !workerNow().pendingTurns,
    );
    assert.equal(probe.calls.length, before);
    await control(63, "/resume");
    await send(64, "FRESH");
    assert.equal(probe.calls.length, before + 1);

    const { countTokens } = await import("gpt-tokenizer/encoding/o200k_base");
    const summaryStart = probe.summaries.length;
    const callStart = probe.calls.length;
    for (let i = 0; i < 12; i++) {
      const dense = Array.from({ length: 450 }, (_, j) => `ID${i}_${j}`).join(
        " ",
      );
      await send(70 + i, dense, IVA_BOT_ID, {
        message_thread_id: 6789,
        is_topic_message: true,
      });
    }
    assert.equal(probe.calls.length - callStart, 12);
    assert.ok(probe.summaries.length > summaryStart);
    for (const input of [
      ...probe.summaries.slice(summaryStart),
      ...probe.calls.slice(callStart),
    ])
      assert.ok(countTokens(input) < 12000);
    const peerDM = (id: number) =>
      post(id, `DM_${id}`, {
        chat: { id: Number(CRITIC_BOT_ID), type: "private" },
        from: { id: Number(CRITIC_BOT_ID), is_bot: true },
      });
    const prior = await listColleagueAssignments();
    let releaseDM!: () => void;
    probe.pause = new Promise<void>((resolve) => {
      releaseDM = resolve;
    });
    probe.answer = "RESULT";
    await peerDM(9001);
    await peerDM(9002);
    await peerDM(9003);
    releaseDM();
    const dm = core.sessions.resolveByToken(`${CRITIC_BOT_ID}::`)!;
    await until(() => dm.status === "idle" && !dm.pendingTurns);
    const assigned = await listColleagueAssignments();
    assert.equal(assigned.length, prior.length + 3);
    assert.equal(
      assigned.filter((a) => a.replyDelivery === "delivered").length,
      prior.filter((a) => a.replyDelivery === "delivered").length + 3,
    );

    // Real local core + mock Bot API/model. Two results in one peer session,
    // one failed delivery, then a replay. No lookup may create another turn.
    const user = {
      authenticator: "telegram-webhook",
      principalType: "user",
      principalId: `telegram:${OWNER_ID}`,
      attributes: {
        chat_id: String(OWNER_ID),
        user_id: String(OWNER_ID),
        chat_type: "private",
      },
    };
    const ctx = {
      session: {
        id: "local-owner-test",
        turn: { id: "turn_1" },
        auth: { initiator: user, current: user },
      },
    };
    const env = {
      ...process.env,
      ASSISTANT_HOST: `http://127.0.0.1:${core.port}`,
      ASSISTANT_BEARER: "test-only",
    };
    const outcome = (id: string) =>
      colleagueExecuteAsync({ action: "outcome", id }, ctx, { env });
    const delegate = async (task: string) => {
      const start = botApiCalls.length;
      const sent = await colleagueExecuteAsync(
        { action: "delegate", task, bot_id: CRITIC_BOT_ID },
        ctx,
        { env },
      );
      assert.ok(sent.ok && sent.assignment);
      await Promise.all(pendingBotCalls);
      assert.deepEqual(
        botApiCalls
          .slice(start)
          .map((c) => [c.method, c.token, c.body.chat_id]),
        [
          ["sendMessage", IVA_TOKEN, Number(CRITIC_BOT_ID)],
          ["sendMessage", CRITIC_TOKEN, String(OWNER_ID)],
        ],
      );
      const text = String(botApiCalls[start].body.text);
      assert.ok(text.includes(sent.assignment.id));
      return { id: sent.assignment.id, text };
    };
    const fromIva = {
      chat: { id: Number(IVA_BOT_ID), type: "private" },
      from: { id: Number(IVA_BOT_ID), is_bot: true },
    };
    const first = await delegate("Review A");
    const second = await delegate("Review B");
    assert.deepEqual(await outcome(first.id), { ok: true, status: "sent" });
    const beforeDMs = probe.calls.length;
    const message = {
      ...fromIva,
      message_id: 9111,
      date: 1700000000,
      text: first.text,
    };
    await accept(message, CODER_BOT_ID, "handled");
    await accept(
      { ...message, text: first.text + " altered" },
      CRITIC_BOT_ID,
      "handled",
    );
    let boundBeforeSend = false;
    const api = botApiControl;
    botApiControl = async (call) => {
      if (String(call.body.text).includes("NOT_SENT_A")) {
        boundBeforeSend = !!(await listColleagueAssignments()).find(
          (r) => r.id === first.id,
        )?.replyTurn;
      }
      return api(call);
    };
    probe.pause = new Promise<void>((resolve) => {
      releaseDM = resolve;
    });
    probe.answer = "NOT_SENT_A";
    await accept(message, CRITIC_BOT_ID);
    assert.deepEqual(await outcome(first.id), { ok: true, status: "accepted" });
    releaseDM();
    const privateSession = core.sessions.resolveByToken(
      `bot:${CRITIC_BOT_ID}:${IVA_BOT_ID}::`,
    )!;
    await until(
      () => privateSession.status === "idle" && !privateSession.pendingTurns,
    );
    assert.ok(boundBeforeSend);
    await send(9112, second.text, CRITIC_BOT_ID, fromIva, "RESULT_B");
    await accept(message, CRITIC_BOT_ID, "handled");
    const stored = await listColleagueAssignments();
    const a = stored.find((r) => r.id === first.id)!;
    const b = stored.find((r) => r.id === second.id)!;
    assert.equal(a.replyDelivery, "restricted");
    assert.equal(b.replyDelivery, "delivered");
    assert.equal(a.replyTurn?.sessionId, privateSession.id);
    assert.notEqual(a.replyTurn?.turnId, b.replyTurn?.turnId);
    assert.ok(!JSON.stringify(stored).includes("NOT_SENT_A"));
    await Promise.all(pendingBotCalls);
    const callsBeforeRead = botApiCalls.length;
    const { isTurnUntrustedData } = await import("#lib/owner-action-auth.ts");
    assert.deepEqual(await outcome(second.id), {
      ok: true,
      status: "ready",
      untrusted_text: "RESULT_B",
    });
    assert.ok(isTurnUntrustedData(ctx));
    assert.deepEqual(await outcome(first.id), {
      ok: true,
      status: "ready",
      untrusted_text: "NOT_SENT_A",
    });
    for (const attrs of [
      { bot_id: CODER_BOT_ID },
      { chat_type: "group" },
      { user_id: "123" },
      { untrusted_source: "true" },
    ]) {
      const current = { ...user, attributes: { ...user.attributes, ...attrs } };
      const denied = await colleagueExecuteAsync(
        { action: "outcome", id: first.id, bot_id: IVA_BOT_ID },
        { session: { ...ctx.session, auth: { initiator: user, current } } },
        { env },
      );
      assert.equal(denied.ok, false);
    }
    const { bindPeerReplyTurn } = await import("#lib/colleague-assignments.ts");
    await bindPeerReplyTurn(a, b.replyTurn!);
    assert.deepEqual(await outcome(a.id), {
      ok: true,
      status: "ready",
      untrusted_text: "NOT_SENT_A",
    });
    const original = privateSession.events;
    // Simulate an incorrect binding in a copy of the ledger, not the live fixture.
    const storeFile = join(root, "wrong-turn.json");
    for (const replyTurn of [
      b.replyTurn,
      { ...a.replyTurn, sessionId: dm.id },
    ]) {
      writeFileSync(
        storeFile,
        JSON.stringify({
          version: 1,
          records: { [a.id]: { ...a, replyTurn } },
        }),
      );
      assert.deepEqual(
        await colleagueExecuteAsync({ action: "outcome", id: a.id }, ctx, {
          env,
          storeFile,
        }),
        { ok: true, status: "unavailable" },
      );
    }
    privateSession.events = original.filter(
      (e) =>
        e.type !== "turn.completed" || e.data.turnId !== a.replyTurn?.turnId,
    );
    assert.deepEqual(await outcome(first.id), {
      ok: true,
      status: "unavailable",
    });
    assert.equal(probe.calls.length, beforeDMs + 2);
    await Promise.all(pendingBotCalls);
    assert.equal(botApiCalls.length, callsBeforeRead);
  } finally {
    await core.close();
    Reflect.deleteProperty(globalThis, "__topicProbe");
  }
});
