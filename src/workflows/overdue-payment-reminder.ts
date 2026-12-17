import { logger } from "@trigger.dev/sdk";
import { getConfig } from "../lib/config.js";
import {
  getCustomerPaymentInfo,
  refreshCustomerPaymentLinks,
  type CustomerPaymentInfoResult,
  type CustomerPaymentInstallment,
} from "../lib/servopa/customer-payment-info.js";
import type { ServopaCustomerRef } from "../lib/servopa/customer-context.js";
import { HttpClient } from "../lib/servopa/http-client.js";
import {
  parseIsoDateOnly, resolveReminderStage, getOverdueLogIdentity, type OverdueReminderStage,
} from "../lib/reminders/overdue-policy.js";
export { resolveReminderStage, getOverdueLogIdentity } from "../lib/reminders/overdue-policy.js";
import { normalizePhone } from "../lib/parsers.js";
import { dispatchPaymentReminders, type PendingPaymentReminder } from "../lib/reminders/payment-notifications.js";
import {
  logReminderProgress,
  parseReminderPayload,
  sleep,
  type ReminderTaskInput,
} from "../lib/reminders/shared.js";
import {
  fetchReminderLogs,
  isTerminalReminderLogStatus,
  upsertReminderLog,
} from "../lib/supabase/reminder-logs.js";
import {
  fetchOverduePaymentRecords,
  getTodayIsoDateInSaoPaulo,
  type OverduePaymentRecord,
} from "../lib/supabase/customers.js";
import {
  buildOverduePaymentD1Message,
  buildOverduePaymentD7Message,
  buildOverduePaymentD15Message,
} from "../lib/whatsapp/templates.js";
import {
  getZApiConfig,
  sendExecutionSummary,
  type ZApiSendTextResponse,
} from "../lib/whatsapp/zapi.js";

type OverdueReminderTaskInput = ReminderTaskInput<OverduePaymentRecord>;

function getDryRunReferenceDate(payload: unknown): string {
  if (
    payload &&
    typeof payload === "object" &&
    "dryRun" in payload &&
    (payload as { dryRun?: unknown }).dryRun === true
  ) {
    const referenceDate = (payload as { referenceDate?: unknown }).referenceDate;
    if (typeof referenceDate === "string" && parseIsoDateOnly(referenceDate)) {
      return referenceDate;
    }
  }

  return getTodayIsoDateInSaoPaulo();
}

const OVERDUE_CUSTOMER_KEYS = ["nr_contrato", "nr_cota", "dt_primeira_ocorrencia"];

interface OverdueSelectionTarget {
  selectedBoleto: CustomerPaymentInstallment;
  selectedStrategy: "single" | "diluicao" | "latest";
  hasMultiplePendencies: boolean;
}

type OverduePaymentReminderResult =
  | {
      customer: OverduePaymentRecord;
      status: "sent" | "dry-run";
      stage: OverdueReminderStage;
      selectedTarget: OverdueSelectionTarget;
      paymentInfo: CustomerPaymentInfoResult;
      reminderMessage: string;
      sendMode: "button-actions" | "text" | "dry-run";
      sendResponse: ZApiSendTextResponse | null;
    }
  | {
      customer: OverduePaymentRecord;
      status: "skipped";
      stage: OverdueReminderStage;
      reason: string;
      paymentInfo: CustomerPaymentInfoResult;
    }
  | {
      customer: OverduePaymentRecord;
      status: "failed";
      stage: OverdueReminderStage;
      error: string;
    };

type OverdueSuccessfulReminderResult = Extract<
  OverduePaymentReminderResult,
  { status: "sent" | "dry-run" }
>;

function isOverdueSentResult(
  result: OverduePaymentReminderResult,
): result is OverdueSuccessfulReminderResult & { status: "sent" } {
  return result.status === "sent";
}

function isOverdueDryRunResult(
  result: OverduePaymentReminderResult,
): result is OverdueSuccessfulReminderResult & { status: "dry-run" } {
  return result.status === "dry-run";
}

function parseCustomerRef(record: OverduePaymentRecord): ServopaCustomerRef {
  const contract = String(record.nr_contrato || "").trim();
  const cota = String(record.nr_cota || "").trim();
  const cotaMatch = cota.match(/^(\d+)\.(\d+)-(\d+)$/);

  if (!contract) {
    throw new Error("Missing nr_contrato in overdue record");
  }

  if (!cotaMatch) {
    throw new Error(`Could not parse nr_cota from overdue record: ${cota}`);
  }

  return {
    grupo: cotaMatch[1],
    plano: cotaMatch[2],
    digito: cotaMatch[3],
    nr_contrato: contract,
  };
}

function isDiluicaoBoleto(boleto: CustomerPaymentInstallment): boolean {
  return String(boleto.ds_tipo || "").toLowerCase().includes("dilu");
}

function selectLatestBoleto(boletos: CustomerPaymentInstallment[]): CustomerPaymentInstallment {
  return [...boletos].sort((left, right) => {
    const leftParcela = left.nr_parcela ?? -1;
    const rightParcela = right.nr_parcela ?? -1;

    if (rightParcela !== leftParcela) {
      return rightParcela - leftParcela;
    }

    return (right.vl_atual ?? right.vl_emitido ?? 0) - (left.vl_atual ?? left.vl_emitido ?? 0);
  })[0];
}

function selectOverduePaymentTarget(
  boletos: CustomerPaymentInstallment[],
): OverdueSelectionTarget {
  if (boletos.length === 1) {
    return {
      selectedBoleto: boletos[0],
      selectedStrategy: "single",
      hasMultiplePendencies: false,
    };
  }

  const diluicaoBoleto = boletos.find(isDiluicaoBoleto);
  if (diluicaoBoleto) {
    return {
      selectedBoleto: diluicaoBoleto,
      selectedStrategy: "diluicao",
      hasMultiplePendencies: true,
    };
  }

  return {
    selectedBoleto: selectLatestBoleto(boletos),
    selectedStrategy: "latest",
    hasMultiplePendencies: true,
  };
}

function buildOverdueReminderMessage(
  stage: OverdueReminderStage,
  customer: OverduePaymentRecord,
  hasMultiplePendencies: boolean,
): string {
  if (stage.label === "day_1") {
    return buildOverduePaymentD1Message(
      customer.nm_consorciado,
      customer.nr_contrato,
      customer.nr_cota,
      hasMultiplePendencies,
    );
  }

  if (stage.label === "day_7") {
    return buildOverduePaymentD7Message(
      customer.nm_consorciado,
      customer.nr_contrato,
      customer.nr_cota,
      hasMultiplePendencies,
    );
  }

  return buildOverduePaymentD15Message(
    customer.nm_consorciado,
    customer.nr_contrato,
    customer.nr_cota,
    hasMultiplePendencies,
  );
}

function summarizeResult(result: OverduePaymentReminderResult) {
  if (result.status === "failed") {
    return {
      customer: result.customer,
      status: result.status,
      stage: result.stage,
      error: result.error,
    };
  }

  if (result.status === "skipped") {
    return {
      customer: result.customer,
      status: result.status,
      stage: result.stage,
      reason: result.reason,
      customerContextConfirmed: result.paymentInfo.customerContextConfirmed,
      boletoCount: result.paymentInfo.boletos.length,
      parcelaCount: result.paymentInfo.parcelas.length,
    };
  }

  return {
    customer: result.customer,
    status: result.status,
    stage: result.stage,
    customerContextConfirmed: result.paymentInfo.customerContextConfirmed,
    boletoCount: result.paymentInfo.boletos.length,
    parcelaCount: result.paymentInfo.parcelas.length,
    selectedStrategy: result.selectedTarget.selectedStrategy,
    selectedBoleto: {
      nr_parcela: result.selectedTarget.selectedBoleto.nr_parcela,
      ds_tipo: result.selectedTarget.selectedBoleto.ds_tipo,
      boleto_url: result.selectedTarget.selectedBoleto.boleto_url,
      pix_url: result.selectedTarget.selectedBoleto.pix_url,
    },
    reminderMessage: result.reminderMessage,
    sendMode: result.sendMode,
    sendResponse: result.sendResponse,
  };
}

export async function runOverduePaymentReminder(payload: unknown) {
  const { customers: payloadCustomers, dryRun, respectIdempotency, asOfDate, sendSummary } =
    parseReminderPayload(payload as OverdueReminderTaskInput, OVERDUE_CUSTOMER_KEYS);
  const fetchedRecords = payloadCustomers ?? (await fetchOverduePaymentRecords());
  const todayIso = asOfDate ?? getDryRunReferenceDate(payload);
  const stageEligibleRecords = fetchedRecords
    .map((customer) => ({
      customer,
      stage: resolveReminderStage(customer, todayIso),
    }))
    .filter(
      (
        entry,
      ): entry is { customer: OverduePaymentRecord; stage: OverdueReminderStage } =>
        entry.stage !== null,
    );
  const shouldApplyReminderLogFilter = !payloadCustomers || respectIdempotency;
  const shouldPersistReminderLogs = !dryRun;
  const zapiConfig = getZApiConfig();
  const existingLogs =
    shouldApplyReminderLogFilter || shouldPersistReminderLogs
      ? await fetchReminderLogs({
          idempotencyKeys: stageEligibleRecords.map(({ customer, stage }) =>
            getOverdueLogIdentity(customer, stage).idempotencyKey,
          ),
        })
      : [];
  const existingLogsByKey = new Map(existingLogs.map((log) => [log.idempotency_key, log]));
  const selectedRecords = shouldApplyReminderLogFilter
    ? stageEligibleRecords.filter(({ customer, stage }) => {
        const { idempotencyKey } = getOverdueLogIdentity(customer, stage);
        return !isTerminalReminderLogStatus(existingLogsByKey.get(idempotencyKey)?.status);
      })
    : stageEligibleRecords;

  logger.log("Overdue payment reminder selection summary", {
    source: payloadCustomers ? "payload" : "database",
    dryRun,
    respectIdempotency,
    fetchedCount: fetchedRecords.length,
    activeCount: fetchedRecords.length,
    stageEligibleCount: stageEligibleRecords.length,
    selectedCount: selectedRecords.length,
    existingReminderLogCount: existingLogs.length,
    referenceDate: todayIso,
  });

  const client = new HttpClient(getConfig().servopa);
  const results: OverduePaymentReminderResult[] = [];
  const pending: PendingPaymentReminder<{
    customer: OverduePaymentRecord;
    stage: OverdueReminderStage;
    selectedTarget: OverdueSelectionTarget;
    paymentInfo: CustomerPaymentInfoResult;
  }>[] = [];
  let sentMessageCount = 0;
  let plannedMessageCount = 0;
  let logErrorCount = 0;

  try {
    if (selectedRecords.length > 0) {
      await client.login();
    }

    for (const [index, entry] of selectedRecords.entries()) {
      const { idempotencyKey, referenceDate } = getOverdueLogIdentity(entry.customer, entry.stage);
      let reminderMessage: string | null = null;

      try {
        const customerRef = parseCustomerRef(entry.customer);
        const paymentInfo = await getCustomerPaymentInfo(client, customerRef);

        if (paymentInfo.paymentStatus !== "eligible" || paymentInfo.boletos.length === 0) {
          results.push({
            customer: entry.customer,
            status: "skipped",
            stage: entry.stage,
            reason:
              paymentInfo.message ?? "Payment information is not available right now",
            paymentInfo,
          });

          if (shouldPersistReminderLogs) {
            await upsertReminderLog({
              idempotency_key: idempotencyKey,
              nr_contrato: String(entry.customer.nr_contrato || "").trim(),
              nm_consorciado: entry.customer.nm_consorciado,
              cd_whatsapp: entry.customer.cd_whatsapp,
              reminder_type: entry.stage.reminderType,
              reference_date: referenceDate,
              status: "skipped",
              message_body: null,
              last_error: null,
              sent_at: null,
            });
          }
        } else {
          const phone = normalizePhone(entry.customer.cd_whatsapp);
          reminderMessage = buildOverdueReminderMessage(
            entry.stage,
            entry.customer,
            paymentInfo.boletos.length > 1,
          );

          if (!phone) {
            results.push({
              customer: entry.customer,
              status: "skipped",
              stage: entry.stage,
              reason: "Customer does not have a valid WhatsApp number",
              paymentInfo,
            });

            if (shouldPersistReminderLogs) {
              await upsertReminderLog({
                idempotency_key: idempotencyKey,
                nr_contrato: String(entry.customer.nr_contrato || "").trim(),
                nm_consorciado: entry.customer.nm_consorciado,
                cd_whatsapp: entry.customer.cd_whatsapp,
                reminder_type: entry.stage.reminderType,
                reference_date: referenceDate,
                status: "skipped",
                message_body: reminderMessage,
                last_error: null,
                sent_at: null,
              });
            }
          } else {
            const selectedTarget = selectOverduePaymentTarget(paymentInfo.boletos);
            reminderMessage = buildOverdueReminderMessage(
              entry.stage,
              entry.customer,
              selectedTarget.hasMultiplePendencies,
            );
            pending.push({
              context: { customer: entry.customer, stage: entry.stage, selectedTarget, paymentInfo },
              phone,
              quota: `${customerRef.grupo}.${customerRef.plano}-${customerRef.digito}`,
              message: reminderMessage,
              boleto: selectedTarget.selectedBoleto,
              refreshLinks: () => refreshCustomerPaymentLinks(client, customerRef, selectedTarget.selectedBoleto),
              log: {
                idempotency_key: idempotencyKey,
                nr_contrato: customerRef.nr_contrato,
                nm_consorciado: entry.customer.nm_consorciado,
                cd_whatsapp: entry.customer.cd_whatsapp,
                reminder_type: entry.stage.reminderType,
                reference_date: referenceDate,
              },
            });
          }
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        results.push({
          customer: entry.customer,
          status: "failed",
          stage: entry.stage,
          error: errorMessage,
        });

        if (shouldPersistReminderLogs) {
          await upsertReminderLog({
            idempotency_key: idempotencyKey,
            nr_contrato: String(entry.customer.nr_contrato || "").trim(),
            nm_consorciado: entry.customer.nm_consorciado,
            cd_whatsapp: entry.customer.cd_whatsapp,
            reminder_type: entry.stage.reminderType,
            reference_date: referenceDate,
            status: "failed",
            message_body: reminderMessage,
            external_message_id: null,
            last_error: errorMessage,
            sent_at: null,
          });
        }
      }

      const processedCount = index + 1;
      const skippedCount = results.filter((result) => result.status === "skipped").length;
      const errorCount = results.filter((result) => result.status === "failed").length;

      logReminderProgress(logger, {
        label: "Overdue payment reminder preparation",
        processed: processedCount,
        total: selectedRecords.length,
        sentCount: 0,
        skippedCount,
        errorCount,
        lastContract: entry.customer.nr_contrato,
      });

      if (processedCount < selectedRecords.length) {
        await sleep(500);
      }
    }
    const dispatched = await dispatchPaymentReminders(zapiConfig, pending, dryRun, logger);
    ({ sentMessageCount, plannedMessageCount, logErrorCount } = dispatched);
    for (const { context, ...outcome } of dispatched.results) {
      results.push({ ...context, ...outcome });
    }
  } finally {
    await client.logout().catch(() => undefined);
    await client.close();
  }

  const sentResults = results.filter(
    isOverdueSentResult,
  );
  const dryRunResults = results.filter(
    isOverdueDryRunResult,
  );
  const skippedResults = results.filter(
    (result): result is Extract<(typeof results)[number], { status: "skipped" }> =>
      result.status === "skipped",
  );
  const failedResults = results.filter(
    (result): result is Extract<(typeof results)[number], { status: "failed" }> =>
      result.status === "failed",
  );

  if (sendSummary && !dryRun && !payloadCustomers) {
    await sendExecutionSummary(
      [
        `Lembrete de inadimplência concluído em ${todayIso}.`,
        `${sentMessageCount} mensagens enviadas, ${skippedResults.length} cotas ignoradas e ${failedResults.length} falhas.`,
        ...(logErrorCount > 0 ? [`${logErrorCount} registros de envio com erro ao salvar.`] : []),
        `Elegíveis por régua hoje: ${stageEligibleRecords.length}.`,
      ].join("\n"),
    );
  }

  return {
    workflow: "overdue-payment-reminder",
    source: payloadCustomers ? "payload" : "database",
    dryRun,
    respectIdempotency,
    fetchedCount: fetchedRecords.length,
    activeCount: fetchedRecords.length,
    stageEligibleCount: stageEligibleRecords.length,
    selectedCount: selectedRecords.length,
    sentCount: sentResults.length,
    sentMessageCount,
    plannedMessageCount,
    logErrorCount,
    dryRunCount: dryRunResults.length,
    skippedCount: skippedResults.length,
    errorCount: failedResults.length,
    customersToSend: sentResults.map((result) => ({
      customer: result.customer,
      stage: result.stage,
      overdueDay: result.stage.overdueDay,
      selectedStrategy: result.selectedTarget.selectedStrategy,
      boletoCount: result.paymentInfo.boletos.length,
      selectedBoleto: {
        nr_parcela: result.selectedTarget.selectedBoleto.nr_parcela,
        ds_tipo: result.selectedTarget.selectedBoleto.ds_tipo,
        boleto_url: result.selectedTarget.selectedBoleto.boleto_url,
        pix_url: result.selectedTarget.selectedBoleto.pix_url,
      },
    })),
    results: results.map(summarizeResult),
  };
}
