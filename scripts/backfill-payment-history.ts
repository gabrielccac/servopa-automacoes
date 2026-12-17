import { lstat, readFile } from "node:fs/promises";
import {
  importPaymentSnapshot,
  PaymentHistoryError,
  paymentHistoryOptions,
  paymentSnapshotName,
} from "../src/lib/supabase/payment-history.js";

async function main() {
  const options = paymentHistoryOptions(process.argv.slice(2), process.env.PAYMENT_HISTORY_TARGET_MONTH);
  const directory = new URL("../exports/", import.meta.url);
  const file = new URL(paymentSnapshotName(options.month), directory);
  if (!(await lstat(directory)).isDirectory() || !(await lstat(file)).isFile()) {
    throw new Error("Arquivo local inválido");
  }
  const snapshot: unknown = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  console.log(JSON.stringify(await importPaymentSnapshot(snapshot, options)));
}

main().catch((error: unknown) => {
  console.error(error instanceof PaymentHistoryError ? error.message : "Não foi possível ler o snapshot JSON local.");
  process.exitCode = 1;
});
