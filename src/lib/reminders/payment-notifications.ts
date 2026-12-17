import type { CustomerPaymentInstallment } from "../servopa/customer-payment-info.js";
import { normalizePhone } from "../parsers.js";
import { quoteCsvValue, supabaseRestGetAll } from "../supabase/client.js";
import { EffectError, runEffect } from "../supabase/effects.js";
import { upsertReminderLogs, type UpsertReminderLogInput } from "../supabase/reminder-logs.js";
import { getSendResponseExternalId, type ZApiButtonAction, type ZApiConfig } from "../whatsapp/zapi.js";
import { sendReminderMessage } from "./shared.js";
import { SECOND_COPY_BUTTON_ID } from "./payment-second-copy.js";

const SERVOPA_ORIGIN = "https://www.consorcioservopa.com.br";
const SECOND_COPY = {
  id: SECOND_COPY_BUTTON_ID,
  type: "REPLY",
  label: "2ª via",
} as const;

export interface PendingPaymentReminder<T> {
  context: T;
  phone: string;
  quota: string;
  message: string;
  boleto: CustomerPaymentInstallment;
  refreshLinks: () => Promise<void>;
  log: Pick<UpsertReminderLogInput,
    "idempotency_key" | "nr_contrato" | "nm_consorciado" | "cd_whatsapp" | "reminder_type" | "reference_date"
  >;
}

type PaymentReminderLogger = {
  warn: (message: string, data?: Record<string, unknown>) => void;
  error: (message: string, data?: Record<string, unknown>) => void;
};

interface HolderRow {
  nr_contrato: string;
  nm_cpfcnpj_consorciado: string | null;
  cd_whatsapp: string | null;
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

async function groupReminders<T>(pending: PendingPaymentReminder<T>[], logger: PaymentReminderLogger) {
  const byKey = new Map(pending.map((item) => [item.log.idempotency_key, item]));
  const unique = [...byKey.values()];
  const scopeOf = (item: PendingPaymentReminder<T>) =>
    JSON.stringify([item.phone, item.log.reminder_type, item.log.reference_date]);
  const candidates = [...groupBy(unique, scopeOf).values()].filter((group) => group.length > 1).flat();
  if (candidates.length === 0) return unique.map((item) => [item]);

  const contracts = [...new Set(candidates.map((item) => item.log.nr_contrato))];
  const holders = new Map<string, { phone: string; document: string } | null>();
  try {
    for (let offset = 0; offset < contracts.length; offset += 100) {
      const filter = encodeURIComponent(contracts.slice(offset, offset + 100).map(quoteCsvValue).join(","));
      const rows = await supabaseRestGetAll<HolderRow>(
        `/rest/v1/bd_producao?select=nr_contrato,nm_cpfcnpj_consorciado,cd_whatsapp&nr_contrato=in.(${filter})`,
      );
      for (const row of rows) {
        const document = String(row.nm_cpfcnpj_consorciado ?? "").replace(/[.\/\s-]/g, "").toUpperCase();
        const phone = normalizePhone(row.cd_whatsapp);
        const identity = phone && /^(?:\d{11}|[0-9A-Z]{12}\d{2})$/.test(document) && !/^(.)\1+$/.test(document)
          ? { phone, document }
          : null;
        const previous = holders.get(row.nr_contrato);
        const sameIdentity = previous?.phone === identity?.phone && previous?.document === identity?.document;
        holders.set(row.nr_contrato, previous === undefined || sameIdentity ? identity : null);
      }
    }
  } catch {
    logger.warn("Payment reminder holder lookup failed; sending individual reminders");
    return unique.map((item) => [item]);
  }

  return [...groupBy(unique, (item) => {
    const identity = holders.get(item.log.nr_contrato);
    if (identity?.phone === item.phone) {
      return JSON.stringify([scopeOf(item), identity.document]);
    }
    return item.log.idempotency_key;
  }).values()];
}

function officialUrl(link: string | null): URL | null {
  if (!link) return null;
  try {
    const url = new URL(link);
    return url.origin === SERVOPA_ORIGIN && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

async function hasPublicPixCode(url: URL): Promise<boolean> {
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return false;
    // The portal can return HTTP 200 with an error page. Require a Pix copy-and-paste payload.
    return /000201[^<>"\r\n]*br\.gov\.bcb\.pix[^<>"\r\n]*6304[\da-f]{4}/i.test(await response.text());
  } catch {
    return false;
  }
}

async function paymentButtons(boleto: CustomerPaymentInstallment): Promise<ZApiButtonAction[]> {
  const buttons: ZApiButtonAction[] = [];
  const document = officialUrl(boleto.boleto_url);
  const pix = officialUrl(boleto.pix_url);
  if (document) buttons.push({ id: "1", type: "URL", label: "Boleto", url: document.href });
  if (pix && await hasPublicPixCode(pix)) {
    buttons.push({ id: String(buttons.length + 1), type: "URL", label: "Pix", url: pix.href });
  }
  return [...buttons, SECOND_COPY];
}

export async function dispatchPaymentReminders<T>(
  zapi: ZApiConfig,
  pending: PendingPaymentReminder<T>[],
  dryRun: boolean,
  logger: PaymentReminderLogger,
) {
  type Send = Awaited<ReturnType<typeof sendReminderMessage>>;
  const results: (Send & { context: T; status: "sent" | "dry-run"; reminderMessage: string } |
    { context: T; status: "failed"; error: string })[] = [];
  const groups = await groupReminders(pending, logger);
  const fallback = [SECOND_COPY];
  let sentMessageCount = 0;
  let logErrorCount = 0;

  for (const group of groups) {
    const [first] = group;
    const grouped = group.length > 1;
    const paymentMessage = grouped
      ? [
          first.log.reminder_type.startsWith("overdue_")
            ? "Olá! Estas cotas do seu consórcio têm parcelas em atraso:"
            : "Olá! Estas cotas do seu consórcio têm parcelas próximas do vencimento:",
          ...group.map((item) => `• ${item.quota}`),
        ].join("\n")
      : first.message;
    const reminderMessage = `${paymentMessage}\n\nToque em 2ª via ou responda a esta mensagem com “2ª via” para receber ${grouped ? "os boletos" : "o boleto"} aqui no WhatsApp.`;

    let outcome: Send | { error: string; protected: boolean };
    try {
      const send = async () => sendReminderMessage(zapi, {
        phone: first.phone,
        message: reminderMessage,
        buttonActions: grouped || dryRun ? fallback : await paymentButtons(first.boleto),
        fallbackButtonActions: fallback,
        refreshButtonActions: grouped ? undefined : async () => {
          await first.refreshLinks();
          return paymentButtons(first.boleto);
        },
        dryRun,
      });
      outcome = dryRun ? await send() : await runEffect(
        "payment",
        group.map((item) => item.log.idempotency_key),
        send,
        (result) => getSendResponseExternalId(result.sendResponse),
      );
      if (!dryRun) sentMessageCount++;
    } catch (error) {
      outcome = { error: error instanceof Error ? error.message : String(error), protected: error instanceof EffectError };
    }

    for (const item of group) {
      results.push("error" in outcome
        ? { context: item.context, status: "failed", error: outcome.error }
        : { context: item.context, status: dryRun ? "dry-run" : "sent", reminderMessage, ...outcome });
    }
    // A previous attempt may already have sent this group.
    if (dryRun || ("error" in outcome && outcome.protected)) continue;

    const status = "error" in outcome ? "failed" : "sent";
    const sentAt = status === "sent" ? new Date().toISOString() : null;
    const externalId = "error" in outcome ? null : getSendResponseExternalId(outcome.sendResponse);
    const lastError = "error" in outcome ? outcome.error : null;
    try {
      await upsertReminderLogs(group.map((item) => ({
        ...item.log,
        status,
        message_body: reminderMessage,
        external_message_id: externalId,
        cd_whatsapp: item.phone,
        payment_installment: item.boleto.nr_parcela != null && item.boleto.ds_tipo
          ? { number: item.boleto.nr_parcela, kind: item.boleto.ds_tipo }
          : null,
        last_error: lastError,
        sent_at: sentAt,
      })));
    } catch (error) {
      logErrorCount += group.length;
      logger.error("Payment reminder logs could not be saved", {
        contracts: group.map((item) => item.log.nr_contrato),
        status,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { results, sentMessageCount, plannedMessageCount: groups.length, logErrorCount };
}
