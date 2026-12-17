import { getConfig } from "../config.js";
import { readDryRun } from "./shared.js";
import { normalizePhone } from "../parsers.js";
import { getCustomerPaymentInfo } from "../servopa/customer-payment-info.js";
import type { ServopaCustomerRef } from "../servopa/customer-context.js";
import { HttpClient } from "../servopa/http-client.js";
import { quoteCsvValue, supabaseRestGetAll } from "../supabase/client.js";
import { EffectError, runEffect } from "../supabase/effects.js";
import { fetchReminderLogs, type PaymentInstallmentRef } from "../supabase/reminder-logs.js";
import { getSendResponseExternalId, sendPdfMessage, sendTextMessage } from "../whatsapp/zapi.js";

export const SECOND_COPY_BUTTON_ID = "servopa-boleto-segunda-via";

interface ActiveContract {
  nr_contrato: string;
  nr_grupo: string | number;
  nr_cota: string;
  cd_whatsapp: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

export function parseSecondCopyRequest(payload: unknown, instanceId: string) {
  const event = asRecord(payload);
  if (event.type !== "ReceivedCallback" || event.instanceId !== instanceId || event.fromMe !== false ||
    event.isGroup || event.isNewsletter || event.broadcast || event.isStatusReply || event.isEdit ||
    event.waitingMessage || event.forwarded) return null;

  const { phone, referenceMessageId, messageId } = event;
  const isMessageId = (id: unknown): id is string => typeof id === "string" && /^[a-z\d_-]{1,128}$/i.test(id);
  if (typeof phone !== "string" || !/^\d{10,15}$/.test(phone) ||
    !isMessageId(referenceMessageId) || !isMessageId(messageId)) return null;

  const button = event.buttonsResponseMessage ?? event.buttonReply;
  const { buttonId, id } = asRecord(button);
  const text = asRecord(event.text).message;
  const isTextRequest = typeof text === "string" && /^(?:2[ªa]?|segunda)\s+via$/i.test(text.trim());
  if (button == null ? !isTextRequest : (buttonId ?? id) !== SECOND_COPY_BUTTON_ID) return null;
  return { phone, referenceMessageId, messageId };
}

export async function fetchInstallmentPdf(
  client: HttpClient,
  customer: ServopaCustomerRef,
  installment: PaymentInstallmentRef,
): Promise<Buffer | null> {
  const { boletos } = await getCustomerPaymentInfo(client, customer);
  const matches = boletos.filter(({ nr_parcela, ds_tipo }) =>
    nr_parcela === installment.number && ds_tipo === installment.kind,
  );
  if (matches.length !== 1 || !matches[0].boleto_url) return null;
  const url = new URL(matches[0].boleto_url);
  if (url.origin !== "https://www.consorcioservopa.com.br" || url.username || url.password) return null;

  try {
    const pdf = await client.getBuffer(url.pathname + url.search);
    return pdf.subarray(0, 5).toString() === "%PDF-" ? pdf : null;
  } catch {
    // A document URL can contain Servopa session data.
    throw new Error("Não foi possível baixar o PDF da Servopa");
  }
}

export async function handlePaymentSecondCopy(payload: unknown) {
  const config = getConfig();
  const request = parseSecondCopyRequest(payload, config.zapi.instanceId);
  if (!request) return { status: "ignored" as const };
  if (readDryRun(payload)) return { status: "dry-run" as const, sent: 0 };

  const logs = await fetchReminderLogs({ paymentMessageId: request.referenceMessageId });
  const targets = new Map<string, PaymentInstallmentRef>();
  for (const log of logs) {
    const installment = log.payment_installment;
    if (log.status === "sent" && log.external_message_id === request.referenceMessageId &&
      normalizePhone(log.cd_whatsapp) === request.phone && installment &&
      Number.isSafeInteger(installment.number) && typeof installment.kind === "string" && installment.kind.trim()) {
      targets.set(log.nr_contrato, installment);
    }
  }
  if (targets.size === 0) return { status: "ignored" as const };

  const contracts = encodeURIComponent([...targets.keys()].map(quoteCsvValue).join(","));
  const rows = await supabaseRestGetAll<ActiveContract>(
    `/rest/v1/bd_producao?select=nr_contrato,nr_grupo,nr_cota,cd_whatsapp&dt_cancelamento=is.null&nr_contrato=in.(${contracts})`,
  );
  const currentRefs: { customer: ServopaCustomerRef; installment: PaymentInstallmentRef }[] = [];
  for (const [nr_contrato, installment] of targets) {
    const active = rows.filter((row) => row.nr_contrato === nr_contrato);
    if (active.length !== 1 || normalizePhone(active[0].cd_whatsapp) !== request.phone) continue;
    const grupo = String(active[0].nr_grupo);
    const quota = /^(\d+)-(\d+)$/.exec(String(active[0].nr_cota));
    if (!quota || !/^\d+$/.test(grupo)) continue;
    const [, plano, digito] = quota;
    currentRefs.push({ customer: { nr_contrato, grupo, plano, digito }, installment });
  }
  if (currentRefs.length === 0) return { status: "ignored" as const };

  const client = new HttpClient(config.servopa);
  let sent = 0;
  let failed = 0;
  let blocked = 0;
  try {
    await client.login();
    for (const { customer, installment } of currentRefs) {
      try {
        const bytes = await fetchInstallmentPdf(client, customer, installment);
        if (!bytes) continue;

        const { grupo, plano, digito } = customer;
        const response = await runEffect(
          "second_copy",
          [`pdf:${request.messageId}:${customer.nr_contrato}`],
          () => sendPdfMessage(config.zapi, {
            phone: request.phone,
            fileName: `Boleto-${grupo}-${plano}-${digito}-parcela-${installment.number}.pdf`,
            bytes,
            messageId: request.messageId,
          }),
          getSendResponseExternalId,
        );
        if (getSendResponseExternalId(response)) sent++;
        else failed++;
      } catch (error) {
        if (error instanceof EffectError) blocked++;
        else failed++;
      }
    }
  } catch {
    failed = currentRefs.length;
  } finally {
    await client.logout().catch(() => undefined);
    await client.close().catch(() => undefined);
  }

  const unavailable = targets.size - sent - failed - blocked;
  if (unavailable || failed) {
    try {
      await runEffect("second_copy", [`notice:${request.messageId}`], () => sendTextMessage(config.zapi, {
        phone: request.phone,
        message: sent > 0
          ? "Enviei as guias disponíveis. As demais não puderam ser enviadas agora. Se precisar, nossa equipe pode ajudar."
          : "Não consegui enviar as guias desse lembrete agora. Se precisar, nossa equipe pode ajudar.",
      }), getSendResponseExternalId);
    } catch (error) {
      if (!(error instanceof EffectError && error.reason === "blocked")) throw error;
    }
  }
  return { status: "processed" as const, sent, unavailable, failed, ...(blocked ? { blocked } : {}) };
}
