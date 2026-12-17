import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const code = readFileSync(new URL("../../../scripts/n8n-offer-reply.js", import.meta.url), "utf8");
const route = new Function("$vars", "$input", code);

test("router n8n: um grupo por resposta; não confia no percentual ou nome", () => {
  const event = (action: string, instanceId = "test") => ({ json: { body: {
    type: "ReceivedCallback", instanceId, status: "RECEIVED", isGroup: false,
    fromMe: false, phone: "5500000000000", referenceMessageId: "ref",
    buttonReply: { buttonId: "offer|" + encodeURIComponent(JSON.stringify({
      v: 1, action, pct_lance: 99, contratos: [{ nr_contrato: "001" }, { nr_contrato: "002" }],
    })) },
  } } });
  const actions = ["accept_offer_group", "offer_questions"];
  const items = [...actions.map(a => event(a)), event("other"), event(actions[0], "wrong"), { json: {} }];
  const result = route({ SERVOPA_INSTANCE_ID: "test" }, { all: () => items });
  assert.deepEqual(result, actions.map((p_action, item) => ({
    pairedItem: { item },
    json: { p_action, p_reference: "ref", p_phone: "5500000000000", p_contracts: ["001", "002"] },
  })));
});
