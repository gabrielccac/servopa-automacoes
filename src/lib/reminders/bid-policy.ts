export function normalizeRequestedDtVenc(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 31) {
    return value;
  }

  if (typeof value === "string" && /^\d{1,2}$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return parsed >= 1 && parsed <= 31 ? parsed : null;
  }

  return null;
}

export function normalizeBidType(value: string | null | undefined): "FIXO" | "FIDELIDADE" | null {
  const normalized = String(value || "").trim().toUpperCase();
  if (normalized === "FIXO" || normalized === "FIDELIDADE") {
    return normalized;
  }

  return null;
}

export function findMatchingOption<T extends { lance_type: string; pct_lance: number | null }>(
  options: readonly T[],
  type: "FIXO" | "FIDELIDADE",
  percent: number,
) {
  return options.find(option => option.lance_type === type && option.pct_lance === percent) ?? null;
}
