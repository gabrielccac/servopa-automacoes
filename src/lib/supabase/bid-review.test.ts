import assert from "node:assert/strict";
import test from "node:test";
import { summarizeBidOutcome } from "../../trigger/submit-bid.js";
import {
  classifyMonthlyBidLogs,
  prepareBidRegistration,
  PREVIOUS_PROTOCOL_ERROR,
} from "./bid-logs.js";

test("histórico mensal separa enviados, revisão manual e falhas que permitem nova tentativa", () => {
  const { submitted, manualReview } = classifyMonthlyBidLogs([
    { nr_contrato: " 11 ", status: "submitted", last_error: "WhatsApp inválido" },
    { nr_contrato: " 12 ", status: "failed", last_error: "Informe o PROTOCOLO  ANTERIOR!" },
    { nr_contrato: "13", status: "failed", last_error: PREVIOUS_PROTOCOL_ERROR },
    { nr_contrato: "14", status: "failed", last_error: "Erro de conexão" },
    { nr_contrato: "15", status: "failed", last_error: null },
    { nr_contrato: "16", status: "failed", last_error: "num_protocolo_ant obrigatório" },
    { nr_contrato: "17", status: "failed", last_error: "Existe lance anterior, informe o protocolo do lance anterior para registrar novo lance!" },
  ]);
  assert.deepEqual([...submitted], ["11"]);
  assert.deepEqual([...manualReview], ["12", "13", "16", "17"]);
  assert.equal(classifyMonthlyBidLogs([]).manualReview.size, 0);
});

test("protocolo anterior impede a construção do registro, inclusive com zeros à esquerda", () => {
  for (const protocol of [" 123 ", "000001", "A-2"]) {
    assert.equal(prepareBidRegistration({ contrato: "12", num_protocolo_ant: protocol }), null);
  }
});

test("campo ausente, vazio ou zerado libera o registro sem repassar o campo", () => {
  const bid = { contrato: "12", st_evento: "F" };
  assert.deepEqual(prepareBidRegistration(bid), bid);
  for (const protocol of ["", "  ", "0", " 000 "]) {
    assert.deepEqual(prepareBidRegistration({ ...bid, num_protocolo_ant: protocol }), bid);
  }
});

test("revisão isolada deixa o lote parcial sem atribuir falha de registro", () => {
  const summary = summarizeBidOutcome(0, new Set(["12"]), [{ status: "manual-review" }]);
  assert.equal(summary.status, "partial");
  assert.deepEqual(summary.manualReviewContracts, ["12"]);
  assert.equal(summary.manualReviewCount, 1);
  assert.equal(summary.errorCount, 0);
  assert.equal(summary.submittedCount, 0);
});

test("falhas não se sobrepõem e erro de mensagem preserva o lance enviado", () => {
  const summary = summarizeBidOutcome(1, new Set(), [
    { status: "failed" }, { status: "simulated" }, { status: "simulated" }, { status: "simulated" },
  ], [
    { status: "failed", step: "register" },
    { status: "failed", step: "customer-message" },
    { status: "submitted" },
  ]);
  assert.equal(summary.status, "partial");
  assert.equal(summary.precheckErrorCount, 1);
  assert.equal(summary.simulationErrorCount, 1);
  assert.equal(summary.registerErrorCount, 1);
  assert.equal(summary.messageErrorCount, 1);
  assert.equal(summary.errorCount, 4);
  assert.equal(summary.submittedCount, 2);
});

test("simulação com falha não conta como tentativa de registro", () => {
  const summary = summarizeBidOutcome(0, new Set(), [{ status: "failed" }]);
  assert.equal(summary.status, "partial");
  assert.equal(summary.registerErrorCount, 0);
  assert.equal(summary.errorCount, 1);
  assert.equal(summarizeBidOutcome(0, new Set()).status, "completed");
});
