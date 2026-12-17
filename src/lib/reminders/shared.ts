import { buildDateScopedReminderIdempotencyKey } from "../idempotency.js";
import { normalizePhone } from "../parsers.js";
import { reserveTextReminder } from "../supabase/text-operations.js";
import { requestWithRetries } from "../servopa/http-client.js";
import {
  fetchReminderLogs,
  isTerminalReminderLogStatus,
  upsertReminderLog,
} from "../supabase/reminder-logs.js";
import {
  getSendResponseExternalId,
  sendButtonActionsMessage,
  sendTextMessage,
  type ZApiButtonAction,
  type ZApiConfig,
  type ZApiSendTextResponse,
} from "../whatsapp/zapi.js";

export const PROGRESS_LOG_INTERVAL = 15;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ReminderPayload<TCustomer> {
  customer?: TCustomer;
  customers?: TCustomer[];
  dryRun?: boolean;
  respectIdempotency?: boolean;
  asOfDate?: string;
  sendSummary?: boolean;
}

export type ReminderTaskInput<TCustomer> =
  | TCustomer
  | TCustomer[]
  | ReminderPayload<TCustomer>
  | undefined;

export interface ParsedReminderPayload<TCustomer> {
  customers: TCustomer[] | null;
  dryRun: boolean;
  respectIdempotency: boolean;
  asOfDate: string | null;
  sendSummary: boolean;
}

export function parseAsOfDate(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error("asOfDate must use YYYY-MM-DD format");
  }

  const date = new Date(`${value}T12:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`asOfDate is not a valid calendar date: ${value}`);
  }

  return value;
}

export function isCustomerWithKeys(value: unknown, keys: string[]): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return keys.every((key) => key in record);
}

export function readDryRun(payload: unknown, fallback = false): boolean {
  if (payload === undefined) return fallback;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Expected a task payload object");
  }
  const { dryRun } = payload as { dryRun?: unknown };
  if (dryRun === undefined) return fallback;
  if (typeof dryRun !== "boolean") throw new Error("dryRun must be a boolean");
  return dryRun;
}

export function parseReminderPayload<TCustomer>(
  payload: ReminderTaskInput<TCustomer>,
  requiredCustomerKeys: string[],
): ParsedReminderPayload<TCustomer> {
  if (payload !== undefined && (!payload || typeof payload !== "object")) {
    throw new Error("Invalid reminder payload");
  }
  const wrapper = (Array.isArray(payload) ? {} : payload ?? {}) as ReminderPayload<TCustomer>;
  const direct = requiredCustomerKeys.some(key => Object.hasOwn(wrapper, key));
  const single = Object.hasOwn(wrapper, "customer");
  const batch = Object.hasOwn(wrapper, "customers");
  if (Number(single) + Number(batch) + Number(direct) > 1) {
    throw new Error("Ambiguous customer selection");
  }

  const customers = Array.isArray(payload) ? payload
    : direct ? [payload as TCustomer]
    : single ? [wrapper.customer as TCustomer]
    : batch ? wrapper.customers
    : null;
  if (batch && !Array.isArray(customers)) throw new Error("Invalid customer selection");
  if (customers?.some(row => !isCustomerWithKeys(row, requiredCustomerKeys))) {
    throw new Error("Invalid or incomplete customer selection");
  }

  const dryRun = readDryRun(wrapper, customers !== null);
  for (const row of customers ?? []) {
    if (row !== wrapper && readDryRun(row) && !dryRun) {
      throw new Error("Customer dryRun conflicts with live batch");
    }
  }
  return {
    customers: customers ?? null,
    dryRun,
    respectIdempotency: (!dryRun && customers !== null) || wrapper.respectIdempotency === true,
    asOfDate: parseAsOfDate(wrapper.asOfDate),
    sendSummary: wrapper.sendSummary !== false,
  };
}

export type ReminderSendMode = "button-actions" | "text" | "dry-run";

export async function sendReminderMessage(
  zapiConfig: ZApiConfig,
  input: {
    phone: string;
    message: string;
    buttonActions: ZApiButtonAction[];
    refreshButtonActions?: () => Promise<ZApiButtonAction[]>;
    fallbackButtonActions?: ZApiButtonAction[];
    dryRun: boolean;
  },
): Promise<{ sendMode: ReminderSendMode; sendResponse: ZApiSendTextResponse | null }> {
  if (input.dryRun) {
    return { sendMode: "dry-run", sendResponse: null };
  }

  let buttonActions = input.buttonActions;
  for (let attempt = 0; ; attempt++) {
    try {
      for (const button of buttonActions) {
        if (button.type !== "URL" || button.label !== "Boleto") continue;
        const document = await requestWithRetries(async () => {
          // Check public access without the authenticated portal session.
          const response = await fetch(button.url, { signal: AbortSignal.timeout(15_000) });
          return { status: response.status, ok: response.ok, bytes: Buffer.from(await response.arrayBuffer()) };
        });
        if (!document.ok) throw new Error(`Boleto link validation failed - HTTP ${document.status}`);
        if (document.bytes.subarray(0, 5).toString() !== "%PDF-") {
          throw new Error("Boleto link validation failed - response is not a PDF");
        }
      }
      break;
    } catch (error) {
      if (attempt === 0 && input.refreshButtonActions) {
        console.warn("Boleto link validation failed; extracting links again (1/1)");
        try {
          buttonActions = await input.refreshButtonActions();
          if (!buttonActions.some((button) => button.type === "URL" && button.label === "Boleto")) {
            throw new Error("Boleto link refresh failed - boleto URL is missing");
          }
          continue;
        } catch (refreshError) {
          if (!input.fallbackButtonActions) throw refreshError;
        }
      }
      if (!input.fallbackButtonActions) throw error;
      buttonActions = input.fallbackButtonActions;
      break;
    }
  }

  if (buttonActions.length > 0) {
    const sendResponse = await sendButtonActionsMessage(zapiConfig, {
      phone: input.phone,
      message: input.message,
      buttonActions,
    });
    return { sendMode: "button-actions", sendResponse };
  }

  const sendResponse = await sendTextMessage(zapiConfig, {
    phone: input.phone,
    message: input.message,
  });
  return { sendMode: "text", sendResponse };
}

export function logReminderProgress(
  logger: { log: (message: string, data?: Record<string, unknown>) => void },
  options: {
    label: string;
    processed: number;
    total: number;
    sentCount: number;
    skippedCount: number;
    errorCount: number;
    lastContract?: string | null;
  },
): void {
  const shouldLog =
    options.processed === 1 ||
    options.processed === options.total ||
    options.processed % PROGRESS_LOG_INTERVAL === 0;

  if (!shouldLog) return;

  logger.log(`${options.label} progress`, {
    processed: options.processed,
    total: options.total,
    percentComplete:
      options.total === 0
        ? 100
        : Math.round((options.processed / options.total) * 100),
    sentCount: options.sentCount,
    skippedCount: options.skippedCount,
    errorCount: options.errorCount,
    lastProcessedContract: options.lastContract,
  });
}

export type ReminderExecutionStatus = "sent" | "skipped" | "failed" | "dry-run";

export interface TextReminderResult<TCustomer> {
  customer: TCustomer;
  status: ReminderExecutionStatus;
  message: string | null;
  error?: string;
  reason?: string;
  sendResponse?: ZApiSendTextResponse | null;
}

export async function runTextReminderWorkflow<TCustomer>(
  options: {
    payload: ReminderTaskInput<TCustomer>;
    requiredCustomerKeys: string[];
    reminderType: string;
    referenceDate: string | ((asOfDate: string | null, customer: TCustomer) => string);
    logger: { log: (message: string, data?: Record<string, unknown>) => void };
    label: string;
    fetchCustomers: (asOfDate?: string) => Promise<TCustomer[]>;
    buildMessage: (customer: TCustomer) => string;
    getContract: (customer: TCustomer) => string | null | undefined;
    getIdempotencyKeyValue?: (customer: TCustomer) => string | null | undefined;
    getName: (customer: TCustomer) => string | null | undefined;
    getPhoneValue: (customer: TCustomer) => string | null | undefined;
    getWhatsappForLog?: (customer: TCustomer) => string | null | undefined;
    zapiConfig: ZApiConfig;
  },
): Promise<{
  source: "database" | "payload";
  dryRun: boolean;
  respectIdempotency: boolean;
  fetchedCount: number;
  alreadyProcessedCount: number;
  selectedCount: number;
  sentCount: number;
  dryRunCount: number;
  skippedCount: number;
  errorCount: number;
  results: TextReminderResult<TCustomer>[];
}> {
  const { customers: payloadCustomers, dryRun, respectIdempotency, asOfDate } = parseReminderPayload(
    options.payload,
    options.requiredCustomerKeys,
  );
  const getReferenceDate = (customer: TCustomer) =>
    typeof options.referenceDate === "function"
      ? options.referenceDate(asOfDate, customer)
      : options.referenceDate;
  const initialCustomers = payloadCustomers ?? (await options.fetchCustomers(asOfDate ?? undefined));
  const shouldApplyReminderLogFilter = !payloadCustomers || respectIdempotency;
  const shouldPersistLogs = !dryRun;
  const protectedSend = !dryRun && process.env.SERVOPA_TEXT_OPERATIONS === "true";
  const getIdempotencyKeyValue =
    options.getIdempotencyKeyValue ?? options.getContract;
  const dedupedCustomers: TCustomer[] = [];
  const seenDedupKeys = new Set<string>();

  for (const customer of initialCustomers) {
    const dedupKey = buildDateScopedReminderIdempotencyKey(
      options.reminderType,
      getIdempotencyKeyValue(customer) ?? null,
      getReferenceDate(customer),
    );

    if (seenDedupKeys.has(dedupKey)) {
      continue;
    }

    seenDedupKeys.add(dedupKey);
    dedupedCustomers.push(customer);
  }

  const idempotencyKeys = dedupedCustomers.map((customer) =>
    buildDateScopedReminderIdempotencyKey(
      options.reminderType,
      getIdempotencyKeyValue(customer) ?? null,
      getReferenceDate(customer),
    ),
  );
  const existingLogs =
    shouldApplyReminderLogFilter || shouldPersistLogs
      ? await fetchReminderLogs({
          reminderType: options.reminderType,
          idempotencyKeys,
        })
      : [];
  const existingByKey = new Map(existingLogs.map((log) => [log.idempotency_key, log]));
  const customers = shouldApplyReminderLogFilter
      ? dedupedCustomers.filter((customer) => {
        const idempotencyKey = buildDateScopedReminderIdempotencyKey(
          options.reminderType,
          getIdempotencyKeyValue(customer) ?? null,
          getReferenceDate(customer),
        );
        return !isTerminalReminderLogStatus(existingByKey.get(idempotencyKey)?.status);
      })
    : dedupedCustomers;
  const results: TextReminderResult<TCustomer>[] = [];
  const source = payloadCustomers ? "payload" : "database";
  const alreadyProcessedCount = dedupedCustomers.length - customers.length;

  options.logger.log(`${options.label} started`, {
    source,
    dryRun,
    respectIdempotency,
    fetchedCount: initialCustomers.length,
    dedupedCount: dedupedCustomers.length,
    selectedCount: customers.length,
    alreadyProcessedCount,
    existingReminderLogCount: existingLogs.length,
  });

  for (const customer of customers) {
    const referenceDate = getReferenceDate(customer);
    const idempotencyKey = buildDateScopedReminderIdempotencyKey(
      options.reminderType,
      getIdempotencyKeyValue(customer) ?? null,
      referenceDate,
    );
    let reminderMessage: string | null = null;
    let accepted = false;

    try {
      reminderMessage = options.buildMessage(customer);
      const phone = normalizePhone(options.getPhoneValue(customer) ?? null);

      if (!phone) {
        const skippedResult: TextReminderResult<TCustomer> = {
          customer,
          status: "skipped",
          message: reminderMessage,
          reason: "Customer does not have a valid WhatsApp number",
        };
        if (shouldPersistLogs) {
          await upsertReminderLog({
            idempotency_key: idempotencyKey,
            nr_contrato: String(options.getContract(customer) || "").trim(),
            nm_consorciado: options.getName(customer) ?? null,
            cd_whatsapp:
              options.getWhatsappForLog?.(customer) ?? options.getPhoneValue(customer) ?? null,
            reminder_type: options.reminderType,
            reference_date: referenceDate,
            status: "skipped",
            message_body: reminderMessage,
            last_error: null,
            sent_at: null,
          });
        }

        results.push(skippedResult);
        continue;
      }

      let sendResponse: ZApiSendTextResponse | null = null;
      let status: ReminderExecutionStatus = "dry-run";

      if (!dryRun) {
        const finish = protectedSend ? await reserveTextReminder(idempotencyKey) : undefined;
        if (finish === null) {
          results.push({ customer, status: "skipped", message: reminderMessage, reason: "Operation already completed" });
          continue;
        }
        try {
          sendResponse = await sendTextMessage(options.zapiConfig, { phone, message: reminderMessage });
        } catch (error) {
          if (finish) {
            await finish(null);
            throw new Error("Uncertain text reminder; reconcile before retry");
          }
          throw error;
        }
        const externalId = getSendResponseExternalId(sendResponse)?.trim() || null;
        if (finish && !externalId) {
          await finish(null);
          throw new Error("Missing provider ID; reconcile before retry");
        }
        accepted = true;
        if (finish) await finish(externalId);
        status = "sent";
      }

      const successResult: TextReminderResult<TCustomer> = {
        customer,
        status,
        message: reminderMessage,
        sendResponse,
      };
      if (shouldPersistLogs) {
        await upsertReminderLog({
          idempotency_key: idempotencyKey,
          nr_contrato: String(options.getContract(customer) || "").trim(),
          nm_consorciado: options.getName(customer) ?? null,
          cd_whatsapp:
            options.getWhatsappForLog?.(customer) ?? options.getPhoneValue(customer) ?? null,
          reminder_type: options.reminderType,
          reference_date: referenceDate,
          status: "sent",
          message_body: reminderMessage,
          external_message_id: getSendResponseExternalId(sendResponse),
          last_error: null,
          sent_at: new Date().toISOString(),
        });
      }
      results.push(successResult);
    } catch (error) {
      const errorMessage = accepted
        ? "Provider accepted message; reconcile operation and reminder log"
        : error instanceof Error ? error.message : String(error);
      results.push({
        customer,
        status: "failed",
        message: reminderMessage,
        error: errorMessage,
      });

      // Never replace a concurrent success or an accepted send with a retryable failure.
      if (shouldPersistLogs && !protectedSend && !accepted) {
        await upsertReminderLog({
          idempotency_key: idempotencyKey,
          nr_contrato: String(options.getContract(customer) || "").trim(),
          nm_consorciado: options.getName(customer) ?? null,
          cd_whatsapp:
            options.getWhatsappForLog?.(customer) ?? options.getPhoneValue(customer) ?? null,
          reminder_type: options.reminderType,
          reference_date: referenceDate,
          status: "failed",
          message_body: reminderMessage,
          external_message_id: null,
          last_error: errorMessage,
          sent_at: null,
        });
      }
    }
  }

  const sentCount = results.filter((result) => result.status === "sent").length;
  const dryRunCount = results.filter((result) => result.status === "dry-run").length;
  const skippedCount = results.filter((result) => result.status === "skipped").length;
  const errorCount = results.filter((result) => result.status === "failed").length;

  options.logger.log(`${options.label} completed`, {
    source,
    dryRun,
    respectIdempotency,
    selectedCount: customers.length,
    sentCount,
    dryRunCount,
    skippedCount,
    errorCount,
  });

  return {
    source,
    dryRun,
    respectIdempotency,
    fetchedCount: initialCustomers.length,
    alreadyProcessedCount,
    selectedCount: customers.length,
    sentCount,
    dryRunCount,
    skippedCount,
    errorCount,
    results,
  };
}
