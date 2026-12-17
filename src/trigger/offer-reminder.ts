import { task } from "@trigger.dev/sdk";
import { runOfferReminder } from "../workflows/offer-reminder.js";

export { getNextOfferStep, chooseOfferForCustomer } from "../workflows/offer-reminder.js";

export const offerReminder = task({
  id: "offer-reminder",
  maxDuration: 900,
  retry: { maxAttempts: 1 },
  queue: { concurrencyLimit: 1 },
  run: runOfferReminder,
});
