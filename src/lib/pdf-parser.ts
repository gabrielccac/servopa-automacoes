import { extractText, getDocumentProxy } from "unpdf";

export interface InadimplenteRecord {
  nr_cota: string;
  nr_contrato: string;
  nm_consorciado: string;
  source_phone: string;
  qt_pgo: number | null;
  qt_atr: number | null;
  vl_percent_mensal: number | null;
  vl_percent_difer: number | null;
  vl_atraso: number | null;
}


function parseNum(v: string | undefined): number | null {
  if (!v) return null;
  if (!/^-?(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d+)?%?$/.test(v)) return null;
  const number = Number(v.replace(/\./g, "").replace(",", ".").replace(/%$/, ""));
  return Number.isFinite(number) ? number : null;
}

export function parseInadimplentesText(text: string): InadimplenteRecord[] {
  const results: InadimplenteRecord[] = [];
  const cotaPattern = /\d{4}\.\d{4}-\d/g;
  const matches = [...text.matchAll(cotaPattern)];
  if (!matches.length) throw new Error("No identifiable quotas in overdue report");
  const contracts = new Set<string>();

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const startIdx = match.index!;
    const endIdx = i < matches.length - 1 ? matches[i + 1].index! : text.length;
    const line = text.substring(startIdx, endIdx).trim();

    const parts = line.split(/\s+/);
    const invalid = () => new Error(`Incomplete or ambiguous overdue record ${i + 1}/${matches.length}`);
    if (parts.length < 8) throw invalid();

    const cota = parts[0];
    const contrato = parts[1];
    if (cota !== match[0] || !/^[A-Z0-9]+$/i.test(contrato) ||
        !/\d/.test(contrato) || contracts.has(contrato)) throw invalid();
    contracts.add(contrato);

    let phoneEndIdx = -1;
    for (let j = 2; j < parts.length; j++) {
      if (/^\d{2}$/.test(parts[j]) && /^\d{4,5}\.?\d{4}$/.test(parts[j + 1])) {
        phoneEndIdx = j + 1;
        break;
      }
    }

    if (phoneEndIdx === -1) throw invalid();

    const name = parts.slice(3, phoneEndIdx - 1).join(" ");
    const phone = `${parts[phoneEndIdx - 1]} ${parts[phoneEndIdx]}`;
    const fields = parts.slice(phoneEndIdx + 1, phoneEndIdx + 6).map(parseNum);
    if (!name || fields.length < 5 || fields.includes(null) ||
        !Number.isSafeInteger(fields[0]) || !Number.isSafeInteger(fields[1])) throw invalid();

    results.push({
      nr_cota: cota,
      nr_contrato: contrato,
      nm_consorciado: name,
      source_phone: phone,
      qt_pgo: fields[0],
      qt_atr: fields[1],
      vl_percent_mensal: fields[2],
      vl_percent_difer: fields[3],
      vl_atraso: fields[4],
    });
  }

  return results;
}

export async function parseInadimplentesPdf(pdfBuffer: Buffer): Promise<InadimplenteRecord[]> {
  const pdf = await getDocumentProxy(new Uint8Array(pdfBuffer), {
    useWasm: false,
    isImageDecoderSupported: false,
    verbosity: 0,
  });

  try {
    const { text } = await extractText(pdf, {
      mergePages: true,
    });

    return parseInadimplentesText(text);
  } finally {
    await pdf.destroy();
  }
}
