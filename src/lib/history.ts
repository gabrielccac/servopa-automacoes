import { isDeepStrictEqual } from "node:util";
import { getNextOfferStep, offerPrecheck } from "./reminders/offer-policy.js";
import { resolveReminderStage } from "../trigger/overdue-payment-reminder.js";

const rules = { offer: "group-hierarchy-v2", overdue: "cycle-d1-d7-d14-repeat14-v1" };

function check(condition: unknown, field: string): asserts condition {
  if (!condition) throw new Error(`Histórico inválido: ${field}`);
}

export function civilDate(value: unknown): string {
  check(typeof value === "string" && /^[1-9]\d{3}-\d\d-\d\d$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value), "data YYYY-MM-DD");
  return value;
}

function fields(value: unknown, keys: string) {
  check(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(" ") === keys.split(" ").sort().join(" "), keys);
  return value as Record<string, unknown>;
}

function code(value: unknown) {
  check(typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value), "identificador");
  return value;
}

function percent(value: unknown) {
  check(typeof value === "number" && value > 0 && value <= 100, "percentual");
  return value;
}

function percentages(value: unknown) {
  check(Array.isArray(value), "lista de percentuais");
  return [...new Set(value.map(percent))].sort((a, b) => b - a);
}

function parseContract(value: unknown) {
  const row = fields(value, "contract group quota assembly hierarchy current available sent overdue");
  const { group, assembly } = row;
  check(typeof group === "number" && Number.isSafeInteger(group) && group > 0, "grupo");
  check(assembly === null || (typeof assembly === "number" && Number.isSafeInteger(assembly) && assembly > 0), "assembleia");
  const bid = row.current === null ? null : fields(row.current, "tp_lance pct_lance");
  const cycle = row.overdue === null ? null : fields(row.overdue, "active first");
  if (cycle) check(typeof cycle.active === "boolean", "active");
  return {
    contract: code(row.contract), group, quota: code(row.quota), assembly,
    hierarchy: row.hierarchy === null ? null : percentages(row.hierarchy),
    current: bid && {
      tp_lance: bid.tp_lance === null ? null : code(bid.tp_lance),
      pct_lance: bid.pct_lance === null ? null : percent(bid.pct_lance),
    },
    available: row.available === null ? null : percentages(row.available),
    sent: percentages(row.sent),
    overdue: cycle && { active: cycle.active === true, first: civilDate(cycle.first) },
  };
}

type Contract = ReturnType<typeof parseContract>;

function contracts(value: unknown) {
  check(Array.isArray(value), "contracts");
  const rows = value.map(parseContract);
  check(new Set(rows.map(row => row.contract)).size === rows.length, "contrato duplicado");
  return rows;
}

function offer(row: Contract) {
  const group = row.hierarchy && { nr_grupo: row.group, hierarquia_fidelidade: row.hierarchy };
  const reason = offerPrecheck(row.current, group ?? undefined);
  if (reason || !group) return { eligible: false, reason: reason ?? "group_rules_unavailable", pct: null };
  if (!row.available) return { eligible: false, reason: "availability_unknown", pct: null };
  const step = getNextOfferStep(row.current,
    row.available.map(pct_lance => ({ lance_type: "FIDELIDADE", pct_lance })), group.hierarquia_fidelidade);
  if (!step) return { eligible: false, reason: "next_offer_not_available", pct: null };
  const sent = row.sent.includes(step.pctLance);
  return { eligible: !sent, reason: sent ? "already_sent_offer" : "available", pct: step.pctLance };
}

function overdue(row: Contract, date: string) {
  const cycle = row.overdue;
  if (!cycle?.active) return { eligible: false, reason: "no_active_cycle", day: null };
  const stage = resolveReminderStage({
    nr_contrato: row.contract, nr_cota: row.quota, st_ativo: true, dt_primeira_ocorrencia: cycle.first,
    nm_consorciado: null, cd_whatsapp: null, dt_vc: null, qt_pgo: null, qt_atr: null,
    vl_percent_mensal: null, vl_percent_difer: null, vl_atraso: null, dt_ultima_ocorrencia: null,
  }, date);
  return { eligible: !!stage, reason: stage?.label ?? "outside_schedule", day: stage?.overdueDay ?? null };
}

function evaluate(rows: Contract[], date: string) {
  return rows.map(row => ({
    contract: row.contract, offer: offer(row), overdue: overdue(row, date),
  }));
}

export function capture(input: unknown, date: string) {
  const rows = contracts(input);
  return {
    schemaVersion: 1, date: civilDate(date), rules: { ...rules }, contracts: rows,
    baseline: evaluate(rows, date),
  };
}

// A decisão antiga é evidência, nunca recalculada durante a leitura.
export function readSnapshot(input: unknown) {
  const data = fields(input, "schemaVersion date rules contracts baseline");
  check(data.schemaVersion === 1, "schemaVersion");
  const rows = contracts(data.contracts);
  const versions = fields(data.rules, "offer overdue");
  const baseline = data.baseline;
  check(Array.isArray(baseline) && baseline.length === rows.length, "baseline");
  const decisions = rows.map(({ contract }, index) => {
    const item = fields(baseline[index], "contract offer overdue");
    check(item.contract === contract, "contrato da decisão");
    const a = fields(item.offer, "eligible reason pct");
    const b = fields(item.overdue, "eligible reason day");
    check(typeof a.eligible === "boolean" && typeof b.eligible === "boolean", "eligible");
    const day = b.day;
    check(day === null || (typeof day === "number" && Number.isSafeInteger(day) && day > 0), "day");
    return {
      contract,
      offer: { eligible: a.eligible, reason: code(a.reason), pct: a.pct === null ? null : percent(a.pct) },
      overdue: { eligible: b.eligible, reason: code(b.reason), day },
    };
  });
  return {
    schemaVersion: 1, date: civilDate(data.date), contracts: rows, baseline: decisions,
    rules: { offer: code(versions.offer), overdue: code(versions.overdue) },
  };
}

type Snapshot = ReturnType<typeof readSnapshot>;

export function replay(snapshot: Snapshot, date = snapshot.date) {
  const decisions = evaluate(snapshot.contracts, civilDate(date));
  return {
    date, rules: { ...rules },
    results: snapshot.contracts.map((input, i) => ({ input, decision: decisions[i] })),
  };
}

export function diffRules(snapshot: Snapshot) {
  const { date, results } = replay(snapshot);
  const changes = results.flatMap(({ input, decision }, i) => {
    const before = snapshot.baseline[i];
    const changed = (["offer", "overdue"] as const).filter(key => !isDeepStrictEqual(before[key], decision[key]));
    return changed.length ? [{ input, changed, before, after: decision }] : [];
  });
  return { date, beforeRules: snapshot.rules, afterRules: { ...rules }, compared: results.length, changes };
}
