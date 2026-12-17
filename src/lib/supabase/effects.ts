import { createHash } from "node:crypto";
import { supabaseRestPost } from "./client.js";

type Kind = "offer" | "payment" | "second_copy" | "bid" | "bid_receipt" | "welcome" | "offer_reply";

export class EffectError extends Error {
  constructor(readonly reason: "blocked" | "uncertain" | "unavailable") {
    super(`Operation ${reason}; reconcile before retry`);
  }
}

async function rpc(name: string, params: object): Promise<unknown> {
  const response = await supabaseRestPost("/rest/v1/rpc/" + name, params);
  if (!response.ok) throw new Error(`Operation RPC HTTP ${response.status}`);
  return response.json();
}

// Call only after dry-run selection and local validation. A grouped send owns
// every constituent key, even if a later retry groups the same contracts differently.
export async function runEffect<T>(
  kind: Kind, keys: string[], execute: () => Promise<T>, externalId: (result: T) => string | null,
): Promise<T> {
  const mode = process.env.SERVOPA_EFFECTS;
  if (mode === undefined || mode === "false") return execute();
  if (mode !== "true" || !keys.length || keys.some(key => !key?.trim())) {
    throw new EffectError("unavailable");
  }
  const params = {
    p_kind: kind,
    p_keys: [...new Set(keys.map(key => createHash("sha256").update(key.trim()).digest("hex")))].sort(),
  };
  const token = await rpc("reserve_effect", params).catch(() => { throw new EffectError("unavailable"); });
  if (token === null) throw new EffectError("blocked");
  if (typeof token !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(token)) {
    throw new EffectError("unavailable");
  }
  const finish = (id: string | null) => rpc("finish_effect", {
    ...params, p_token: token, p_external_id: id,
  }).catch(() => false);
  let result: T;
  let id: string | undefined;
  try {
    result = await execute();
    id = externalId(result)?.trim();
  } catch {
    await finish(null);
    throw new EffectError("uncertain");
  }
  if (await finish(id || null) !== true || !id) throw new EffectError("uncertain");
  return result;
}
