import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import type { TaskPayload, TaskOutput } from "@trigger.dev/sdk";
import test from "node:test";

// Isolated test process: keep the real task bodies, effect reservations and log builders.
Object.assign(process.env, {
  SERVOPA_EFFECTS: "true",
  SUBMIT_BID_MANAGER_PHONE: "000",
  SUBMIT_BID_REVIEW_WEBHOOK_URL: "https://fixture.invalid",
});
const mocks = new Map([
  ["@trigger.dev/sdk", `
    export const task = options => options, AbortTaskRunError = Error;
    export const logger = {log(){}, warn(){}, error(){}};
    export const wait = {createToken: () => ({}), forToken: () => ({
      unwrap: () => ({approved: process.env.TEST_APPROVAL === "yes"})
    })};`],
  ["../lib/config.js", "export const getConfig = () => ({servopa:{}});"],
  ["../config.js", "export const getConfig = () => ({supabase:{url:'https://fixture.invalid',serviceRoleKey:'fixture'}});"],
  ["../lib/servopa/http-client.js", "export class HttpClient { async login(){} async logout(){} async close(){} }"],
  ["../lib/servopa/customer-lances.js", `export const getCustomerLanceOptions = () =>
    ({availableOptions:[{lance_type:"FIDELIDADE",pct_lance:30}]});`],
  ["../lib/servopa/customer-bid-simulation.js", "export const simulateCustomerBid = () => ({registerPayload:{}});"],
  ["../lib/servopa/customer-bid-register.js", `export const registerCustomerBid = () =>
    ({registerResponse:{protocolo:"fixture-protocol"},comprovanteUrl:"fixture"});`],
  ["../lib/supabase/offer-reminder.js", `
    export const fetchOfferGroupConfigs = () => [{nr_grupo:1,hierarquia_fidelidade:[30]}];
    export const fetchOfferReminderCandidates = () => [], fetchLanceStatesByContracts = () => [];`],
  ["../lib/whatsapp/zapi.js", `
    export const getZApiConfig = () => ({}), getSendResponseExternalId = r => r.messageId;
    export const sendButtonActionsMessage = () => ({messageId:"fixture-message"});
    export const sendTextMessage = sendButtonActionsMessage;`],
]);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const code = mocks.get(specifier === "../whatsapp/zapi.js" ? "../lib/whatsapp/zapi.js" : specifier);
    if (!code) return next(specifier, context);
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) };
  },
});
const { offerReminder } = await import("./offer-reminder.js");
const { submitBid } = await import("./submit-bid.js");
hooks.deregister();

const customer = {
  nr_contrato: "A", nr_grupo: "1", nr_cota: "1-1", nm_consorciado: "Fixture",
  cd_whatsapp: "000", tp_lance: "FIDELIDADE", pct_lance: 30, dt_cancelamento: null,
  gp_fidelidade: true, diluicao_em_parcelas: null, dt_venc: 1,
};
const asOfDate = "2030-01-02";
const hash = (key: string) => createHash("sha256").update(key).digest("hex");
function database(block?: string, uncertain?: string) {
  const reservations: [string, string[]][] = [];
  const ids: string[] = [];
  const logs: {idempotency_key: string; status: string}[] = [];
  globalThis.fetch = async (url, init) => {
    if (!init?.body) return Response.json([]);
    const body = JSON.parse(String(init.body));
    if (String(url).endsWith("/reserve_effect")) {
      reservations.push([body.p_kind, body.p_keys]);
      return Response.json(block === body.p_kind ? null : "00000000-0000-0000-0000-000000000001");
    }
    if (String(url).endsWith("/finish_effect")) {
      ids.push(body.p_external_id);
      return Response.json(uncertain !== body.p_kind);
    }
    logs.push(...body);
    return Response.json(body);
  };
  return { reservations, ids, logs };
}

const offer = offerReminder as unknown as { run(input: TaskPayload<typeof offerReminder>): Promise<TaskOutput<typeof offerReminder>> };
const bid = submitBid as unknown as { run(input: TaskPayload<typeof submitBid>): Promise<TaskOutput<typeof submitBid>> };

test("ofertas separam titulares, omitem documento e reservam todas as chaves do grupo", async () => {
  const db = database();
  const customers = ["000.000.000-01", "00000000001", "00000000002", null, null].map(
    (nm_cpfcnpj_consorciado, i) => ({ ...customer, nr_contrato: String(i), nm_cpfcnpj_consorciado }),
  );
  const preview = await offer.run({ customers, dryRun: true, asOfDate });
  assert.deepEqual(preview.sendPlan.map(p => p.contracts), [["0","1"],["2"],["3"],["4"]]);
  assert.doesNotMatch(JSON.stringify(preview), /cpfcnpj|0000000000|000\.000/);
  assert.equal(db.reservations.length, 0);
  await offer.run({ customers: customers.slice(0,2), dryRun: false, asOfDate });
  assert.equal(db.logs.length, 2);
  assert.deepEqual(db.reservations, [["offer", db.logs.map(l => hash(l.idempotency_key)).sort()]]);
  assert.deepEqual(db.ids, ["fixture-message"]);
  for (const blocked of [true, false]) {
    const attempt = blocked ? database("offer") : database(undefined, "offer");
    const result = await offer.run({ customers: customers.slice(0, 2), dryRun: false, asOfDate });
    assert.equal(result.sentContractCount, 0);
    assert.equal(result.sendErrorCount, 2);
    assert.deepEqual(attempt.logs, []);
  }
});

test("lance exige aprovação e não regrava sucesso em bloqueio ou incerteza", async () => {
  const input = { customer, dryRun: false, asOfDate };
  process.env.TEST_APPROVAL = "no";
  const denied = database();
  await assert.rejects(bid.run(input), /not approved/);
  assert.deepEqual(denied.reservations, []);
  process.env.TEST_APPROVAL = "yes";
  for (const kind of ["bid", "bid_receipt"]) {
    for (const blocked of [true, false]) {
      const db = blocked ? database(kind) : database(undefined, kind);
      const result = await bid.run(input);
      assert.deepEqual(result.manualReviewContracts, ["A"]);
      assert.deepEqual(db.logs.map(l => l.status), kind === "bid" ? [] : ["submitted"]);
      assert.equal(result.submittedCount, kind === "bid" ? 0 : 1);
    }
  }
  const db = database();
  await bid.run(input);
  assert.deepEqual(db.ids, ["fixture-protocol", "fixture-message"]);
  assert.deepEqual(db.logs.map(l => l.status), ["submitted", "sent"]);
  assert.deepEqual(db.reservations, [
    ["bid", [hash(db.logs[0].idempotency_key)]],
    ["bid_receipt", [hash(db.logs[1].idempotency_key)]],
  ]);
});
