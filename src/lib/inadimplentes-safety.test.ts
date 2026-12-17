import assert from "node:assert/strict";
import test from "node:test";
import { parseInadimplentesText } from "./pdf-parser.js";
import { planOverdueClosures } from "./supabase/daily-sync.js";
import { canRunOverdue } from "../trigger/daily-orchestrator.js";

const valid = "1000.0001-1 00001I10 X Cliente Teste 11 99999.0000 5 1 1,2 0,00 1.234,56";

test("ambiguous, empty and truncated reports cannot silently drop rows", () => {
  const [row] = parseInadimplentesText(valid);
  assert.equal(row.vl_atraso, 1234.56);
  assert.equal(row.nr_contrato, "00001I10");
  for (const text of ["", valid + " 1000.0002-1", valid + " " + valid,
    valid.replace("99999.0000", "-"), valid.replace("1.234,56", "erro")]) {
    assert.throws(() => parseInadimplentesText(text));
  }
});

test("a majority of closures requires review before any write", () => {
  const active = ["A", "B", "C", "D"].map(nr_contrato => ({ nr_contrato }));
  assert.throws(() => planOverdueClosures(active, new Set(["A"])), /3\/4/);
  assert.throws(() => planOverdueClosures(active, new Set()));
  assert.deepEqual(planOverdueClosures(active, new Set(["A","B"])), active.slice(2));
  assert.deepEqual(planOverdueClosures([], new Set(["A"])), []);
});

test("live overdue reminders require an explicitly successful sync", () => {
  assert.equal(canRunOverdue({}, false), false);
  assert.equal(canRunOverdue({ sync: { inadimplentes: { synced: false } } }, false), false);
  assert.equal(canRunOverdue({ sync: { inadimplentes: { synced: true } } }, false), true);
  assert.equal(canRunOverdue({ mode: "dry-run" }, true), true);
});
