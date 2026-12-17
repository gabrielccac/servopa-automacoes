import type { CustomerPaymentInstallment } from "../servopa/customer-payment-info.js";

export interface PaymentHistoryRow {
  nr_contrato: string;
  nr_parcela: number;
  ds_tipo: string;
  nr_assembleia: number | null;
  dt_pagamento: string | null;
  vl_seguro: number | null;
  vl_multa: number | null;
  vl_prestacao: number | null;
  pc_pago: number | null;
  origem: string;
  fetched_at: string;
  updated_at: string;
}

export function toPaymentHistoryRows(
  nrContrato: string,
  parcelas: CustomerPaymentInstallment[],
  fetchedAt = new Date().toISOString(),
): Omit<PaymentHistoryRow, "updated_at">[] {
  return parcelas
    .filter((parcela) => parcela.nr_parcela !== null && parcela.ds_tipo)
    .map((parcela) => ({
      nr_contrato: nrContrato.trim(),
      nr_parcela: parcela.nr_parcela!,
      ds_tipo: parcela.ds_tipo!.trim().toUpperCase(),
      nr_assembleia: parcela.nr_assembleia,
      dt_pagamento: parcela.dt_pagamento,
      vl_seguro: parcela.vl_seguro,
      vl_multa: parcela.vl_multa,
      vl_prestacao: parcela.vl_prestacao,
      pc_pago: parcela.pc_pago,
      origem: "servopa_extrato",
      fetched_at: fetchedAt,
    }));
}

export async function upsertPaymentHistoryRows(
  rows: Array<Omit<PaymentHistoryRow, "updated_at">>,
): Promise<void> {
  if (rows.length === 0) return;

  const { supabaseRestPost } = await import("./client.js");
  const response = await supabaseRestPost(
    "/rest/v1/historico_parcelas_pagas?on_conflict=nr_contrato,nr_parcela,ds_tipo,dt_pagamento",
    rows.map((row) => ({ ...row, updated_at: new Date().toISOString() })),
    {
      headers: {
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
    },
  );

  if (!response.ok) {
    throw new Error(`Falha ao gravar histórico: HTTP ${response.status}`);
  }
}

type LocalRow = Omit<PaymentHistoryRow, "updated_at">;

// Apenas mensagens controladas, sem valores do arquivo ou respostas do banco.
export class PaymentHistoryError extends Error {}

function valid(condition: unknown, field: string): asserts condition {
  if (!condition) throw new PaymentHistoryError(`Histórico de pagamentos inválido: ${field}`);
}

export function paymentSnapshotName(month: string) {
  valid(typeof month === "string" && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month), "mês");
  return `historico-parcelas-pagas-${month}.json`;
}

export function paymentHistoryOptions(args: string[], defaultMonth?: string) {
  let month = defaultMonth?.trim();
  let apply = false;
  let explicitMonth = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--apply" && !apply) apply = true;
    else if (args[i] === "--month" && !explicitMonth) {
      month = args[++i];
      explicitMonth = true;
    } else throw new PaymentHistoryError("Use --month YYYY-MM [--apply]");
  }
  valid(month, "mês obrigatório");
  paymentSnapshotName(month);
  return { month, apply };
}

function object(value: unknown): Record<string, unknown> {
  valid(value && typeof value === "object" && !Array.isArray(value), "objeto");
  return value as Record<string, unknown>;
}

function timestamp(value: unknown) {
  valid(typeof value === "string" && /^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value, "timestamp");
  return value;
}

function integer(value: unknown) {
  valid(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647, "inteiro");
  return value;
}

function numeric(value: unknown) {
  valid(value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0), "valor numérico");
  return value;
}

function installment(value: unknown, contract: string, fetchedAt: string): LocalRow {
  const row = object(value);
  valid(row.nr_contrato === contract && row.fetched_at === fetchedAt && row.origem === "servopa_extrato", "origem da parcela");
  const type = row.ds_tipo;
  valid(typeof type === "string" && type.length > 0 && type.length <= 100
    && type === type.trim().toUpperCase() && !/[\x00-\x1f]/.test(type), "tipo");
  const date = row.dt_pagamento;
  if (date !== null) {
    valid(typeof date === "string" && date.length === 10, "data de pagamento");
    timestamp(date + "T00:00:00.000Z");
  }
  const paid = numeric(row.pc_pago);
  valid(paid === null || paid <= 100, "percentual");
  const result = {
    nr_contrato: contract, nr_parcela: integer(row.nr_parcela), ds_tipo: type,
    nr_assembleia: row.nr_assembleia === null ? null : integer(row.nr_assembleia),
    dt_pagamento: date, vl_seguro: numeric(row.vl_seguro), vl_multa: numeric(row.vl_multa),
    vl_prestacao: numeric(row.vl_prestacao), pc_pago: paid, origem: "servopa_extrato", fetched_at: fetchedAt,
  };
  valid(Object.keys(row).length === Object.keys(result).length, "campos da parcela");
  return result;
}

export function validatePaymentSnapshot(input: unknown, month: string) {
  paymentSnapshotName(month);
  const data = object(input);
  valid(data.target_month === month && data.source === "Servopa / Parcelas Pagas", "fonte ou mês");
  valid(typeof data.generated_at === "string", "generated_at");
  // O exportador original substituía ':' e '.' por '-' no carimbo UTC.
  timestamp(data.generated_at.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, "T$1:$2:$3.$4Z"));
  valid(Array.isArray(data.errors) && !data.errors.length && data.error_count === 0, "coleta parcial");
  valid(Array.isArray(data.overdue_snapshot), "overdue_snapshot");
  valid(Array.isArray(data.records) && data.records.length > 0
    && data.active_contract_count === data.records.length
    && data.successful_contract_count === data.records.length, "contagem");
  const contracts = new Set<string>();
  const rows: LocalRow[] = [];
  for (const entry of data.records) {
    const record = object(entry);
    const id = object(record.customer).nr_contrato;
    valid(typeof id === "string" && /^[\w.-]{1,64}$/.test(id.trim()), "contrato");
    const contract = id.trim();
    valid(!contracts.has(contract), "contrato duplicado");
    contracts.add(contract);
    const fetchedAt = timestamp(record.fetched_at);
    valid(Array.isArray(record.parcelas_pagas), "parcelas");
    const keys = new Set<string>();
    for (const item of record.parcelas_pagas) {
      const row = installment(item, contract, fetchedAt);
      // Uma mesma parcela pode ter pagamentos em dias diferentes (SQL 005).
      const key = JSON.stringify([row.nr_parcela, row.ds_tipo, row.dt_pagamento]);
      valid(!keys.has(key), "pagamento duplicado ou ambíguo na mesma data");
      keys.add(key);
      rows.push(row);
    }
  }
  return { contracts: contracts.size, rows };
}

export async function importPaymentSnapshot(
  input: unknown,
  { month, apply = false }: { month: string; apply?: boolean },
  write = upsertPaymentHistoryRows,
) {
  const { contracts, rows } = validatePaymentSnapshot(input, month);
  valid(typeof apply === "boolean", "apply");
  let processed = 0;
  if (apply) {
    for (let offset = 0; offset < rows.length; offset += 100) {
      const batch = rows.slice(offset, offset + 100);
      try {
        await write(batch);
      } catch {
        throw new PaymentHistoryError(`Falha de importação após ${processed} parcelas confirmadas`);
      }
      processed += batch.length;
    }
  }
  return { month, dryRun: !apply, contracts, installments: rows.length, processed };
}
