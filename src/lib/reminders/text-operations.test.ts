import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { getConfig } from "../config.js";
import { runTextReminderWorkflow } from "./shared.js";

Object.assign(process.env, {
  SERVOPA_TEXT_OPERATIONS: "true", SERVOPA_CPF_CNPJ: "fixture", SERVOPA_SENHA: "fixture",
  SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "fixture",
  ZAPI_BASE_URL: "https://messages.test", ZAPI_INSTANCE_ID: "test",
  ZAPI_INSTANCE_TOKEN: "fixture", ZAPI_CLIENT_TOKEN: "fixture",
});

function setup(t: TestContext, failure = "") {
  const token = "12345678-0000-4000-8000-000000000001";
  const calls: string[] = [];
  let state = "pending";
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const name = new URL(input).pathname.split("/").at(-1)!;
    if (init?.method === "GET" && name === "reminder_logs") {
      return Response.json(failure === "legacy"
        ? [{ idempotency_key: "contemplation:TEST:2026-12-16", status: "sent" }] : []);
    }
    calls.push(name);
    const body = JSON.parse(String(init?.body));
    if (name === "reserve_text_reminder") {
      assert.match(body.p_key, /^[a-f0-9]{64}$/);
      if (failure === "reserve") return new Response(null, { status: 503 });
      if (state !== "pending") return Response.json(state);
      state = "reserved";
      return Response.json(token);
    }
    if (name === "send-text") {
      if (failure === "timeout") throw new Error("timeout");
      return Response.json(failure === "no-id" ? {} : { messageId: "accepted" });
    }
    if (name === "finish_text_reminder") {
      assert.equal(body.p_token, token);
      if (failure === "finish") return Response.json(false);
      state = body.p_external_id === "accepted" ? "completed" : "uncertain";
      return Response.json(true);
    }
    if (name === "reminder_logs" && failure !== "log") return Response.json(body);
    return new Response(null, { status: 500 });
  });
  const run = (dryRun = false, reminderType = "contemplation") => runTextReminderWorkflow({
    payload: { dryRun }, reminderType, referenceDate: "2026-12-16",
    requiredCustomerKeys: ["contract"], fetchCustomers: async () => [{ contract: "TEST" }],
    getContract: row => row.contract, getName: () => "Teste", getPhoneValue: () => "5511999990001",
    buildMessage: () => "Teste", zapiConfig: getConfig().zapi, label: "Test", logger: { log() {} },
  });
  return { run, calls, state: () => state };
}

test("preview and existing terminal logs never reserve or send", async t => {
  const { run, calls } = setup(t, "legacy");
  assert.equal((await run(true, "birthday")).dryRunCount, 1);
  assert.equal((await run()).alreadyProcessedCount, 1);
  assert.deepEqual(calls, []);
});

test("concurrent birthday runs attempt delivery only once", async t => {
  const { run, calls } = setup(t);
  const results = await Promise.all([run(false, "birthday"), run(false, "birthday")]);
  assert.equal(results.reduce((sum, r) => sum + r.sentCount, 0), 1);
  assert.equal(calls.filter(c => c === "send-text").length, 1);
  assert.equal(calls.filter(c => c === "reminder_logs").length, 1);
});

for (const [failure, expected] of Object.entries({
  timeout: "uncertain", "no-id": "uncertain", log: "completed", finish: "reserved", reserve: "pending",
})) {
  test(`${failure}: no blind resend or conflicting log`, async t => {
    const { run, calls, state } = setup(t, failure);
    const result = await run();
    assert.equal(result.errorCount, 1);
    assert.equal(result.results.length, 1);
    assert.equal(state(), expected);
    await run();
    assert.equal(calls.filter(c => c === "send-text").length, failure === "reserve" ? 0 : 1);
    assert.equal(calls.filter(c => c === "reminder_logs").length, failure === "log" ? 1 : 0);
  });
}
