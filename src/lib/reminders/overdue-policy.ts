import { buildDateScopedReminderIdempotencyKey } from "../idempotency.js";
import type { OverduePaymentRecord } from "../supabase/customers.js";
import {
  OVERDUE_PAYMENT_D1_REMINDER_TYPE,
  OVERDUE_PAYMENT_D7_REMINDER_TYPE,
  OVERDUE_PAYMENT_D14_REMINDER_TYPE,
} from "../supabase/reminder-logs.js";

export interface OverdueReminderStage {
  reminderType: string;
  label: "day_1" | "day_7" | "day_14" | "day_14_repeat";
  overdueDay: number;
}

export function parseIsoDateOnly(value: string | null): Date | null {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;

  return new Date(
    Date.UTC(
      Number.parseInt(match[1], 10),
      Number.parseInt(match[2], 10) - 1,
      Number.parseInt(match[3], 10),
    ),
  );
}

function diffDays(startIsoDate: string | null, endIsoDate: string): number | null {
  const startDate = parseIsoDateOnly(startIsoDate);
  const endDate = parseIsoDateOnly(endIsoDate);
  if (!startDate || !endDate) return null;
  if (startDate.toISOString().slice(0, 10) !== startIsoDate) return null;

  const diffMs = endDate.getTime() - startDate.getTime();
  const diffDays = Math.floor(diffMs / 86400000);
  return diffDays;
}

export function resolveReminderStage(
  record: OverduePaymentRecord,
  todayIso: string,
): OverdueReminderStage | null {
  const overdueDay = diffDays(record.dt_primeira_ocorrencia, todayIso);
  if (overdueDay === null || overdueDay <= 0) {
    return null;
  }

  if (overdueDay === 1) {
    return {
      reminderType: OVERDUE_PAYMENT_D1_REMINDER_TYPE,
      label: "day_1",
      overdueDay,
    };
  }

  if (overdueDay === 7) {
    return {
      reminderType: OVERDUE_PAYMENT_D7_REMINDER_TYPE,
      label: "day_7",
      overdueDay,
    };
  }

  if (overdueDay === 14) {
    return {
      reminderType: OVERDUE_PAYMENT_D14_REMINDER_TYPE,
      label: "day_14",
      overdueDay,
    };
  }

  if (overdueDay > 14 && (overdueDay - 14) % 14 === 0) {
    return {
      reminderType: OVERDUE_PAYMENT_D14_REMINDER_TYPE,
      label: "day_14_repeat",
      overdueDay,
    };
  }

  return null;
}

export function getOverdueLogIdentity(
  customer: OverduePaymentRecord,
  stage: OverdueReminderStage,
) {
  const firstOccurrence = String(customer.dt_primeira_ocorrencia || "").trim();
  const keyReference = stage.label === "day_14_repeat"
    ? `${firstOccurrence}:day-${stage.overdueDay}`
    : firstOccurrence;
  return {
    referenceDate: firstOccurrence,
    idempotencyKey: buildDateScopedReminderIdempotencyKey(
      stage.reminderType,
      customer.nr_contrato,
      keyReference,
    ),
  };
}
