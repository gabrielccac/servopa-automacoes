import assert from "node:assert/strict";
import { setImmediate as flushPromises } from "node:timers/promises";
import test from "node:test";
import { fetchDailyReports, fetchOrGenerateDownload, getTodayBrtText } from "./downloads.js";
import type { HttpClient } from "./http-client.js";

for (const grouped of [false, true]) {
  test(`daily reports: grouped=${grouped} polls without repeating generation`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date("2026-12-17T11:00:00Z") });
    const start = Date.now();
    const jobs = new Map<string, number>();
    let reads = 0;
    const client = {
      get: async () => {
        reads++;
        return new Response([...jobs].filter(([, at]) => Date.now() >= at).map(([key]) =>
          `<tr><td><div class="wrap">BD_${key}.csv</div></td><td>${getTodayBrtText()} 08:00:20</td><td><a href="/file">CSV</a></td></tr>`
        ).join(""));
      },
      postJson: async (_path: string, payload: { categoria: string }) => {
        const key = payload.categoria === "PRO" ? "PRODUCAO" : "CLIENTES";
        assert.equal(jobs.has(key), false);
        jobs.set(key, Date.now() + 20000);
        return new Response();
      },
    } as unknown as HttpClient;
    const result = fetchDailyReports(client, grouped);
    for (let i = 0; i < (grouped ? 4 : 8); i++) {
      await flushPromises();
      t.mock.timers.tick(5000);
    }
    assert.deepEqual((await result).map(file => file.fileName), ["BD_PRODUCAO.csv", "BD_CLIENTES.csv"]);
    assert.equal(Date.now() - start, grouped ? 20000 : 40000);
    assert.equal(reads, grouped ? 5 : 10);
    assert.equal(jobs.size, 2);
  });
}

test("a forced refresh ignores the existing morning report until a newer one is visible", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const today = getTodayBrtText();
  const morning = `<tr><td><div class="wrap">BD_PRODUCAO.csv</div></td><td>${today} 08:01:45</td><td><a href="/morning">CSV</a></td></tr>`;
  const evening = `<tr><td><div class="wrap">BD_PRODUCAO.csv</div></td><td>${today} 20:00:25</td><td><a href="/evening">CSV</a></td></tr>`;
  const options = {
    fileNameIncludes: "BD_PRODUCAO",
    triggerPayload: { dt_ini: "01/01/2025", dt_fin: today, grupo: "", ano: "", categoria: "PRO" },
  };
  let reads = 0;
  let generations = 0;
  const client = {
    get: async () => new Response(++reads >= 4 ? `<table>${morning}${evening}</table>` : `<table>${morning}</table>`),
    postJson: async () => { generations++; return new Response(); },
  } as unknown as HttpClient;

  assert.equal((await fetchOrGenerateDownload(client, options)).source, "cached");
  assert.equal(generations, 0);
  const refreshed = fetchOrGenerateDownload(client, { ...options, forceFresh: true });
  await flushPromises();
  t.mock.timers.tick(5000);
  await flushPromises();
  assert.equal(reads, 3);
  t.mock.timers.tick(5000);
  const file = await refreshed;
  assert.equal(generations, 1);
  assert.equal(file.source, "generated");
  assert.match(file.fileUrl, /\/evening$/);
});
