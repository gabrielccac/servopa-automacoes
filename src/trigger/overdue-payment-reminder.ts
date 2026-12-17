import { task } from "@trigger.dev/sdk";
import { runOverduePaymentReminder } from "../workflows/overdue-payment-reminder.js";

export { resolveReminderStage, getOverdueLogIdentity } from "../workflows/overdue-payment-reminder.js";

export const overduePaymentReminder = task({
  id: "overdue-payment-reminder",
  maxDuration: 900,
  queue: { concurrencyLimit: 1 },
  run: runOverduePaymentReminder,
});
