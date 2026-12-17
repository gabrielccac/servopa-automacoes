import assert from "node:assert/strict";
import test from "node:test";
import { chooseOfferForCustomer } from "../../trigger/offer-reminder.js";
import type { CustomerLanceOptionsResult } from "../servopa/customer-lances.js";
import type { ReminderLogRow } from "../supabase/reminder-logs.js";

test("unknown states use group availability without inferring acceptance from sent offers", () => {
  const customer = { nr_contrato: "FIXTURE", nm_consorciado: "Fixture", cd_whatsapp: "5511999990001", nr_cota: "1-1", nr_grupo: "1577", gp_fidelidade: true, dt_cancelamento: null, tp_lance: null };
  const validation = { availableOptions: [10, 15, 20, 30].map((pct_lance) => ({ lance_type: "FIDELIDADE", pct_lance })) } as CustomerLanceOptionsResult;
  const config = { nr_grupo: 1577, hierarquia_fidelidade: [30, 20, 10] };
  const logs = new Map<string, ReminderLogRow[]>([["FIXTURE", [{ reminder_type: "offer_fidelidade_30", status: "sent" } as ReminderLogRow]]]);
  const unknown = chooseOfferForCustomer(customer, null, validation, logs, config);
  assert.equal(unknown.status, "candidate");
  if (unknown.status === "candidate") {
    assert.equal(unknown.reason, "available_offer");
    assert.equal(unknown.currentLance, null);
    assert.equal(unknown.offer.pctLance, 10);
  }
  const unavailable = chooseOfferForCustomer(customer, null, { availableOptions: [{ lance_type: "FIDELIDADE", pct_lance: 15 }] } as CustomerLanceOptionsResult, logs, config);
  assert.equal(unavailable.status, "skipped");
  if (unavailable.status === "skipped") assert.equal(unavailable.reason, "next_offer_not_available");
  const candidate = chooseOfferForCustomer(customer, { nr_contrato: "FIXTURE", tp_lance: "FIDELIDADE", pct_lance: 30 }, validation, logs, config);
  assert.equal(candidate.status, "candidate");
  if (candidate.status === "candidate") assert.equal(candidate.offer.pctLance, 10);
  logs.get("FIXTURE")!.push({ reminder_type: "offer_fidelidade_10", status: "sent" } as ReminderLogRow);
  const duplicate = chooseOfferForCustomer(customer, { nr_contrato: "FIXTURE", tp_lance: "FIDELIDADE", pct_lance: 30 }, validation, logs, config);
  assert.equal(duplicate.status, "skipped");
  if (duplicate.status === "skipped") assert.equal(duplicate.reason, "already_sent_offer");
  const unknownDuplicate = chooseOfferForCustomer(customer, null, validation, logs, config);
  assert.equal(unknownDuplicate.status, "skipped");
  if (unknownDuplicate.status === "skipped") assert.equal(unknownDuplicate.reason, "already_sent_offer");
});
