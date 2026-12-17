import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

function preview(workflow, date) {
  const result = JSON.parse(execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./scripts/offline.mjs", "scripts/workflow.ts",
    workflow, "--date", date, "--fixture", `test-fixtures/${workflow}.json`,
  ], { encoding: "utf8" }));
  assert.equal(result.mode, "fixture-dry-run");
  assert.equal(result.asOfDate, date);
  assert.equal(result.workflow, workflow);
  return result;
}

const bid = preview("bid", "2026-07-28");
assert.equal(bid.requestedDtVenc, 8);
assert.equal(bid.fetchedCount, 2);
assert.equal(bid.selectedCount, 1);
assert.deepEqual(bid.planned.map(row => row.reason), ["matched", "requested_option_not_available"]);
console.log("Lances: FIXO 30 aceito; FIXO 15 não corresponde a FIDELIDADE 15. Sem registro.");

for (const [date, expected] of [
  ["2026-07-28", [1, 7, null]],
  ["2026-08-04", [null, 14, null]],
  ["2026-08-18", [null, 28, null]],
  ["2026-09-01", [null, 42, null]],
]) {
  const result = preview("overdue", date);
  assert.deepEqual(result.planned.map(row => row.stage?.overdueDay ?? null), expected);
  assert.equal(result.selectedCount, expected.filter(Boolean).length);
  console.log(`Atraso em ${date}: ${result.selectedCount} selecionado(s).`);
}
