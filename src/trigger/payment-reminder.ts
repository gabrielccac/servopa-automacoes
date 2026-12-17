import { task } from "@trigger.dev/sdk";
import { runPaymentReminder } from "../workflows/payment-reminder.js";

export const paymentReminder = task({
  id: "payment-reminder",
  maxDuration: 900,
  queue: { concurrencyLimit: 1 },
  run: runPaymentReminder,
});
