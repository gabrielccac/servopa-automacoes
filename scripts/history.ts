import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { capture, diffRules, readSnapshot, replay } from "../src/lib/history.js";

const directory = fileURLToPath(new URL("../exports/", import.meta.url));

function localFile(name: string) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.json$/.test(name) ||
      /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name)) {
    throw new Error("Use apenas o nome de um JSON em exports/");
  }
  if (!lstatSync(directory).isDirectory()) throw new Error("exports/ deve ser um diretório local");
  return join(directory, name);
}

function load(name: string): unknown {
  const path = localFile(name);
  if (!lstatSync(path).isFile()) throw new Error("Esperado arquivo regular");
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("JSON inválido");
  }
}

export function historyCli(args: string[]) {
  const [command, source, option, date, destination] = args;
  if ((command === "capture" || command === "import") && args.length === 5 && option === "--date") {
    const snapshot = capture(load(source), date);
    writeFileSync(localFile(destination), JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return { destination, date, count: snapshot.contracts.length, rules: snapshot.rules };
  }
  if (command === "replay" && (args.length === 2 || (args.length === 4 && option === "--date"))) {
    return replay(readSnapshot(load(source)), date);
  }
  if (command === "diff" && args.length === 2) return diffRules(readSnapshot(load(source)));
  throw new Error("capture entrada.json --date YYYY-MM-DD snapshot.json | replay snapshot.json [--date YYYY-MM-DD] | diff snapshot.json");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(JSON.stringify(historyCli(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Falha no histórico");
    process.exitCode = 1;
  }
}
