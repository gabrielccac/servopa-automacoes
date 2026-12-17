import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { historyCli } from "../../scripts/history.js";
import { capture, diffRules, readSnapshot, replay } from "./history.js";

const row = {
  contract: "TEST-A", group: 1, quota: "01-1", assembly: 3,
  hierarchy: [15, 30], available: [30, 15], current: null, sent: [],
  overdue: { active: true, first: "2028-02-28" },
};
const date = "2028-02-29";

test("oferta individual sem estado, evolução, bloqueios e ausência de evidência", () => {
  const last = { tp_lance: "FIDELIDADE", pct_lance: 15 };
  const cases = [
    {}, { current: { ...last, pct_lance: 30 } }, { current: last }, { sent: [15] },
    { hierarchy: null }, { available: null }, { available: [20] }, { hierarchy: [] },
  ];
  const snapshot = capture(cases.map((item, i) => ({ ...row, ...item, contract: `T${i}` })), date);
  assert.deepEqual(snapshot.baseline.map(item => item.offer.reason), [
    "available", "available", "already_at_last_tier", "already_sent_offer",
    "group_rules_unavailable", "availability_unknown", "next_offer_not_available", "group_has_no_fidelidade",
  ]);
  assert.equal(snapshot.baseline[0].offer.pct, 15);
  assert.equal(snapshot.baseline[1].offer.pct, 15);
});

test("replay por dia civil mantém ciclo, data e decisões originais", () => {
  const snapshot = capture([row, { ...row, contract: "TEST-B", overdue: { ...row.overdue, active: false } }], date);
  const original = structuredClone(snapshot);
  for (const [day, label] of Object.entries({
    "2028-02-29": "day_1", "2028-03-06": "day_7", "2028-03-13": "day_14",
    "2028-03-27": "day_14_repeat", "2028-03-28": "outside_schedule",
  })) {
    const [active, inactive] = replay(snapshot, day).results;
    assert.equal(active.decision.overdue.reason, label);
    assert.equal(inactive.decision.overdue.eligible, false);
  }
  assert.deepEqual(snapshot, original);
  assert.deepEqual(diffRules(snapshot).changes, []);
});

test("diff usa a evidência salva das duas regras sem confundir contratos", () => {
  const old = capture([row, { ...row, contract: "TEST-B" }], date);
  const baseline = old.baseline[1];
  old.rules.offer = "group-hierarchy-v1";
  old.rules.overdue = "test-old";
  const snapshot = readSnapshot({ ...old, baseline: [old.baseline[0], {
    ...baseline, offer: { eligible: false, reason: "unknown_bid", pct: null },
    overdue: { eligible: false, reason: "outside_schedule", day: null },
  }] });
  const diff = diffRules(snapshot);
  assert.equal(diff.changes.length, 1);
  assert.equal(diff.changes[0].input.contract, "TEST-B");
  assert.deepEqual(diff.changes[0].changed, ["offer", "overdue"]);
  assert.equal(diff.changes[0].before.offer.eligible, false);
  assert.deepEqual(diff.changes[0].after, baseline);
});

test("rejeita dados extras, datas impossíveis, duplicidade, versão e baseline inválidos", () => {
  for (const rows of [[row, row], [{ ...row, phone: "test" }], [{ ...row, hierarchy: [101] }]]) {
    assert.throws(() => capture(rows, date));
  }
  const snapshot = capture([row], date);
  assert.throws(() => replay(snapshot, "2027-02-29"));
  assert.throws(() => readSnapshot({ ...snapshot, schemaVersion: 2 }));
  assert.throws(() => readSnapshot({ ...snapshot, baseline: [] }));
  assert.throws(() => historyCli(["replay", "../test.json"]), /apenas o nome/);
});

test("CLI: importa, protege snapshot, reproduz e compara em exports/", t => {
  const directory = new URL("../../exports/", import.meta.url);
  mkdirSync(directory, { recursive: true });
  assert.ok(lstatSync(directory).isDirectory());
  const source = `test-${randomUUID()}.json`;
  const target = `test-${randomUUID()}.json`;
  writeFileSync(new URL(source, directory), JSON.stringify([row]), { flag: "wx" });
  t.after(() => unlinkSync(new URL(source, directory)));
  const args = ["capture", source, "--date", date, target];
  historyCli(args);
  t.after(() => unlinkSync(new URL(target, directory)));
  assert.throws(() => historyCli(args), /EEXIST/);
  const snapshot = capture([row], date);
  assert.deepEqual(historyCli(["replay", target, "--date", "2028-03-06"]), replay(snapshot, "2028-03-06"));
  assert.deepEqual(historyCli(["diff", target]), diffRules(snapshot));
});
