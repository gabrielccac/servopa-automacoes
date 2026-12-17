import assert from "node:assert/strict";
import test from "node:test";
import { simulateCustomerBid } from "./customer-bid-simulation.js";
import { getCustomerLanceOptions } from "./customer-lances.js";
import type { HttpClient } from "./http-client.js";

const customer = { grupo: "1", plano: "02", digito: "3", nr_contrato: "00123" };
const bid = { tp_lance: "FIDELIDADE", pct_lance: 30 };

function page(contracts: string[], fields = "") {
  return `
    <div class="current-info-data">
      <span>Grupo: 1</span>
      ${contracts.map(value => `<span>Contrato: <strong>${value}</strong></span>`).join("")}
    </div>
    <form id="frm_lance">
      ${fields}
      <div class="fidelidade-options"><label class="lance-option">
        <input type="radio" name="fidelidade-option" value="30_500_12">
      </label></div>
    </form>`;
}

const valid = page(["00123"]);

function session(initial: string, simulated = valid) {
  const posts: string[] = [];
  const client = {
    async get(path: string) {
      return new Response(path === "/vendas/lances" ? initial : "");
    },
    async post(path: string) {
      posts.push(path);
      return new Response(simulated);
    },
  } as unknown as HttpClient;
  return { client, posts };
}

for (const [reason, html] of Object.entries({
  ausente: page([], '<input type="hidden" name="contrato" value="00123">'),
  vazio: page([" "]),
  divergente: page(["123"]),
  ambíguo: page(["00123", "99999"]),
  "conflitante no formulário": page(["00123"], '<input name="contrato" value="99999">'),
  "duplicado com conflito": page(["00123"],
    '<input name="nr_contrato" value="99999"><input name="nr_contrato" value="00123">'),
})) {
  test(`contrato ${reason}: bloqueia opções e simulação antes do POST`, async () => {
    const { client, posts } = session(html);
    await assert.rejects(getCustomerLanceOptions(client, customer), /contract/i);
    await assert.rejects(simulateCustomerBid(client, customer, bid), /contract/i);
    assert.deepEqual(posts, []);
  });

  test(`contrato ${reason} após simulação: não libera registro`, async () => {
    const { client, posts } = session(valid, html);
    await assert.rejects(simulateCustomerBid(client, customer, bid), /contract/i);
    assert.deepEqual(posts, ["/vendas/lances"]);
  });
}

test("contrato confirmado nas duas páginas preserva opções e dados do registro", async () => {
  const { client, posts } = session(page([" 00123 ", "00123"]),
    page(["00123"], '<input name="contrato" value="00123"><input name="lance" value="D">'));
  const options = await getCustomerLanceOptions(client, customer);
  assert.equal(options.customerContextConfirmed, true);
  assert.equal(options.hasFidelidade30, true);
  assert.deepEqual(posts, []);

  const result = await simulateCustomerBid(client, customer, bid);
  assert.equal(result.customerContextConfirmed, true);
  assert.equal(result.currentInfo.contrato, "00123");
  assert.equal(result.simulationRequestPayload["fidelidade-option"], "30_500_12");
  assert.deepEqual(result.registerPayload, { contrato: "00123", lance: "D" });
  assert.deepEqual(posts, ["/vendas/lances"]);
});
