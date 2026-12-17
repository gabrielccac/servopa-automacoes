import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const migration = readFileSync(new URL("../sql/006_operations.sql", import.meta.url));
const checks = readFileSync(new URL("../sql/check_operations.sql", import.meta.url));
const local = ["--context", "default"];
const connection = ["-h", "127.0.0.1", "-U", "postgres", "-d", "postgres"];

async function waitForPostgres(id) {
  // O servidor temporário do initdb só aceita conexões por socket Unix.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const result = spawnSync("docker", [
      ...local, "exec", id, "pg_isready", ...connection, "-t", "2",
    ], { stdio: "ignore", timeout: 5_000 });
    if (result.error) throw result.error;
    if (result.status === 0) return;
    if (result.status !== 1 && result.status !== 2) {
      throw new Error(`Falha ao consultar o PostgreSQL (código ${result.status}).`);
    }
    await delay(500);
  }
  throw new Error("PostgreSQL não ficou pronto em 60 segundos.");
}

function runSql(id, input) {
  execFileSync("docker", [
    ...local, "exec", "-i", id, "psql", "-X", ...connection, "-v", "ON_ERROR_STOP=1",
  ], { input, stdio: ["pipe", "inherit", "inherit"] });
}

const id = execFileSync("docker", [
  ...local, "run", "--pull=never", "--rm", "--network", "none", "--detach",
  "--tmpfs", "/var/lib/postgresql/data",
  "--env", "POSTGRES_HOST_AUTH_METHOD=trust",
  "postgres:16-alpine",
], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

try {
  await waitForPostgres(id);
  const payments = readFileSync(new URL("../sql/005_historico_parcelas_pagas.sql", import.meta.url));
  runSql(id, payments);
  runSql(id, payments);
  runSql(id, `do $$
    begin
      insert into public.historico_parcelas_pagas(nr_contrato,nr_parcela,ds_tipo,dt_pagamento)
      values ('A',1,'test','2026-01-01'),('A',1,'test','2026-01-02'),
             ('A',1,'test',null),('A',1,'test',null)
      on conflict(nr_contrato,nr_parcela,ds_tipo,dt_pagamento) do nothing;
      assert (select count(*) from public.historico_parcelas_pagas) = 3;
    end $$;`);
  runSql(id, migration);
  runSql(id, migration);
  runSql(id, checks);
  runSql(id, "create role service_role nologin;");
  const textMigration = readFileSync(new URL("../sql/007_text_operations.sql", import.meta.url));
  runSql(id, textMigration);
  runSql(id, textMigration);
  runSql(id, readFileSync(new URL("../sql/check_text_operations.sql", import.meta.url)));
  const effects = readFileSync(new URL("../sql/008_effects.sql", import.meta.url));
  runSql(id, effects);
  runSql(id, effects);
  runSql(id, readFileSync(new URL("../sql/check_effects.sql", import.meta.url)));
  const reply = readFileSync(new URL("../sql/009_offer_reply.sql", import.meta.url));
  runSql(id, reply);
  runSql(id, reply);
  runSql(id, readFileSync(new URL("../sql/check_offer_reply.sql", import.meta.url)));
  runSql(id, "select servopa_private.enqueue_operation('send','race','outbound','{}');");
  const reserve = () => promisify(execFile)("docker", [
    ...local, "exec", id, "psql", "-XAt", ...connection, "-v", "ON_ERROR_STOP=1",
    "-c", "select servopa_private.reserve_operation('send','race') is not null;",
  ]);
  const attempts = await Promise.all([reserve(), reserve(), reserve()]);
  if (attempts.map(r => r.stdout.trim()).sort().join() !== "f,f,t") {
    throw new Error("Reserva concorrente incorreta");
  }
  const claim = () => promisify(execFile)("docker", [
    ...local, "exec", id, "psql", "-XAtq", ...connection, "-v", "ON_ERROR_STOP=1",
    "-c", "set role service_role; select public.reserve_text_reminder(repeat('c',64)) <> 'reserved';",
  ]);
  const claims = await Promise.all([claim(), claim(), claim()]);
  if (claims.map(r => r.stdout.trim()).sort().join() !== "f,f,t") {
    throw new Error("Mais de uma reserva para o mesmo lembrete");
  }
  console.log("Operações: migração repetida, transições e reserva única aprovadas.");
} finally {
  execFileSync("docker", [...local, "rm", "--force", id], { stdio: "inherit" });
}
