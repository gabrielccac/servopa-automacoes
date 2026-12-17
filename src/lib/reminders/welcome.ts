import { createHash } from "node:crypto";
import { normalizePhone } from "../parsers.js";
import { runEffect } from "../supabase/effects.js";
import { supabaseRestGetAll, supabaseRestPatch, supabaseRestPost } from "../supabase/client.js";
import { normalizeDocument } from "../supabase/customers.js";
import { buildWelcomeMessage } from "../whatsapp/templates.js";
import { getSendResponseExternalId, getZApiConfig, sendTextMessage } from "../whatsapp/zapi.js";

type Identity = { nm_cpfcnpj_consorciado: string | null };
type Contract = Identity & { nr_contrato: string; nm_consorciado: string | null; cd_whatsapp: string | null };
const logs = "/rest/v1/reminder_logs";

function key(row: Identity) {
  const doc = normalizeDocument(row.nm_cpfcnpj_consorciado);
  if (!doc || ![11, 14].includes(doc.length) || /^(.)\1+$/.test(doc)) return null;
  return "welcome:" + createHash("sha256").update(doc).digest("hex");
}

function phoneOf(row: Contract) {
  const digits = normalizePhone(row.cd_whatsapp);
  if (!digits || !/^[1-9]\d{9,14}$/.test(digits)) return null;
  return digits.length <= 11 ? "55" + digits : digits;
}

function activeContracts() {
  return supabaseRestGetAll<Contract>(
    "/rest/v1/bd_producao?select=nr_contrato,nm_consorciado,nm_cpfcnpj_consorciado,cd_whatsapp&dt_cancelamento=is.null&order=nr_contrato",
  );
}

export async function queueNewCustomers(incoming: Identity[], date: string) {
  const previous = await supabaseRestGetAll<Identity>(
    "/rest/v1/bd_clientes?select=nm_cpfcnpj_consorciado&order=nm_cpfcnpj_consorciado",
  );
  const known = new Set(previous.map(key).filter(Boolean));
  if (!known.size) return 0; // First import establishes the baseline.
  const fresh = new Set(incoming.map(key).filter(k => k && !known.has(k)));
  if (!fresh.size) return 0;
  const pending = [];
  for (const row of await activeContracts()) {
    const id = key(row);
    if (!id || !fresh.delete(id)) continue;
    pending.push({
      idempotency_key: id, reminder_type: "welcome", reference_date: date,
      nr_contrato: row.nr_contrato, nm_consorciado: row.nm_consorciado,
      cd_whatsapp: row.cd_whatsapp, status: "pending",
    });
  }
  if (!pending.length) return 0;
  const response = await supabaseRestPost(logs + "?on_conflict=idempotency_key", pending, {
    headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
  });
  if (!response.ok) throw new Error(`Welcome queue failed: HTTP ${response.status}`);
  return (await response.json() as unknown[]).length;
}

async function transition(id: string, from: string, changes: Record<string, unknown>) {
  const response = await supabaseRestPatch(
    `${logs}?id=eq.${encodeURIComponent(id)}&reminder_type=eq.welcome&status=eq.${from}`,
    changes, { headers: { Prefer: "return=representation" } },
  );
  if (!response.ok) throw new Error("Welcome log update failed");
  return (await response.json() as unknown[]).length === 1;
}

export async function dispatchGreetings(dryRun: boolean, date: string) {
  const pending = await supabaseRestGetAll<{ id: string; idempotency_key: string; status: string }>(
    logs + "?select=id,idempotency_key,status&reminder_type=eq.welcome&status=in.(pending,sending,failed)&reference_date=lte." + date + "&order=id",
  );
  const result = { sentCount: 0, skippedCount: 0, errorCount: 0, logErrorCount: 0, dryRunCount: 0 };
  if (!pending.length) return result;
  const contracts = await activeContracts();
  for (const item of pending) {
    if (item.status !== "pending") { result.errorCount++; continue; }
    const customer = contracts.find(row => key(row) === item.idempotency_key && phoneOf(row));
    if (!customer) { result.skippedCount++; continue; }
    const phone = phoneOf(customer)!;
    const message = buildWelcomeMessage(customer.nm_consorciado);
    if (dryRun) { result.dryRunCount++; continue; }
    // Conditional claim: a replay cannot resend after a timeout or failed log write.
    if (!await transition(item.id, "pending", {
      status: "sending", message_body: message, cd_whatsapp: phone,
      nr_contrato: customer.nr_contrato, nm_consorciado: customer.nm_consorciado,
    })) { result.skippedCount++; continue; }
    let externalId: string | null = null;
    try {
      const sent = await runEffect("welcome", [item.idempotency_key],
        () => sendTextMessage(getZApiConfig(), { phone, message }), getSendResponseExternalId);
      externalId = getSendResponseExternalId(sent);
    } catch {
      // Unknown delivery state: require reconciliation before another attempt.
    }
    if (externalId) result.sentCount++;
    else result.errorCount++;
    const saved = await transition(item.id, "sending", externalId
      ? { status: "sent", sent_at: new Date().toISOString(), external_message_id: externalId, last_error: null }
      : { status: "failed", last_error: "Envio não confirmado pela Z-API; conferir antes de reenviar" }
    ).catch(() => false);
    if (!saved) result.logErrorCount++;
  }
  return result;
}
