import assert from "node:assert/strict";
import { test } from "node:test";
import {
  importPaymentSnapshot, paymentHistoryOptions, paymentSnapshotName, validatePaymentSnapshot,
} from "./payment-history.js";

const month = "2028-03";
const fetched_at = "2028-03-02T10:00:00.000Z";

function fixture(count = 1) {
  const customer = { nr_contrato: "TEST-A", nm_consorciado: "SINTETICO" };
  const parcelas_pagas = Array.from({ length: count }, (_, i) => ({
    nr_contrato: customer.nr_contrato, nr_parcela: i + 1, ds_tipo: "NORMAL",
    nr_assembleia: null, dt_pagamento: "2028-02-29", vl_seguro: null, vl_multa: 0,
    vl_prestacao: 10, pc_pago: 1, origem: "servopa_extrato", fetched_at,
  }));
  return {
    generated_at: "2028-03-02T09-59-00-000Z", target_month: month, source: "Servopa / Parcelas Pagas",
    active_contract_count: 1, successful_contract_count: 1, error_count: 0, errors: [],
    overdue_snapshot: [], records: [{ customer, fetched_at, parcelas_pagas }],
  };
}

test("mês define nome fixo; só --apply explícito autoriza gravação", () => {
  assert.equal(paymentSnapshotName(month), "historico-parcelas-pagas-2028-03.json");
  assert.deepEqual(paymentHistoryOptions([], month), { month, apply: false });
  assert.deepEqual(paymentHistoryOptions(["--month", month, "--apply"]), { month, apply: true });
  for (const args of [[], ["--month", "../2028-03"], ["--month", "2028-13"],
    ["--month", month, "--apply=true"], ["--month", month, "--apply", "--apply"]]) {
    assert.throws(() => paymentHistoryOptions(args));
  }
});

test("dry run padrão aceita carimbo legado e só retorna totais", async () => {
  const result = await importPaymentSnapshot(fixture(), { month }, async () => assert.fail("escrita"));
  assert.deepEqual(result, { month, dryRun: true, contracts: 1, installments: 1, processed: 0 });
});

test("aplicação simulada preserva datas e envia somente parcelas em lotes", async () => {
  const snapshot = { ...fixture(201), generated_at: fetched_at };
  const sizes: number[] = [];
  const result = await importPaymentSnapshot(snapshot, { month, apply: true }, async batch => {
    sizes.push(batch.length);
    assert.deepEqual(batch, snapshot.records[0].parcelas_pagas.slice(batch[0].nr_parcela - 1,
      batch[0].nr_parcela - 1 + batch.length));
  });
  assert.deepEqual(sizes, [100, 100, 1]);
  assert.equal(result.processed, 201);
});

test("pagamentos da mesma parcela em três datas mantêm valores e percentuais separados", async () => {
  const data = fixture();
  const rows = data.records[0].parcelas_pagas;
  rows[0].ds_tipo = "EXTRA";
  rows.push(
    { ...rows[0], dt_pagamento: "2028-03-01", vl_prestacao: 20, pc_pago: 2 },
    { ...rows[0], dt_pagamento: "2028-03-02", vl_prestacao: 30, pc_pago: 3 },
  );
  const expected = structuredClone(rows);
  const result = await importPaymentSnapshot(data, { month, apply: true }, async batch => {
    assert.deepEqual(batch, expected);
  });
  assert.equal(result.processed, 3);
  assert.deepEqual(validatePaymentSnapshot(data, month).rows, expected);
});

test("datas iguais ou ausentes bloqueiam colisões antes da escrita, mesmo com valores distintos", async () => {
  for (const dt_pagamento of ["2028-02-29", null]) {
    const data = fixture();
    const row = { ...data.records[0].parcelas_pagas[0], dt_pagamento };
    const snapshot = { ...data, records: [{
      ...data.records[0], parcelas_pagas: [row, { ...row, vl_prestacao: 20 }],
    }] };
    await assert.rejects(importPaymentSnapshot(snapshot, { month, apply: true }, async () => assert.fail("escrita")),
      /pagamento duplicado ou ambíguo/);
  }
});

test("rejeita coletas parciais, origem, mês, contagens e contratos inconsistentes", () => {
  const data = fixture();
  for (const change of [
    { source: "outra" }, { target_month: "2028-04" }, { generated_at: "2028-02-30T00:00:00.000Z" },
    { errors: [{}] }, { error_count: 1 }, { successful_contract_count: 0 }, { active_contract_count: 2 },
    { records: [...data.records, ...data.records], active_contract_count: 2, successful_contract_count: 2 },
  ]) assert.throws(() => validatePaymentSnapshot({ ...data, ...change }, month));
});

test("erro na última parcela impede inclusive a primeira escrita", async () => {
  let writes = 0;
  for (const change of [
    { nr_contrato: "TEST-B" }, { nr_parcela: 1 }, { nr_parcela: -1 }, { nr_parcela: 1.5 },
    { ds_tipo: " " }, { dt_pagamento: "2027-02-29" }, { pc_pago: 101 }, { vl_multa: Infinity },
    { origem: "outra" }, { fetched_at: "2028-03-01T00:00:00.000Z" }, { extra: "SINTETICO" },
  ]) {
    const data = fixture(101);
    Object.assign(data.records[0].parcelas_pagas[100], change);
    await assert.rejects(importPaymentSnapshot(data, { month, apply: true }, async () => { writes++; }),
      /Histórico de pagamentos inválido/);
  }
  assert.equal(writes, 0);
});

test("falha de lote interrompe o restante sem expor a resposta", async () => {
  let calls = 0;
  await assert.rejects(importPaymentSnapshot(fixture(201), { month, apply: true }, async () => {
    if (++calls === 2) throw new Error("SINTETICO");
  }), { message: "Falha de importação após 100 parcelas confirmadas" });
  assert.equal(calls, 2);
});
