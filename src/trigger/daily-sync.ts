import { logger, task } from "@trigger.dev/sdk";
import { getConfig } from "../lib/config.js";
import { fetchDailyReports, fetchOrGenerateDownload, getTodayBrtText, parseFileTable, type DiscoveredDownloadFile } from "../lib/servopa/downloads.js";
import { HttpClient } from "../lib/servopa/http-client.js";
import { parseAsOfDate, readDryRun } from "../lib/reminders/shared.js";
import {
  syncBdClientesCsv,
  syncBdProducaoCsv,
  syncDisponivelParaVenderCsv,
  syncInadimplentesPdf,
  syncResultadoUltimasAssembleiasCsv,
} from "../lib/supabase/daily-sync.js";
import { getTodayIsoDateInSaoPaulo } from "../lib/supabase/customers.js";
import { sendExecutionSummary } from "../lib/whatsapp/zapi.js";
import { fidelidadeSync } from "./fidelidade-sync.js";

async function fetchProductionDownload(client: HttpClient, forceFresh = false) {
  logger.log("Fetching or generating BD_PRODUCAO", { forceFresh });
  const file = await fetchOrGenerateDownload(client, {
    fileNameIncludes: "BD_PRODUCAO",
    forceFresh,
    triggerPayload: {
      dt_ini: "01/01/2025",
      dt_fin: getTodayBrtText(),
      grupo: "",
      ano: "",
      categoria: "PRO",
    },
  });
  logger.log("BD_PRODUCAO ready", { file: file.fileName, generatedAt: file.fileDate, source: file.source });
  return file;
}

async function syncProductionDownload(client: HttpClient, file: DiscoveredDownloadFile) {
  logger.log("Downloading BD_PRODUCAO CSV");
  const url = new URL(file.fileUrl);
  const buffer = await client.getBuffer(url.pathname + url.search);
  logger.log("Syncing bd_producao", { file: file.fileName, sizeKb: Math.round(buffer.length / 1024) });
  const result = await syncBdProducaoCsv(buffer.toString("utf-8"));
  logger.log("Synced bd_producao", { rowCount: result.rowCount });
  return result;
}

export const dailySync = task({
  id: "daily-sync",
  maxDuration: 900,
  queue: { concurrencyLimit: 1 },
  run: async (payload: unknown) => {
    const input =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as { dryRun?: boolean; asOfDate?: unknown; sendSummary?: boolean; refreshProductionOnly?: boolean })
        : null;
    const dryRun = readDryRun(payload);
    const refreshProductionOnly = input?.refreshProductionOnly === true;
    const sendSummary = input?.sendSummary !== false;
    const asOfDate = parseAsOfDate(input?.asOfDate);
    const syncDate = asOfDate ?? getTodayIsoDateInSaoPaulo();

    if (dryRun) {
      return {
        workflow: "daily-sync",
        mode: "dry-run",
        asOfDate,
        ...(refreshProductionOnly ? { refreshProductionOnly } : {}),
        sideEffects: {
          supabaseWrites: 0,
          reportGeneration: 0,
        },
      };
    }

    const client = new HttpClient(getConfig().servopa);

    try {
      logger.log("Logging in to Servopa for daily sync");
      await client.login();
      logger.log("Logged in to Servopa");

      if (refreshProductionOnly) {
        const file = await fetchProductionDownload(client, true);
        const sync = await syncProductionDownload(client, file);
        if (sync.rowCount === 0) throw new Error("Fresh BD_PRODUCAO report has no records");
        await client.logout();
        return {
          workflow: "daily-sync",
          mode: "production-refresh",
          sync: { bdProducao: { fileName: file.fileName, fileDate: file.fileDate, rowCount: sync.rowCount } },
        };
      }

      // Revenue and customer reports do not depend on the overdue PDF.
      let latestFile: ReturnType<typeof parseFileTable>[number] | undefined;
      try {
        const response = await client.get("/vendas/relatorios-inadimplentes");
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        latestFile = parseFileTable(await response.text())
          .filter(file => file.fileDate.startsWith(getTodayBrtText()))
          .sort((a, b) => b.fileDate.localeCompare(a.fileDate))[0];
      } catch {
        logger.error("Overdue report listing unavailable");
      }

      logger.log("Fetching diversos file list");
      const diversosResp = await client.get("/vendas/diversos");
      if (!diversosResp.ok) {
        throw new Error(`Failed to fetch diversos - HTTP ${diversosResp.status}`);
      }

      const diversosHtml = await diversosResp.text();
      const diversosFiles = parseFileTable(diversosHtml);
      logger.log("Found diversos files", { count: diversosFiles.length });

      const assembleiasFile = diversosFiles.find((file) =>
        file.fileName.toUpperCase().includes("RESULTADO_ULTIMAS_ASSEMBLEIAS"),
      );
      const disponivelParaVenderFile = diversosFiles.find((file) =>
        file.fileName.toUpperCase().includes("DISPONIVEL_PARA_VENDER"),
      );

      const [productionDownload, clientesDownload] = await fetchDailyReports(
        client, process.env.SERVOPA_GROUP_REPORTS === "true",
      );

      const files = [...(latestFile ? [latestFile] : []), ...diversosFiles, productionDownload, clientesDownload];

      logger.log("Starting file sync", {
        inadimplentes: latestFile?.fileName ?? "missing",
        bdProducao: productionDownload.fileName,
        bdClientes: clientesDownload.fileName,
        assembleias: assembleiasFile?.fileName ?? "not found",
        disponivelParaVender: disponivelParaVenderFile?.fileName ?? "not found",
      });

      const bdProducaoSync = await syncProductionDownload(client, productionDownload);

      logger.log("Downloading BD_CLIENTES CSV");
      const clientesUrl = new URL(clientesDownload.fileUrl);
      const clientesCsvBuffer = await client.getBuffer(
        clientesUrl.pathname + clientesUrl.search,
      );
      logger.log("Syncing bd_clientes", {
        file: clientesDownload.fileName,
        sizeKb: Math.round(clientesCsvBuffer.length / 1024),
      });
      const bdClientesSync = await syncBdClientesCsv(
        clientesCsvBuffer.toString("utf-8"),
        syncDate,
      );
      logger.log("Synced bd_clientes", { rowCount: bdClientesSync.rowCount });

      let assembleiasSync: { rowCount: number } | null = null;
      if (assembleiasFile) {
        logger.log("Downloading RESULTADO_ULTIMAS_ASSEMBLEIAS CSV");
        const assembleiasUrl = new URL(assembleiasFile.fileUrl);
        const assembleiasCsvBuffer = await client.getBuffer(
          assembleiasUrl.pathname + assembleiasUrl.search,
        );
        logger.log("Syncing resultado_ultimas_assembleias", {
          file: assembleiasFile.fileName,
          sizeKb: Math.round(assembleiasCsvBuffer.length / 1024),
        });
        assembleiasSync = await syncResultadoUltimasAssembleiasCsv(
          assembleiasCsvBuffer.toString("utf-8"),
        );
        logger.log("Synced resultado_ultimas_assembleias", {
          rowCount: assembleiasSync.rowCount,
        });
      } else {
        logger.log("Skipping resultado_ultimas_assembleias - file not found");
      }

      let disponivelParaVenderSync: { rowCount: number } | null = null;
      if (disponivelParaVenderFile) {
        logger.log("Downloading DISPONIVEL_PARA_VENDER CSV");
        const disponivelUrl = new URL(disponivelParaVenderFile.fileUrl);
        const disponivelCsvBuffer = await client.getBuffer(
          disponivelUrl.pathname + disponivelUrl.search,
        );
        logger.log("Syncing disponivel_para_vender", {
          file: disponivelParaVenderFile.fileName,
          sizeKb: Math.round(disponivelCsvBuffer.length / 1024),
        });
        disponivelParaVenderSync = await syncDisponivelParaVenderCsv(
          disponivelCsvBuffer.toString("utf-8"),
          syncDate,
        );
        logger.log("Synced disponivel_para_vender", {
          rowCount: disponivelParaVenderSync.rowCount,
        });
      } else {
        logger.log("Skipping disponivel_para_vender - file not found");
      }

      let inadimplentesSync: Awaited<ReturnType<typeof syncInadimplentesPdf>> | null = null;
      if (latestFile) {
        try {
          const url = new URL(latestFile.fileUrl);
          const pdf = await client.getBuffer(url.pathname + url.search);
          inadimplentesSync = await syncInadimplentesPdf(pdf, syncDate);
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          logger.error("Overdue sync blocked", {
            reason: /^(Review overdue report|No identifiable quotas|Incomplete or ambiguous overdue)/.test(message)
              ? message : "Download, extraction or persistence failed",
          });
        }
      } else {
        logger.error("No current overdue report");
      }

      await client.logout();
      logger.log("Logged out from Servopa");

      const fidelidadeSyncResult = assembleiasSync
        ? await fidelidadeSync
            .triggerAndWait({
              contracts: bdProducaoSync.contracts,
            })
            .unwrap()
        : null;

      if (assembleiasSync) {
        logger.log("Fidelidade sync completed", fidelidadeSyncResult ?? undefined);
      } else {
        logger.log("Skipping fidelidade-sync - assembleias file not found");
      }

      if (sendSummary) {
        await sendExecutionSummary(
        [
          "Extração diária concluída.",
          `bd_producao: ${bdProducaoSync.rowCount} linhas.`,
          `bd_clientes: ${bdClientesSync.rowCount} linhas.`,
          assembleiasSync
            ? `resultado_ultimas_assembleias: ${assembleiasSync.rowCount} linhas.`
            : "resultado_ultimas_assembleias: arquivo não encontrado.",
          disponivelParaVenderSync
            ? `disponivel_para_vender: ${disponivelParaVenderSync.rowCount} linhas.`
            : "disponivel_para_vender: arquivo não encontrado.",
          inadimplentesSync
            ? `inadimplentes: ${inadimplentesSync.rowCount} linhas (${inadimplentesSync.insertedCount} novas, ${inadimplentesSync.updatedCount} atualizadas, ${inadimplentesSync.closedCount} encerradas).`
            : "Inadimplência bloqueada: revisar relatório e sincronização.",
          fidelidadeSyncResult
            ? `fidelidade: ${fidelidadeSyncResult.fidelidadeSync.updatedTrueCount} true, ${fidelidadeSyncResult.fidelidadeSync.updatedFalseCount} false.`
            : "fidelidade: não executado.",
        ].join("\n"),
        );
      }

      return {
        files,
        outcome: inadimplentesSync ? "completed" : "partial",
        sync: {
          bdProducao: {
            fileName: productionDownload.fileName,
            rowCount: bdProducaoSync.rowCount,
          },
          bdClientes: {
            fileName: clientesDownload.fileName,
            rowCount: bdClientesSync.rowCount,
            welcomeQueued: bdClientesSync.welcomeQueued,
          },
          resultadoUltimasAssembleias: assembleiasSync
            ? {
                fileName: assembleiasFile?.fileName ?? null,
                rowCount: assembleiasSync.rowCount,
              }
            : null,
          disponivelParaVender: disponivelParaVenderSync
            ? {
                fileName: disponivelParaVenderFile?.fileName ?? null,
                rowCount: disponivelParaVenderSync.rowCount,
              }
            : null,
          inadimplentes: {
            fileName: latestFile?.fileName ?? null,
            synced: Boolean(inadimplentesSync),
            ...inadimplentesSync,
          },
          fidelidade: fidelidadeSyncResult,
        },
      };
    } finally {
      await client.close();
    }
  },
});
