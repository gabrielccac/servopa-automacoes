import { task } from "@trigger.dev/sdk";
import { runSubmitBid } from "../workflows/submit-bid.js";

export { normalizeRequestedDtVenc, summarizeBidOutcome } from "../workflows/submit-bid.js";

export const submitBid = task({
  id: "submit-bid",
  maxDuration: 900,
  queue: { concurrencyLimit: 1 },
  run: runSubmitBid,
});
