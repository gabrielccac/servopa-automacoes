import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { CustomerPaymentInstallment } from "../servopa/customer-payment-info.js";
import { dispatchPaymentReminders, type PendingPaymentReminder } from "./payment-notifications.js";
import { SECOND_COPY_BUTTON_ID } from "./payment-second-copy.js";
import type { UpsertReminderLogInput } from "../supabase/reminder-logs.js";
import type { ZApiSendButtonActionsInput } from "../whatsapp/zapi.js";

const phone = "5511999990001";
const origin = "https://www.consorcioservopa.com.br";
const zapi = {
  baseUrl: "https://whatsapp.test",
  clientToken: "test",
  instanceId: "test",
  instanceToken: "test",
  executionSummaryPhone: null,
  restoreDeliveryWebhookUrl: null,
  deliveryWaitTimeout: "1m",
};
const logger = { warn: () => {}, error: () => {} };

Object.assign(process.env, {
  SERVOPA_EFFECTS: "false",
  SERVOPA_CPF_CNPJ: "test",
  SERVOPA_SENHA: "test",
  SUPABASE_URL: "https://database.test",
  SUPABASE_SERVICE_ROLE_KEY: "test",
  ZAPI_INSTANCE_ID: "test",
  ZAPI_INSTANCE_TOKEN: "test",
  ZAPI_CLIENT_TOKEN: "test",
});

function reminder(contract: string, options: { date?: string; type?: string } = {}): PendingPaymentReminder<string> {
  const date = options.date ?? "2026-11-16";
  const type = options.type ?? "payment_due_d2";
  return {
    context: contract,
    phone,
    quota: `1575.${contract}-0`,
    message: `Lembrete da cota ${contract}`,
    boleto: { nr_parcela: 6, ds_tipo: "Normal", boleto_url: null, pix_url: null } as CustomerPaymentInstallment,
    refreshLinks: async () => {},
    log: {
      idempotency_key: `${type}:${contract}:${date}`,
      nr_contrato: contract,
      nm_consorciado: "Cliente de teste",
      cd_whatsapp: phone,
      reminder_type: type,
      reference_date: date,
    },
  };
}

function mockServices(options: { pdf?: string; pix?: string; logStatus?: number } = {}) {
  const messages: ZApiSendButtonActionsInput[] = [];
  const logs: UpsertReminderLogInput[] = [];
  const logBatches: number[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/bd_producao")) {
      return Response.json([
        { nr_contrato: "0185", nm_cpfcnpj_consorciado: "123.456.789-00", cd_whatsapp: `+${phone}` },
        { nr_contrato: "0253", nm_cpfcnpj_consorciado: "12345678900", cd_whatsapp: phone },
        { nr_contrato: "0254", nm_cpfcnpj_consorciado: "32145678900", cd_whatsapp: phone },
      ]);
    }
    if (url.pathname === "/boleto-test") return new Response(options.pdf ?? "%PDF-1.7");
    if (url.pathname === "/pix-test") {
      return new Response(options.pix ?? '<input value="00020126330014br.gov.bcb.pixABC6304ABCD">');
    }
    if (url.pathname.endsWith("/send-button-actions")) {
      messages.push(JSON.parse(String(init?.body)) as ZApiSendButtonActionsInput);
      return Response.json({ messageId: `test-${messages.length}` });
    }
    if (url.pathname.endsWith("/reminder_logs") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as UpsertReminderLogInput[];
      logBatches.push(body.length);
      logs.push(...body);
      return Response.json(body, { status: options.logStatus ?? 201 });
    }
    throw new Error(`Unexpected request for ${url.pathname}`);
  };
  return { messages, logs, logBatches, fetch };
}

test("reserves the log keys together and never overwrites logs on uncertain or blocked sends", async (t) => {
  process.env.SERVOPA_EFFECTS = "true";
  t.after(() => { process.env.SERVOPA_EFFECTS = "false"; });
  const services = mockServices();
  const pending = [reminder("0185"), reminder("0253")];
  const reservations: string[][] = [];
  const confirmations: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/reserve_effect")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.p_kind, "payment");
      reservations.push(body.p_keys);
      return Response.json(reservations.length === 1 ? "00000000-0000-0000-0000-000000000001" : null);
    }
    if (path.endsWith("/finish_effect")) {
      confirmations.push(JSON.parse(String(init?.body)).p_external_id);
      return Response.json(false);
    }
    return services.fetch(input, init);
  });
  await dispatchPaymentReminders(zapi, pending, true, logger);
  assert.equal(reservations.length, 0);
  for (const batch of [pending, pending.slice(1)]) {
    const output = await dispatchPaymentReminders(zapi, batch, false, logger);
    assert.equal(output.sentMessageCount, 0);
    assert.ok(output.results.every((item) => item.status === "failed"));
  }
  const keys = pending.map((item) => createHash("sha256").update(item.log.idempotency_key).digest("hex"));
  assert.deepEqual(reservations, [[...keys].sort(), [keys[1]]]);
  assert.deepEqual(confirmations, ["test-1"]);
  assert.equal(services.messages.length, 1);
  assert.equal(services.logs.length, 0);
});

test("sends once for the same holder and preserves separate logs for both contracts", async (t) => {
  const services = mockServices();
  t.mock.method(globalThis, "fetch", services.fetch);
  const output = await dispatchPaymentReminders(zapi, [reminder("0185"), reminder("0253"), reminder("0254")], false, logger);
  assert.equal(output.sentMessageCount, 2);
  assert.match(services.messages[0].message, /1575\.0185-0[\s\S]*1575\.0253-0/);
  assert.doesNotMatch(services.messages[0].message, /12345678900|0254/);
  assert.deepEqual(services.messages[0].buttonActions.map((button) => button.label), ["2ª via"]);
  assert.deepEqual(services.logs.map((log) => [log.nr_contrato, log.external_message_id]), [
    ["0185", "test-1"], ["0253", "test-1"], ["0254", "test-2"],
  ]);
  assert.deepEqual(services.logs[0].payment_installment, { number: 6, kind: "Normal" });
  assert.equal(services.logs[0].sent_at, services.logs[1].sent_at);
  assert.deepEqual(services.logBatches, [2, 1]);
});

test("keeps different stages or dates separate in a dry run", async (t) => {
  const services = mockServices();
  t.mock.method(globalThis, "fetch", services.fetch);
  const output = await dispatchPaymentReminders(zapi, [
    reminder("0185"),
    reminder("0253", { date: "2026-11-17" }),
    reminder("0253", { type: "overdue_payment_d1" }),
  ], true, logger);
  assert.equal(output.plannedMessageCount, 3);
  assert.equal(output.sentMessageCount, 0);
  assert.equal(services.messages.length + services.logs.length, 0);
});

test("adds the three buttons when individual payment links are public and usable", async (t) => {
  const services = mockServices();
  t.mock.method(globalThis, "fetch", services.fetch);
  const customer = reminder("0185");
  customer.boleto.boleto_url = `${origin}/boleto-test`;
  customer.boleto.pix_url = `${origin}/pix-test`;
  await dispatchPaymentReminders(zapi, [customer], false, logger);
  assert.deepEqual(services.messages[0].buttonActions.map((button) => button.label), ["Boleto", "Pix", "2ª via"]);
  assert.equal(services.messages[0].buttonActions[2].type, "REPLY");
});

test("preserves the in-chat request when the payment links are broken and refresh fails", async (t) => {
  const services = mockServices({ pdf: "Erro", pix: "Sessão inválida" });
  t.mock.method(globalThis, "fetch", services.fetch);
  const customer = reminder("0185");
  customer.boleto.boleto_url = `${origin}/boleto-test`;
  customer.boleto.pix_url = `${origin}/pix-test`;
  customer.refreshLinks = async () => { throw new Error("Portal unavailable"); };
  const output = await dispatchPaymentReminders(zapi, [customer], false, logger);
  assert.deepEqual(services.messages[0].buttonActions, [{
    id: SECOND_COPY_BUTTON_ID, type: "REPLY", label: "2ª via",
  }]);
  assert.equal(output.sentMessageCount, 1);
  assert.equal(services.logs[0].status, "sent");
});

test("reports a log failure after sending without replacing it with a failed send", async (t) => {
  const services = mockServices({ logStatus: 500 });
  t.mock.method(globalThis, "fetch", services.fetch);
  const output = await dispatchPaymentReminders(zapi, [reminder("0185")], false, logger);
  assert.equal(output.logErrorCount, 1);
  assert.equal(output.sentMessageCount, 1);
  assert.equal(output.results[0].status, "sent");
  assert.deepEqual(services.logs.map((log) => log.status), ["sent"]);
});
