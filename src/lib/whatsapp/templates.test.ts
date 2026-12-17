import assert from "node:assert/strict";
import test from "node:test";
import { buildPaymentDueMessage } from "./templates.js";

test("payment reminder message states the correct stage", () => {
  assert.match(buildPaymentDueMessage("Ana", "0001-1", 5), /vence em cinco dias/);
  assert.match(buildPaymentDueMessage("Ana", "0001-1", 2), /vence em dois dias/);
  assert.match(buildPaymentDueMessage("Ana", "0001-1", 0), /vence hoje/);
});
