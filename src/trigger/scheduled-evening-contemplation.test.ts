import assert from "node:assert/strict";
import test from "node:test";
import { getTodayIsoDateInSaoPaulo } from "../lib/supabase/customers.js";
import { contemplationReminder } from "./contemplation-reminder.js";
import { dailySync } from "./daily-sync.js";
import { runEveningContemplation } from "./scheduled-evening-contemplation.js";

test("the 20h round refreshes production first and requests only the scheduled day's contemplations", async (t) => {
  const timestamp = new Date();
  const asOfDate = getTodayIsoDateInSaoPaulo(timestamp);
  const calls: unknown[] = [];
  t.mock.method(dailySync, "triggerAndWait", (payload: unknown) => ({
    unwrap: async () => { calls.push(payload); return { mode: "dry-run" }; },
  }));
  t.mock.method(contemplationReminder, "triggerAndWait", (payload: unknown) => ({
    unwrap: async () => {
      calls.push(payload);
      return { fetchedCount: 1, alreadyProcessedCount: 0, sentCount: 0, dryRunCount: 1, skippedCount: 0, errorCount: 0 };
    },
  }));

  const result = await runEveningContemplation({ timestamp, dryRun: true });
  assert.deepEqual(calls, [
    { asOfDate, dryRun: true, sendSummary: false, refreshProductionOnly: true },
    { asOfDate, dryRun: true, sendSummary: false, todayOnly: true, respectIdempotency: true },
  ]);
  assert.equal(result.dryRunCount, 1);
});

test("the evening round stops before any reminder if the fresh report fails", async (t) => {
  t.mock.method(dailySync, "triggerAndWait", () => ({
    unwrap: async () => { throw new Error("Fresh report unavailable"); },
  }));
  const reminder = t.mock.method(contemplationReminder, "triggerAndWait", () => { throw new Error("Unexpected reminder"); });
  await assert.rejects(runEveningContemplation({ timestamp: new Date(), dryRun: true }), /Fresh report unavailable/);
  assert.equal(reminder.mock.callCount(), 0);
});
