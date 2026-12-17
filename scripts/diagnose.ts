import "./offline.mjs";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { parseArgs } from "node:util";
import { buildDateScopedReminderIdempotencyKey as dateKey, buildOfferReminderIdempotencyKey } from "../src/lib/idempotency.js";
import { getNextOfferStep, offerPrecheck, parseGroupOfferHierarchy } from "../src/lib/reminders/offer-policy.js";
import { parseGroupAssemblyRules } from "../src/lib/servopa/group-rules.js";
import { buildBidSubmissionIdempotencyKey, classifyMonthlyBidLogs, prepareBidRegistration } from "../src/lib/supabase/bid-logs.js";
import { toPaymentHistoryRows } from "../src/lib/supabase/payment-history.js";
import {
  BIRTHDAY_REMINDER_TYPE, CONTEMPLATION_REMINDER_TYPE, PAYMENT_DUE_D5_REMINDER_TYPE,
  PAYMENT_DUE_D2_REMINDER_TYPE, PAYMENT_DUE_DAY_REMINDER_TYPE,
} from "../src/lib/supabase/reminder-logs.js";

// Install before importing customers (also imported transitively by the tasks).
// No SDK registration, child execution or database access in these scenarios.
const stub = "data:text/javascript," + encodeURIComponent(`
  export const tables = new Map();
  export const state = {};
  export const logger = { log() {}, warn() {} };
  export class AbortTaskRunError extends Error {}
  export const wait = {}, idempotencyKeys = {};
  export function task({ id, run }) {
    if (id === "verify-active-customers") state.verify = run;
    return { triggerAndWait: payload => ({ unwrap: () => state.child(id, payload) }) };
  }
  export const schedules = { task };
  export const getTodayIsoDateInSaoPaulo = timestamp => state.today(timestamp);
  export const supabaseRestPost = (path, body) => state.post(path, body);
  export function supabaseRestPatch() { throw new Error("Alteração não prevista"); }
  export const altSupabaseRestPatch = supabaseRestPatch, supabaseRestDelete = supabaseRestPatch;
  export async function supabaseRestGetAll(path) {
    const table = path.split("?")[0];
    if (!tables.has(table)) throw new Error("Leitura não prevista: " + table);
    return tables.get(table);
  }
  export const altSupabaseRestGetAll = supabaseRestGetAll;
  export function quoteCsvValue() { throw new Error("Filtro manual não previsto"); }
`);
const intercepted = new Set<string>();
const hook = registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? "";
    if (specifier === "@trigger.dev/sdk") return { url: stub, shortCircuit: true };
    if ((specifier === "./client.js" && /\/supabase\/(customers|daily-sync)\.ts$/.test(parent)) ||
        (specifier === "../supabase/client.js" && parent.endsWith("/reminders/welcome.ts")) ||
        (specifier === "../lib/supabase/client.js" && parent.endsWith("/trigger/verify-active-customers.ts")) ||
        (specifier === "../lib/supabase/customers.js" && /\/trigger\/(monthly-schedules|scheduled-evening-contemplation)\.ts$/.test(parent))) {
      intercepted.add(parent.split("/").at(-1)!);
      return { url: stub, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
type ChildCall = { id: string; payload: Record<string, unknown> };
type Update = { nr_contrato: string; gp_fidelidade: boolean };
const { tables, state, AbortTaskRunError }: {
  tables: Map<string, object[]>;
  AbortTaskRunError: ErrorConstructor;
  state: {
    today: (timestamp?: Date) => string;
    child: (id: string, payload: ChildCall["payload"]) => object;
    post: (path: string, body: Update[]) => Response;
    verify: (payload: { dryRun: true; asOfDate: string }) => Promise<{
      summary: { customersToActivateCount: number; customersToInactivateCount: number; inactivationGuardTriggered: boolean };
    }>;
  };
} = await import(stub);
const {
  fetchActiveBirthdayCustomersToday, fetchActiveRecentContemplationCustomers,
  fetchUpcomingPaymentReminderCustomers, getPaymentDueDateInSaoPaulo, getTodayIsoDateInSaoPaulo,
} = await import("../src/lib/supabase/customers.js");

const { getBirthdayReminderIdentity } = await import("../src/trigger/birthday-reminder.js");
const { resolveReminderStage, getOverdueLogIdentity } = await import("../src/lib/reminders/overdue-policy.js");
const { parseSecondCopyRequest, SECOND_COPY_BUTTON_ID } = await import("../src/lib/reminders/payment-second-copy.js");
const { planOverdueClosures, syncBdProducaoFidelidadeFields } = await import("../src/lib/supabase/daily-sync.js");
const { buildWelcomeMessage } = await import("../src/lib/whatsapp/templates.js");
const { queueNewCustomers } = await import("../src/lib/reminders/welcome.js");
const { canRunOverdue } = await import("../src/trigger/daily-orchestrator.js");
const { runScheduledBids, runScheduledGroups, runScheduledOffers } = await import("../src/trigger/monthly-schedules.js");
const { runEveningContemplation } = await import("../src/trigger/scheduled-evening-contemplation.js");
const { historyCli } = await import("./history.js");
hook.deregister();
for (const file of ["customers", "daily-sync", "welcome", "verify-active-customers", "monthly-schedules", "scheduled-evening-contemplation"]) {
  if (!intercepted.has(file + ".ts")) throw new Error("Isolamento não confirmado: " + file);
}

function shift(date: string, days: number) {
  const value = new Date(date);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

async function schedule(date: string, run: typeof runScheduledBids | typeof runScheduledGroups |
  typeof runScheduledOffers | typeof runEveningContemplation, failSync = false) {
  const calls: ChildCall[] = [];
  const timestamp = new Date(date + "T12:00:00Z");
  const failure = new Error("Falha simulada na sincronização");
  state.today = (time = timestamp) => getTodayIsoDateInSaoPaulo(time);
  state.child = (id, payload) => {
    if (payload.dryRun !== true) throw new Error("Prévia obrigatória");
    calls.push({ id, payload });
    if (failSync && id === "daily-sync") throw failure;
    return { errorCount: 0 };
  };
  try {
    await run({ timestamp, dryRun: true });
    return { date, status: "planned", calls };
  } catch (error) {
    if (error === failure) return { date, status: "sync-failed", calls };
    if (error instanceof AbortTaskRunError) return { date, status: "blocked", calls, reason: error.message };
    throw error;
  }
}

function scenarios(date: string, contract: string) {
  const customer = { nr_contrato: contract, nr_grupo: "9000", nr_cota: "001-0", nm_cpfcnpj_consorciado: "00000000001" };
  const production = "/rest/v1/bd_producao";
  const group = () => parseGroupOfferHierarchy(9000, parseGroupAssemblyRules(
    "- ORDEM DAS CONTEMPLAÇÕES:\nLANCE FIXO 30%; LANCE FIDELIDADE 30%; LANCE FIDELIDADE 15%",
  ));
  return {
    async payment() {
      const result = [];
      for (const [days, type] of [[5, PAYMENT_DUE_D5_REMINDER_TYPE], [2, PAYMENT_DUE_D2_REMINDER_TYPE],
        [0, PAYMENT_DUE_DAY_REMINDER_TYPE]] as const) {
        const due = getPaymentDueDateInSaoPaulo(date, days);
        for (const method of ["BOLETO", "Cartão de crédito"]) {
          tables.set(production, [{ ...customer, nr_diavenc: Number(due.slice(-2)), ds_meio_pagamento: method }]);
          const rows = await fetchUpcomingPaymentReminderCustomers(date, undefined, days);
          result.push({ days, due, method, selected: rows.length, key: rows.length ? dateKey(type, contract, due) : null });
        }
      }
      return result;
    },
    overdue() {
      return [1, 7, 14, 15, 28].map(days => {
        const first = shift(date, -days);
        const record = {
          ...customer, dt_primeira_ocorrencia: first, st_ativo: true, dt_ultima_ocorrencia: date,
          nm_consorciado: null, cd_whatsapp: null, dt_vc: null, qt_pgo: null, qt_atr: null,
          vl_percent_mensal: null, vl_percent_difer: null, vl_atraso: null,
        };
        const stage = resolveReminderStage(record, date);
        return { days, first, stage: stage?.label ?? null, log: stage && getOverdueLogIdentity(record, stage) };
      });
    },
    bids() {
      const month = date.slice(0, 7) + "-01";
      const cases = [
        { status: "submitted", last_error: null },
        { status: "failed", last_error: "Protocolo anterior" },
        { status: "failed", last_error: "Falha de simulação" },
      ] as const;
      return {
        month, key: buildBidSubmissionIdempotencyKey(contract, month),
        history: cases.map(row => {
          const blocks = classifyMonthlyBidLogs([{ ...row, nr_contrato: contract }]);
          return { ...row, submitted: blocks.submitted.has(contract), manualReview: blocks.manualReview.has(contract) };
        }),
        protocols: ["000", "001"].map(previous => ({
          previous, blocked: prepareBidRegistration({ nr_contrato: contract, num_protocolo_ant: previous }) === null,
        })),
      };
    },
    offers() {
      const config = group();
      return [null, 30, 15].map(pct => {
        const current = pct === null ? null : { tp_lance: "FIDELIDADE", pct_lance: pct };
        const available = [30, 15].map(pct_lance => ({ lance_type: "FIDELIDADE" as const, pct_lance }));
        const step = getNextOfferStep(current, available, config.hierarquia_fidelidade);
        return { current, available, reason: offerPrecheck(current, config), step,
          key: step && buildOfferReminderIdempotencyKey(step.reminderType, contract) };
      });
    },
    async contemplation() {
      const result = [];
      for (const offset of [0, -1, -2]) {
        const event = shift(date, offset);
        tables.set(production, [{ ...customer, dt_contemplacao: event }]);
        const morning = await fetchActiveRecentContemplationCustomers(date);
        const evening = await fetchActiveRecentContemplationCustomers(date, true);
        result.push({ event, morning: morning.length, evening: evening.length,
          key: morning.length ? dateKey(CONTEMPLATION_REMINDER_TYPE, contract, event) : null });
      }
      return result;
    },
    async birthday() {
      const result = [];
      tables.set(production, [customer]);
      for (const day of [date, shift(date, -1)]) {
        const birth = "2000" + day.slice(4);
        tables.set("/rest/v1/bd_clientes", [{ ...customer, dt_nasc: birth }]);
        tables.set("/rest/v1/clientes", [{ cpf: customer.nm_cpfcnpj_consorciado, dt_nasc: birth }]);
        const rows = await fetchActiveBirthdayCustomersToday(date);
        result.push({ birth, selected: rows.length, keys: rows.map(row =>
          dateKey(BIRTHDAY_REMINDER_TYPE, getBirthdayReminderIdentity(row), date)) });
      }
      return result;
    },
    "second-copy"() {
      const event = { type: "ReceivedCallback", fromMe: false, instanceId: "offline", phone: "00000000000",
        messageId: "reply", referenceMessageId: contract, buttonReply: { id: SECOND_COPY_BUTTON_ID } };
      return [false, true].map(isGroup => ({ isGroup, parsed: !!parseSecondCopyRequest({ ...event, isGroup }, "offline") }));
    },
    "payment-history"() {
      return toPaymentHistoryRows(contract, [{
        nr_parcela: 1, ds_tipo: " Normal ", dt_pagamento: date, vl_prestacao: 100, nr_assembleia: 1,
        vl_seguro: null, vl_emitido: null, pc_a_pagar: null, vl_atual: null, vl_com_seguro: null,
        vl_acumulado: null, boleto_url: null, pix_url: null, vl_multa: null, pc_pago: null,
      }], date + "T12:00:00.000Z");
    },
    groups: group,
    "daily-sync": () => ({ closures: planOverdueClosures([customer], new Set([contract])) }),
    daily: () => [true, false].map(synced => ({
      synced, allowed: canRunOverdue({ sync: { inadimplentes: { synced } } }, false),
    })),
    async welcome() {
      const known = { nm_cpfcnpj_consorciado: "00000000002" };
      tables.set(production, [customer, { ...customer, nr_contrato: contract + "-2" }]);
      state.post = (path, rows) => {
        if (path !== "/rest/v1/reminder_logs?on_conflict=idempotency_key") throw new Error("Fila inesperada");
        return Response.json(rows);
      };
      const counts = [];
      for (const previous of [[], [known], [known, customer]]) {
        tables.set("/rest/v1/bd_clientes", previous);
        counts.push(await queueNewCustomers([known, customer], date));
      }
      const [bootstrap, newCustomer, existing] = counts;
      return { bootstrap, newCustomer, existing, template: buildWelcomeMessage("Teste") };
    },
    async monthly() {
      const result = [];
      for (const day of new Set([date, ...["01", "06", "14", "15", "18", "19"].map(d => date.slice(0, 8) + d)])) {
        result.push({ date: day, bids: await schedule(day, runScheduledBids),
          offers: await schedule(day, runScheduledOffers), groups: await schedule(day, runScheduledGroups) });
      }
      return result;
    },
    async evening() {
      return { success: await schedule(date, runEveningContemplation),
        failure: await schedule(date, runEveningContemplation, true) };
    },
    async active() {
      const cpf = customer.nm_cpfcnpj_consorciado;
      for (const source of ["assinados_investimento", "mentoria", "contratos_servicos", "contratos_Titulo-Privado"]) {
        tables.set("/rest/v1/" + source, []);
      }
      const result = [];
      for (const [status, end] of [
        ["inativo", shift(date, 1)], ["ativo", date], ["ativo", shift(date, -1)], ["ativo", "inválida"],
      ]) {
        tables.set("/rest/v1/clientes", [{ cpf, status }]);
        tables.set("/rest/v1/consultoria", [{ cpf, previsao_termino: end }]);
        const { summary } = await state.verify({ dryRun: true, asOfDate: date });
        result.push({ status, end, summary });
      }
      return result;
    },
    async fidelidade() {
      const result = [];
      tables.set("/rest/v1/resultado_ultimas_assembleias", [{ grupo: 9000 }]);
      for (const [group, current] of [[9000, null], [9001, null], [null, null], [9000, false], [9001, true]] as const) {
        tables.set(production, [{ nr_contrato: contract, nr_grupo: group, gp_fidelidade: current }]);
        const updates: Update[] = [];
        state.post = (path, body) => {
          if (path !== production + "?on_conflict=nr_contrato") throw new Error("Destino não previsto");
          updates.push(...body);
          return new Response(null, { status: 204 });
        };
        const counts = await syncBdProducaoFidelidadeFields();
        result.push({ group, current, updates, counts });
      }
      return result;
    },
  };
}

const tests: Record<keyof ReturnType<typeof scenarios>, string[]> = {
  payment: ["lib/supabase/customers", "lib/reminders/payment-notifications"],
  overdue: ["trigger/overdue-cycle"],
  bids: ["lib/supabase/bid-review", "trigger/offer-bid-effects"],
  offers: ["lib/reminders/offer-policy", "lib/reminders/offer-integration", "trigger/offer-bid-effects"],
  birthday: ["lib/core", "lib/reminders/text-operations"],
  contemplation: ["lib/supabase/customers"],
  "second-copy": ["lib/reminders/payment-second-copy"],
  "payment-history": ["lib/supabase/payment-history"],
  groups: ["lib/servopa/groups", "lib/supabase/groups"],
  "daily-sync": ["lib/inadimplentes-safety", "lib/core"],
  welcome: ["lib/reminders/welcome"],
  monthly: ["lib/monthly-schedules"],
  evening: ["trigger/scheduled-evening-contemplation"],
  daily: ["lib/inadimplentes-safety", "lib/core"],
  fidelidade: [],
  active: [],
};
const usage = "node --import tsx scripts/diagnose.ts --date YYYY-MM-DD [--contract SIM-001] [--workflow all|" +
  Object.keys(tests).join("|") + "] [--snapshot arquivo.json]";

function loadReplay(name: string, date: string) {
  const replay = historyCli(["replay", name, "--date", date]);
  if (!("results" in replay)) throw new Error("Resposta inesperada do histórico.");
  return replay;
}

async function diagnose(args: string[], read = loadReplay) {
  const { values } = parseArgs({ args, options: {
    date: { type: "string" }, contract: { type: "string" }, snapshot: { type: "string" },
    workflow: { type: "string", default: "all" },
  } });
  const { date, contract = "SIM-001", workflow, snapshot } = values;
  if (!date || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || shift(date, 0) !== date) {
    throw new Error("Data civil inválida ou ausente.");
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(contract)) throw new Error("Identificador sintético inválido.");
  if (workflow !== "all" && !Object.hasOwn(tests, workflow)) throw new Error("Fluxo desconhecido.");
  const runners = scenarios(date, contract);
  let historical;
  if (snapshot !== undefined) {
    if (!values.contract) throw new Error("--snapshot exige --contract.");
    if (!["all", "offers", "overdue"].includes(workflow)) throw new Error("Snapshot disponível só para offers e overdue.");
    historical = read(snapshot, date).results.find(row => row.input.contract === contract)?.decision;
    if (!historical) throw new Error("Contrato ausente no snapshot.");
  }
  const results = [];
  for (const name of Object.keys(tests) as (keyof typeof tests)[]) {
    if (workflow !== "all" && workflow !== name) continue;
    const decision = name === "offers" ? historical?.offer : name === "overdue" ? historical?.overdue : undefined;
    tables.clear();
    results.push({
      workflow: name, mode: decision ? "snapshot" : "synthetic",
      scenarios: decision ? [decision] : await runners[name](),
      suggestedTests: tests[name].map(file => "node --import tsx --import ./scripts/offline.mjs --test src/" + file + ".test.ts"),
    });
  }
  return { offline: true, synthetic: !historical, date, contract, results };
}

if (process.env.NODE_TEST_CONTEXT && !process.argv.slice(2).length) {
  const { test } = await import("node:test");
  test("offline: filtros, datas e catálogo sem execução de tarefas", async () => {
    const args = ["--date", "2026-12-31", "--contract", "000X"];
    const report = await diagnose(args);
    assert.equal(report.results.length, Object.keys(tests).length);
    assert.equal(report.contract, "000X");
    assert.equal(report.results.length, 16);
    assert.ok(report.results.every(row => row.mode === "synthetic" && row.scenarios != null));
    const only = await diagnose([...args, "--workflow", "bids"]);
    assert.equal(only.results.length, 1);
    assert.deepEqual(only.results[0].scenarios, scenarios("2026-12-31", "000X").bids());
    for (const invalid of [[], ["--date", "2026-02-29"], [...args, "--workflow", "constructor"], [...args, "--live"]]) {
      await assert.rejects(diagnose(invalid));
    }
  });
  test("agendas mensais e bloqueio da rodada noturna após falha", async () => {
    const run = scenarios("2027-01-19", "SIM-001");
    const calendar = await run.monthly();
    assert.deepEqual(calendar.flatMap(row => row.bids.calls.map(call => call.payload.dtVenc)), [8, 16, 20]);
    for (const key of ["offers", "groups"] as const) {
      assert.deepEqual(calendar.filter(row => row[key].status === "planned").map(row => row.date), ["2027-01-01", "2027-01-15"]);
      assert.equal(calendar[0][key].status, "blocked");
    }
    const { success, failure } = await run.evening();
    assert.deepEqual(success.calls.map(call => call.id), ["daily-sync", "contemplation-reminder"]);
    assert.equal(success.calls[0].payload.refreshProductionOnly, true);
    assert.equal(success.calls[1].payload.todayOnly, true);
    assert.equal(failure.status, "sync-failed");
    assert.deepEqual(failure.calls.map(call => call.id), ["daily-sync"]);
  });
  test("ativação futura, limite com asOfDate, proteção de inativação e Fidelidade só quando nula", async () => {
    const run = scenarios("2028-02-29", "SIM-001");
    const active = await run.active();
    assert.equal(active[0].summary.customersToActivateCount, 1);
    assert.deepEqual(active.map(row => row.summary.inactivationGuardTriggered), [false, false, true, true]);
    assert.equal(active[1].summary.customersToInactivateCount, 0);
    const fidelity = await run.fidelidade();
    assert.deepEqual(fidelity.map(row => row.updates.map(update => update.gp_fidelidade)), [[true], [false], [false], [], []]);
  });
  test("replay seleciona só o contrato e não substitui ausência por exemplo", async () => {
    const { capture, readSnapshot, replay } = await import("../src/lib/history.js");
    const date = "2028-02-29";
    const row = { group: 1, quota: "1-0", assembly: 1, hierarchy: [30, 15], current: null,
      available: [15], overdue: { active: true, first: "2028-02-28" } };
    const data = capture([{ ...row, contract: "OTHER", sent: [] }, { ...row, contract: "001", sent: [15] }], date);
    const read = (_name: string, day: string) => replay(readSnapshot(data), day);
    const args = ["--date", "2028-03-06", "--snapshot", "demo.json"];
    const report = await diagnose([...args, "--contract", "001"], read);
    assert.equal(report.synthetic, false);
    assert.deepEqual(report.results.filter(r => r.mode === "snapshot").map(r => r.workflow), ["overdue", "offers"]);
    assert.match(JSON.stringify(report), /already_sent_offer/);
    assert.match(JSON.stringify(report), /day_7/);
    assert.doesNotMatch(JSON.stringify(report), /OTHER/);
    await assert.rejects(diagnose(args, read), /exige/);
    await assert.rejects(diagnose([...args, "--contract", "1"], read), /ausente/);
    await assert.rejects(diagnose([...args, "--contract", "001", "--workflow", "active"], read), /Snapshot/);
    await assert.rejects(diagnose(["--date", date, "--contract", "001", "--snapshot", "../demo.json"]), /exports/);
  });
  test("seletores reais com tabelas em memória", async () => {
    const run = scenarios("2027-01-01", "SIM-001");
    assert.deepEqual((await run.payment()).map(row => row.selected), [1, 0, 1, 0, 1, 0]);
    assert.deepEqual((await run.birthday()).map(row => row.selected), [1, 0]);
    assert.deepEqual((await run.contemplation()).map(row => [row.morning, row.evening]), [[1, 1], [1, 0], [0, 0]]);
    assert.equal(run.overdue().at(-1)?.log?.idempotencyKey, "overdue_payment_d14:SIM-001:2026-12-04:day-28");
    assert.deepEqual(run.offers().map(row => row.step?.pctLance), [15, 15, undefined]);
    assert.deepEqual(run.bids().protocols.map(row => row.blocked), [false, true]);
    assert.deepEqual(run["second-copy"]().map(row => row.parsed), [true, false]);
    assert.deepEqual(run.daily().map(row => row.allowed), [true, false]);
    const { bootstrap, newCustomer, existing } = await run.welcome();
    assert.deepEqual([bootstrap, newCustomer, existing], [0, 1, 0]);
  });
} else if (process.argv.length === 3 && process.argv[2] === "--help") {
  console.log(usage);
} else {
  try {
    console.log(JSON.stringify(await diagnose(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Falha no diagnóstico", "\n" + usage);
    process.exitCode = 1;
  }
}
