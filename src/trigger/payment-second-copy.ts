import { task } from "@trigger.dev/sdk";
import { handlePaymentSecondCopy } from "../lib/reminders/payment-second-copy.js";

export const paymentSecondCopy = task({
  id: "payment-second-copy",
  queue: { concurrencyLimit: 1 },
  maxDuration: 300,
  retry: { maxAttempts: 1 },
  run: handlePaymentSecondCopy,
});
