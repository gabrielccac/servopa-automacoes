import assert from "node:assert/strict";
import test from "node:test";
import type { OverduePaymentRecord } from "../lib/supabase/customers.js";
import { getOverdueLogIdentity, resolveReminderStage } from "./overdue-payment-reminder.js";

const customer: OverduePaymentRecord = {
  nr_contrato: "123",
  nr_cota: "1000.01-1",
  nm_consorciado: null,
  cd_whatsapp: null,
  dt_vc: null,
  qt_pgo: null,
  qt_atr: null,
  vl_percent_mensal: null,
  vl_percent_difer: null,
  vl_atraso: null,
  dt_ultima_ocorrencia: null,
  dt_primeira_ocorrencia: "2026-07-01",
  st_ativo: true,
};

function identity(today: string, record = customer) {
  const stage = resolveReminderStage(record, today);
  assert.ok(stage);
  return getOverdueLogIdentity(record, stage);
}

for (const [day, today, key] of [
  [1, "2026-07-02", "overdue_payment_d1:123:2026-07-01"],
  [7, "2026-07-08", "overdue_payment_d7:123:2026-07-01"],
  [14, "2026-07-15", "overdue_payment_d14:123:2026-07-01"],
  [28, "2026-07-29", "overdue_payment_d14:123:2026-07-01:day-28"],
  [42, "2026-08-12", "overdue_payment_d14:123:2026-07-01:day-42"],
] as const) {
  test(`D${day} keeps the cycle date separate from the original key`, () => {
    assert.deepEqual(identity(today), { referenceDate: "2026-07-01", idempotencyKey: key });
  });
}

test("D28 retries reuse the key, but a new cycle for the same contract does not", () => {
  const first = identity("2026-07-29");
  assert.deepEqual(identity("2026-07-29"), first);
  const next = identity("2026-09-29", { ...customer, dt_primeira_ocorrencia: "2026-09-01" });
  assert.notEqual(next.idempotencyKey, first.idempotencyKey);
  assert.equal(next.referenceDate, "2026-09-01");
});

test("an impossible cycle date cannot become a D28 log through date rollover", () => {
  const invalid = { ...customer, dt_primeira_ocorrencia: "2026-02-29" };
  assert.equal(resolveReminderStage(invalid, "2026-03-29"), null);
});
