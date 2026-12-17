import { lstat, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { getConfig } from "../src/lib/config.js";
import { getCustomerPaymentInfo } from "../src/lib/servopa/customer-payment-info.js";
import type { ServopaCustomerRef } from "../src/lib/servopa/customer-context.js";
import { HttpClient } from "../src/lib/servopa/http-client.js";
import { supabaseRestGetAll } from "../src/lib/supabase/client.js";
import { paymentHistoryOptions, paymentSnapshotName, toPaymentHistoryRows } from "../src/lib/supabase/payment-history.js";

type Customer = {
  nr_contrato: string | null;
  nm_consorciado: string | null;
  nr_cota: string | null;
  nr_grupo: number | string | null;
  nr_diavenc: number | null;
};

type Overdue = {
  nr_contrato: string | null;
  st_ativo: boolean | null;
  dt_ultima_ocorrencia: string | null;
};

type LocalHistoryRow = ReturnType<typeof toPaymentHistoryRows>[number];

function ref(customer: Customer): ServopaCustomerRef {
  const [plano, digito] = String(customer.nr_cota ?? "").trim().split("-");
  return {
    grupo: String(customer.nr_grupo ?? "").trim(),
    plano: String(plano ?? "").trim(),
    digito: String(digito ?? "").trim(),
    nr_contrato: String(customer.nr_contrato ?? "").trim(),
  };
}

function isNormalPaid(row: LocalHistoryRow) {
  return row.ds_tipo === "NORMAL" && row.nr_parcela > 0 && Boolean(row.dt_pagamento);
}

function lastOverdue(rows: Overdue[]) {
  return rows
    .map((row) => row.dt_ultima_ocorrencia)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1) ?? null;
}

function longestStreak(rows: LocalHistoryRow[], overdueDate: string | null) {
  const paid = rows
    .filter(isNormalPaid)
    .filter((row) => !overdueDate || String(row.dt_pagamento) > overdueDate)
    .sort((left, right) => left.nr_parcela - right.nr_parcela);
  let longest: LocalHistoryRow[] = [];
  let current: LocalHistoryRow[] = [];
  for (const row of paid) {
    const previous = current.at(-1);
    current = previous && row.nr_parcela === previous.nr_parcela + 1
      ? [...current, row]
      : [row];
    if (current.length > longest.length) longest = current;
  }
  return longest;
}

function isTargetMonth(value: string | null, targetMonth: string) {
  return Boolean(value?.startsWith(`${targetMonth}-`));
}

async function ensureAbsent(file: URL) {
  try {
    await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error("Destino existente");
}

async function main() {
  const { month, apply } = paymentHistoryOptions(process.argv.slice(2), process.env.PAYMENT_HISTORY_TARGET_MONTH);
  if (apply) throw new Error("Opção inválida");
  const directory = new URL("../exports/", import.meta.url);
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory()) throw new Error("Diretório inválido");
  const history = new URL(paymentSnapshotName(month), directory);
  const completions = new URL(`conclusoes-6-12-${month}.json`, directory);
  const lock = new URL(`.payment-history-${month}.lock`, directory);
  const handle = await open(lock, "wx", 0o600);
  try {
    await ensureAbsent(history);
    await ensureAbsent(completions);
    await collect(month, history, completions);
  } finally {
    await handle.close();
    await unlink(lock);
  }
}

async function collect(targetMonth: string, historyPath: URL, completionsPath: URL) {
  const exportStamp = new Date().toISOString();
  const fetchedCustomers = await supabaseRestGetAll<Customer>(
    "/rest/v1/bd_producao?select=nr_contrato,nm_consorciado,nr_cota,nr_grupo,nr_diavenc&dt_cancelamento=is.null&order=nr_contrato",
  );
  const unique = new Map<string, Customer>();
  for (const customer of fetchedCustomers) {
    const key = ref(customer);
    if (!key.nr_contrato || !key.grupo || !key.plano || !key.digito) throw new Error("Cadastro incompleto");
    const previous = unique.get(key.nr_contrato);
    if (previous && JSON.stringify(ref(previous)) !== JSON.stringify(key)) throw new Error("Cadastro conflitante");
    unique.set(key.nr_contrato, customer);
  }
  const customers = [...unique.values()];
  if (!customers.length) throw new Error("Cadastro vazio");
  const overdueRows = await supabaseRestGetAll<Overdue>(
    "/rest/v1/inadimplentes?select=nr_contrato,st_ativo,dt_ultima_ocorrencia",
  );
  const overdueByContract = new Map<string, Overdue[]>();
  for (const row of overdueRows) {
    const contract = String(row.nr_contrato ?? "").trim();
    if (!contract) continue;
    overdueByContract.set(contract, [...(overdueByContract.get(contract) ?? []), row]);
  }

  const client = new HttpClient(getConfig().servopa);

  const records: Array<{
    customer: Customer;
    fetched_at: string;
    parcelas_pagas: LocalHistoryRow[];
  }> = [];
  const errors: Array<{ nr_contrato: string; error: string }> = [];

  try {
    await client.login();
    for (const [index, customer] of customers.entries()) {
      const contract = String(customer.nr_contrato ?? "").trim();
      try {
        const fetchedAt = new Date().toISOString();
        const info = await getCustomerPaymentInfo(client, ref(customer));
        records.push({
          customer,
          fetched_at: fetchedAt,
          parcelas_pagas: toPaymentHistoryRows(contract, info.parcelas, fetchedAt),
        });
      } catch {
        errors.push({
          nr_contrato: contract,
          error: "fetch_failed",
        });
      }
      if ((index + 1) % 20 === 0 || index === customers.length - 1) {
        console.error(`fetched ${index + 1}/${customers.length}`);
      }
    }
  } finally {
    await client.close();
  }

  const completions: Array<Record<string, unknown>> = [];
  for (const record of records) {
    const contract = String(record.customer.nr_contrato ?? "").trim();
    const overdue = overdueByContract.get(contract) ?? [];
    if (overdue.some((row) => row.st_ativo === true)) continue;
    const last = lastOverdue(overdue);
    const streak = longestStreak(record.parcelas_pagas, last);
    for (const threshold of [6, 12] as const) {
      const completion = streak[threshold - 1];
      if (!completion || !isTargetMonth(completion.dt_pagamento, targetMonth)) continue;
      completions.push({
        nr_contrato: contract,
        nm_consorciado: record.customer.nm_consorciado,
        nr_cota: record.customer.nr_cota,
        nr_grupo: record.customer.nr_grupo,
        nr_diavenc: record.customer.nr_diavenc,
        faixa: threshold,
        dt_conclusao: completion.dt_pagamento,
        dt_ultimo_atraso: last,
      });
    }
  }

  await writeFile(
    historyPath,
    JSON.stringify({
      generated_at: exportStamp,
      target_month: targetMonth,
      source: "Servopa / Parcelas Pagas",
      active_contract_count: customers.length,
      successful_contract_count: records.length,
      error_count: errors.length,
      overdue_snapshot: overdueRows,
      records,
      errors,
    }, null, 2),
    { flag: "wx", mode: 0o600 },
  );
  await writeFile(
    completionsPath,
    JSON.stringify({
      generated_at: exportStamp,
      target_month: targetMonth,
      rule: "6 ou 12 parcelas NORMAL consecutivas após o último atraso registrado; inadimplência ativa excluída",
      completions,
    }, null, 2),
    { flag: "wx", mode: 0o600 },
  );

  console.log(JSON.stringify({
    activeContracts: customers.length,
    exportedContracts: records.length,
    exportedInstallments: records.reduce((total, record) => total + record.parcelas_pagas.length, 0),
    fetchErrors: errors.length,
    monthlyCompletions: completions.length,
    six: completions.filter((row) => row.faixa === 6).length,
    twelve: completions.filter((row) => row.faixa === 12).length,
  }, null, 2));
}

main().catch(() => {
  console.error("Exportação interrompida. Confira o mês, os destinos, o bloqueio e a configuração.");
  process.exitCode = 1;
});
