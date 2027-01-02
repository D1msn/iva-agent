import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyGeneral, ROUTE_POLICY } from "./general-model.ts";

void test("classifier: configured model via AI SDK, one no-tool request, no Iva context", async (t) => {
  Object.assign(process.env, {
    MODEL_PROVIDER: "custom",
    CUSTOM_MODEL: "fixture-router",
    CUSTOM_BASE_URL: "https://fixture.invalid/v1",
  });
  let calls = 0;
  const input = JSON.stringify({
    profiles: [
      {
        slot: 1,
        project: "Control Center",
        description: "Навигация по вложенным проектам",
      },
    ],
    message: "Доработай навигацию по вложенным проектам",
  });
  const output = '{"purpose":"request","intent":"reuse","slots":[1]}';
  t.mock.method(globalThis, "fetch", (url: unknown, init: RequestInit) => {
    calls++;
    assert.equal(url, "https://fixture.invalid/v1/chat/completions");
    assert.ok(typeof init.body === "string");
    const request = JSON.parse(init.body) as Record<string, unknown>;
    assert.equal(request.model, "fixture-router");
    assert.equal(request.tools, undefined);
    assert.equal(request.max_tokens, 512);
    assert.deepEqual(request.messages, [
      { role: "system", content: ROUTE_POLICY },
      { role: "user", content: input },
    ]);
    return Promise.resolve(
      Response.json({
        id: "fixture",
        created: 10,
        model: "fixture-router",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: output },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 110, completion_tokens: 10, total_tokens: 120 },
      }),
    );
  });
  assert.equal(await classifyGeneral(input, AbortSignal.timeout(6000)), output);
  assert.equal(calls, 1);
});
