import { AbortTaskRunError, logger, schedules } from "@trigger.dev/sdk";
import { readDryRun } from "../lib/reminders/shared.js";
import { getTodayIsoDateInSaoPaulo } from "../lib/supabase/customers.js";
import { contemplationReminder } from "./contemplation-reminder.js";
import { dailySync } from "./daily-sync.js";

export async function runEveningContemplation(payload: { timestamp: Date; dryRun?: boolean }) {
  if (!(payload.timestamp instanceof Date) || Number.isNaN(payload.timestamp.getTime())) {
    throw new AbortTaskRunError("A valid schedule timestamp is required");
  }
  const asOfDate = getTodayIsoDateInSaoPaulo(payload.timestamp);
  const dryRun = readDryRun(payload);
  if (asOfDate !== getTodayIsoDateInSaoPaulo()) {
    throw new AbortTaskRunError("Evening contemplation must start on its scheduled date in America/Sao_Paulo");
  }

  const sync = await dailySync.triggerAndWait({
    asOfDate,
    dryRun,
    sendSummary: false,
    refreshProductionOnly: true,
  }).unwrap();
  if (asOfDate !== getTodayIsoDateInSaoPaulo()) {
    throw new AbortTaskRunError("Evening contemplation date changed during sync");
  }

  const { fetchedCount, alreadyProcessedCount, sentCount, dryRunCount, skippedCount, errorCount } =
    await contemplationReminder.triggerAndWait({
      asOfDate,
      dryRun,
      todayOnly: true,
      respectIdempotency: true,
      sendSummary: false,
    }).unwrap();
  if (errorCount > 0) logger.warn("Evening contemplation sends failed", { asOfDate, errorCount });
  return { asOfDate, dryRun, sync, fetchedCount, alreadyProcessedCount, sentCount, dryRunCount, skippedCount, errorCount };
}

export const scheduledEveningContemplation = schedules.task({
  id: "scheduled-evening-contemplation",
  cron: {
    pattern: "0 20 * * *",
    timezone: "America/Sao_Paulo",
    window: "0m",
    environments: ["PRODUCTION"],
  },
  maxDuration: 1200,
  retry: { maxAttempts: 1 },
  queue: { concurrencyLimit: 1 },
  run: runEveningContemplation,
});
