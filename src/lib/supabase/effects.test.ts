import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runEffect } from "./effects.js";

Object.assign(process.env, {
  SERVOPA_EFFECTS: "true", SERVOPA_CPF_CNPJ: "fixture", SERVOPA_SENHA: "fixture",
  SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "fixture",
  ZAPI_INSTANCE_ID: "test", ZAPI_INSTANCE_TOKEN: "fixture", ZAPI_CLIENT_TOKEN: "fixture",
});

function setup(t: TestContext, failure = "") {
  const owned = new Set<string>();
  const completions: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { p_keys, p_kind, p_external_id } = JSON.parse(String(init.body));
    assert.equal(p_kind, "offer");
    assert.ok(p_keys.every((key: string) => /^[a-f0-9]{64}$/.test(key)));
    if (url.endsWith("/reserve_effect")) {
      if (failure === "reserve") return new Response(null, { status: 503 });
      if (p_keys.some((key: string) => owned.has(key))) return Response.json(null);
      for (const key of p_keys) owned.add(key);
      return Response.json("12345678-0000-4000-8000-000000000001");
    }
    assert.ok(url.endsWith("/finish_effect"));
    completions.push(p_external_id);
    return Response.json(failure !== "finish");
  });
  const execute = t.mock.fn(async () => {
    if (failure === "timeout") throw new Error("timeout");
    return failure === "no-id" ? "" : "provider-id";
  });
  const send = (keys: string[]) => runEffect("offer", keys, execute, id => id);
  return { send, execute, completions };
}

test("grouped offers cannot be resent by regrouping or concurrent runs", async t => {
  const { send, execute, completions } = setup(t);
  const attempts = await Promise.allSettled([send(["B", "A"]), send(["A", "B"])]);
  assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
  await assert.rejects(send(["A", "C"]), /blocked/);
  assert.equal(await send(["C"]), "provider-id");
  assert.equal(execute.mock.callCount(), 2);
  assert.deepEqual(completions, ["provider-id", "provider-id"]);
});

for (const failure of ["reserve", "timeout", "no-id", "finish"]) {
  test(`no automatic retry on ${failure}`, async t => {
    const { send, execute, completions } = setup(t, failure);
    await assert.rejects(send(["A"]), failure === "reserve" ? /unavailable/ : /uncertain/);
    await assert.rejects(send(["A"]));
    assert.equal(execute.mock.callCount(), failure === "reserve" ? 0 : 1);
    assert.deepEqual(completions, failure === "reserve" ? [] : [failure === "finish" ? "provider-id" : null]);
  });
}
