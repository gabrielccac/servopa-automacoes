import { createHash } from "node:crypto";
import { supabaseRestPost } from "./client.js";

async function call(name: string, params: Record<string, string | null>): Promise<unknown> {
  const response = await supabaseRestPost("/rest/v1/rpc/" + name, params);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  return response.json();
}

export async function reserveTextReminder(key: string) {
  const p_key = createHash("sha256").update(key).digest("hex");
  const token = await call("reserve_text_reminder", { p_key });
  if (token === "completed") return null;
  if (typeof token !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(token)) {
    throw new Error("Text reminder not reserved; reconcile before retry");
  }
  return async (externalId: string | null) => {
    const confirmed = await call("finish_text_reminder", {
      p_key, p_token: token, p_external_id: externalId,
    });
    if (confirmed !== true) throw new Error("Text reminder completion not confirmed");
  };
}
