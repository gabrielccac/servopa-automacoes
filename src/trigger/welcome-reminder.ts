import { task } from "@trigger.dev/sdk";
import { dispatchGreetings } from "../lib/reminders/welcome.js";
import { parseAsOfDate } from "../lib/reminders/shared.js";
import { getTodayIsoDateInSaoPaulo } from "../lib/supabase/customers.js";

export const welcomeReminder = task({
  id: "welcome-reminder",
  queue: { concurrencyLimit: 1 },
  retry: { maxAttempts: 1 },
  run: async (payload: { dryRun?: boolean; asOfDate?: string }) => {
    const date = parseAsOfDate(payload?.asOfDate) ?? getTodayIsoDateInSaoPaulo();
    const dryRun = payload?.dryRun !== false;
    return { dryRun, date, ...await dispatchGreetings(dryRun, date) };
  },
});
