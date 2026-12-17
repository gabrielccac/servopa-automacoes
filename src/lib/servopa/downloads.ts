import { HttpClient } from "./http-client.js";

const BASE_URL = "https://www.consorcioservopa.com.br";
const DOWNLOADS_AJAX_PATH = "/vendas/_app/downloads.ajax.php";
const DOWNLOADS_POLL_INTERVAL_MS = 5_000;
const DOWNLOADS_POLL_MAX_ATTEMPTS = 12;

export interface DiscoveredDownloadFile {
  fileName: string;
  fileDate: string;
  fileUrl: string;
  source?: "cached" | "generated";
}

export function parseFileTable(html: string): DiscoveredDownloadFile[] {
  const files: DiscoveredDownloadFile[] = [];
  const rows = html.match(/<tr>[\s\S]*?<\/tr>/gi) || [];

  for (const row of rows) {
    const tds = row.match(/<td>[\s\S]*?<\/td>/gi);
    if (!tds || tds.length < 3) continue;

    const fileNameMatch = tds[0].match(/<div class="wrap">([\s\S]*?)<\/div>/i);
    const fileDateMatch = tds[1].match(/<td>([\s\S]*?)<\/td>/i);
    const fileUrlMatch = tds[2].match(/href="([^"]+)"/i);

    if (fileNameMatch && fileDateMatch && fileUrlMatch) {
      const href = fileUrlMatch[1].trim();
      files.push({
        fileName: fileNameMatch[1].trim(),
        fileDate: fileDateMatch[1].trim(),
        fileUrl: href.startsWith("http")
          ? href
          : `${BASE_URL}${href.startsWith("/") ? "" : "/"}${href}`,
      });
    }
  }

  return files;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getTodayBrtText(date = new Date()): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}

function findTodayDownload(
  files: DiscoveredDownloadFile[],
  todayBrt: string,
  fileNameIncludes: string,
  afterFileDate?: string,
): DiscoveredDownloadFile | undefined {
  return files
    .filter((file) => file.fileDate.startsWith(todayBrt) &&
      file.fileName.toUpperCase().includes(fileNameIncludes) &&
      (!afterFileDate || file.fileDate > afterFileDate))
    .sort((a, b) => b.fileDate.localeCompare(a.fileDate))[0];
}

interface ReportRequest {
  fileNameIncludes: string;
  forceFresh?: boolean;
  triggerPayload: { dt_ini: string; dt_fin: string; grupo: string; ano: string; categoria: string };
}

async function listDownloads(client: HttpClient) {
  const response = await client.get("/vendas/downloads");
  if (!response.ok) throw new Error(`Failed to fetch downloads - HTTP ${response.status}`);
  return parseFileTable(await response.text());
}

async function collectReports(client: HttpClient, requests: ReportRequest[]) {
  const today = getTodayBrtText();
  const initial = await listDownloads(client);
  const pending = new Map<string, string | undefined>();
  const ready = new Map<string, DiscoveredDownloadFile>();
  // One session, sequential requests. Only the portal's report preparation may overlap.
  for (const { fileNameIncludes: name, triggerPayload, forceFresh } of requests) {
    const existing = findTodayDownload(initial, today, name);
    if (existing && !forceFresh) {
      ready.set(name, { ...existing, source: "cached" });
      continue;
    }
    const response = await client.postJson(DOWNLOADS_AJAX_PATH, triggerPayload);
    if (!response.ok) throw new Error(`Failed to request ${name} - HTTP ${response.status}`);
    pending.set(name, existing?.fileDate);
  }

  for (let attempt = 1; pending.size && attempt <= DOWNLOADS_POLL_MAX_ATTEMPTS; attempt++) {
    await sleep(DOWNLOADS_POLL_INTERVAL_MS);
    const files = await listDownloads(client);
    for (const [name, after] of pending) {
      const file = findTodayDownload(files, today, name, after);
      if (file) {
        ready.set(name, { ...file, source: "generated" });
        pending.delete(name);
      }
    }
  }
  if (pending.size) throw new Error(`Reports not ready: ${[...pending.keys()].join(", ")}`);
  return requests.map(request => ready.get(request.fileNameIncludes)!);
}

export async function fetchOrGenerateDownload(client: HttpClient, options: ReportRequest) {
  return (await collectReports(client, [options]))[0];
}

export async function fetchDailyReports(client: HttpClient, grouped = false) {
  const production = {
    fileNameIncludes: "BD_PRODUCAO",
    triggerPayload: { dt_ini: "01/01/2025", dt_fin: getTodayBrtText(), grupo: "", ano: "", categoria: "PRO" },
  };
  const customers = {
    fileNameIncludes: "BD_CLIENTES",
    triggerPayload: { dt_ini: "", dt_fin: "", grupo: "", ano: "", categoria: "CLI" },
  };
  const start = Date.now();
  const reports = grouped ? await collectReports(client, [production, customers]) : [
    await fetchOrGenerateDownload(client, production),
    await fetchOrGenerateDownload(client, customers),
  ];
  console.info("Daily reports ready", {
    grouped, elapsedMs: Date.now() - start, sources: reports.map(file => file.source),
  });
  return reports;
}
