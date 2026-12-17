import assert from "node:assert/strict";
import test from "node:test";
import { syncBdClientesCsv } from "../supabase/daily-sync.js";
import { dispatchGreetings } from "./welcome.js";

Object.assign(process.env, {
  SERVOPA_CPF_CNPJ: "test", SERVOPA_SENHA: "test",
  SUPABASE_URL: "https://database.test", SUPABASE_SERVICE_ROLE_KEY: "test",
  ZAPI_BASE_URL: "https://whatsapp.test", ZAPI_INSTANCE_ID: "test",
  ZAPI_INSTANCE_TOKEN: "test", ZAPI_CLIENT_TOKEN: "test",
});

test("welcome: bootstrap, CPF/CNPJ, multiple contracts, replay, missing phone and uncertain send", async t => {
  const date = "2026-12-17";
  const csv = "NM_CPFCNPJ_CONSORCIADO;NM_CONSORCIADO\n12345678901;Ana";
  const incoming = csv + "\n12.345.678/0001-90;Beta";
  let previous: object[] = [];
  const active = ["12345678901", "12345678000190", "12345678000190"].map((doc, i) => ({
    nr_contrato: String(i), nm_cpfcnpj_consorciado: doc, nm_consorciado: "BETA",
    cd_whatsapp: "",
  }));
  const logs: Record<string, string>[] = [];
  let sends = 0;
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const body = JSON.parse(String(init.body ?? "null"));
    if (init.method !== "GET") writes++;
    if (url.pathname.endsWith("/bd_clientes")) {
      if (body) previous = body;
      return Response.json(previous);
    }
    if (url.pathname.endsWith("/bd_producao")) return Response.json(active);
    if (url.pathname.endsWith("/send-text")) {
      sends++;
      assert.equal(body.phone, "5511999990001");
      assert.match(body.message, /Boas-vindas/);
      return Response.json(sends === 1 ? { messageId: "sent-id" } : {});
    }
    assert.ok(url.pathname.endsWith("/reminder_logs"));
    if (init.method === "POST") {
      assert.equal(body.length, 1);
      logs.push({ id: "1", ...body[0] });
    }
    if (init.method === "PATCH") {
      assert.equal(url.searchParams.get("status"), "eq." + logs[0].status);
      Object.assign(logs[0], body);
      return Response.json(logs);
    }
    return Response.json(logs.filter(row => row.status !== "sent"));
  });
  assert.equal((await syncBdClientesCsv(csv, date)).welcomeQueued, 0);
  previous = [{ nm_cpfcnpj_consorciado: "123.456.789-01" }];
  assert.equal((await syncBdClientesCsv(incoming, date)).welcomeQueued, 1);
  assert.equal(logs[0].nr_contrato, "1");
  assert.equal((await syncBdClientesCsv(incoming, date)).welcomeQueued, 0);
  assert.equal((await dispatchGreetings(false, date)).skippedCount, 1);
  active[2].cd_whatsapp = "(11) 99999-0001";
  const before = writes;
  assert.equal((await dispatchGreetings(true, date)).dryRunCount, 1);
  assert.equal(writes, before);
  assert.equal((await dispatchGreetings(false, date)).sentCount, 1);
  assert.equal(logs[0].external_message_id, "sent-id");
  await dispatchGreetings(false, date);
  assert.equal(sends, 1);
  logs[0].status = "pending";
  assert.equal((await dispatchGreetings(false, date)).errorCount, 1);
  assert.equal(logs[0].status, "failed");
  await dispatchGreetings(false, date);
  assert.equal(sends, 2);
});
