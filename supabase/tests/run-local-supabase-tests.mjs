import { spawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  LOCAL_SUPABASE,
  validateDatabaseTestTarget,
  validateLocalSupabaseApiTarget,
  verifyEffectiveRuntimeSchema,
  verifyPostgresIdentity,
} from "./database-safety.mjs";

const { Client } = pg;
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const supabasePackage = JSON.parse(await readFile(resolve(repoRoot, "node_modules/supabase/package.json"), "utf8"));
const supabaseBin = typeof supabasePackage.bin === "string" ? supabasePackage.bin : supabasePackage.bin?.supabase;
if (!supabaseBin) throw new Error("Installed Supabase package does not expose its CLI entry point.");
const supabaseCli = resolve(repoRoot, "node_modules/supabase", supabaseBin);

async function verifyAppliedMigrations(db) {
  const migrationsDir = resolve(repoRoot, "supabase/migrations");
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const unexpected = entries
    .filter((entry) => entry.isDirectory() || (entry.isFile() && !entry.name.endsWith(".sql")))
    .map((entry) => entry.name);
  if (unexpected.length) throw new Error(`Unexpected migration inventory entries: ${unexpected.join(", ")}`);

  const expected = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right))
    .map((name) => name.match(/^(\d{14})_[a-z0-9_]+\.sql$/)?.[1] ?? null);
  if (!expected.length || expected.some((version) => version === null)
    || new Set(expected).size !== expected.length) {
    throw new Error("Local migration inventory is empty, malformed, or has duplicate timestamps.");
  }

  const result = await db.query(
    "select version::text as version from supabase_migrations.schema_migrations order by version",
  );
  const applied = result.rows.map((row) => row.version);
  if (JSON.stringify(applied) !== JSON.stringify(expected)) {
    throw new Error(`Local database migration history does not exactly match this checkout. Expected [${expected.join(", ")}], applied [${applied.join(", ")}].`);
  }
  console.log(`APPLIED MIGRATIONS (${applied.length}, checkout timestamp order): ${applied.join(", ")}`);
}

function run(command, commandArgs, env, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, commandArgs, { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => process.stdout.write(chunk));
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      console.log(`EXIT CODE: ${code ?? `signal ${signal}`} (${label})`);
      resolvePromise(code ?? 1);
    });
  });
}

function parseStatusEnv(output) {
  const values = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)\s*$/);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    values.set(match[1], value);
  }
  return values;
}

async function main() {
  console.log("COMMAND: supabase status --output env (local project; output captured without logging keys)");
  const status = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [supabaseCli, "--workdir", repoRoot, "status", "--output", "env"], {
      cwd: repoRoot,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", () => {});
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      console.log(`EXIT CODE: ${code ?? `signal ${signal}`} (local Supabase status)`);
      if (code !== 0) rejectPromise(new Error("Supabase local status failed; no tests were started."));
      else resolvePromise(stdout);
    });
  });

  const values = parseStatusEnv(status);
  const apiUrl = values.get("API_URL");
  const databaseUrl = values.get("DB_URL");
  const anonKey = values.get("ANON_KEY");
  const serviceKey = values.get("SERVICE_ROLE_KEY");
  if (!apiUrl || !databaseUrl || !anonKey || !serviceKey) {
    throw new Error("Local Supabase status did not provide API_URL, DB_URL, ANON_KEY, and SERVICE_ROLE_KEY.");
  }

  const env = {
    ...process.env,
    SUPABASE_URL: apiUrl,
    SUPABASE_ANON_KEY: anonKey,
    SUPABASE_DB_URL: databaseUrl,
    SUPABASE_SERVICE_ROLE_KEY: serviceKey,
    PPD_TEST_ENV: "local-supabase",
    PPD_TEST_DATABASE_NAME: LOCAL_SUPABASE.database,
    PPD_ALLOW_LOCAL_SUPABASE_TESTS: "1",
    PPD_LOCAL_SUPABASE_PROJECT_ID: LOCAL_SUPABASE.projectId,
  };
  const apiTarget = validateLocalSupabaseApiTarget(apiUrl, env);
  const databaseTarget = validateDatabaseTestTarget(databaseUrl, env);
  console.log(`APPROVED LOCAL TARGET: project=${LOCAL_SUPABASE.projectId} api=127.0.0.1:${apiTarget.port} database=${databaseTarget.database} port=${databaseTarget.port}`);

  const db = new Client({ connectionString: databaseUrl, application_name: "ppd-env061-local-preflight" });
  try {
    await db.connect();
    const identity = await verifyPostgresIdentity(db, databaseTarget);
    console.log(`DATABASE IDENTITY: database=${identity.database} server=${identity.server_addr}:${identity.server_port} server_version_num=${identity.server_version_num}`);
    await verifyAppliedMigrations(db);
    const effectiveSchema = await verifyEffectiveRuntimeSchema(db);
    console.log(`EFFECTIVE RUNTIME SCHEMA: collections=${effectiveSchema.tables.length} RLS=enabled policies=${effectiveSchema.policies.length} constraints=${effectiveSchema.constraints.map((item) => `${item.constraint_name}:${item.validated ? "validated" : "not-validated"}`).join(",")}`);
  } finally {
    await db.end();
  }

  const sqlCode = await run(process.execPath, [supabaseCli, "--workdir", repoRoot, "test", "db", "supabase/tests/collection-integrity.test.sql"], env, "real pgTAP suite, explicit SQL path");
  const integrationCode = await run(process.execPath, ["--test", "supabase/tests/concurrency.test.mjs", "supabase/tests/auth-deletion.test.mjs"], env, "local Auth and concurrency integration tests");
  const httpCode = await run(process.execPath, ["supabase/tests/postgrest-rls-http.mjs"], env, "PostgREST/Auth/JWT/RLS HTTP integration tests");
  const architecturePocCode = await run(process.execPath, ["supabase/tests/architecture-poc-postgrest.mjs"], env, "architecture POC PostgREST compatibility and API contract tests");
  console.log(`POSTGREST POC EXIT CODE: ${architecturePocCode}`);
  const failures = [
    ["real pgTAP suite", sqlCode],
    ["Auth and concurrency integration tests", integrationCode],
    ["PostgREST/Auth/JWT/RLS HTTP integration tests", httpCode],
    ["architecture POC PostgREST tests", architecturePocCode],
  ].filter(([, code]) => code !== 0);
  if (failures.length) {
    console.log(`LOCAL DATABASE SUITE EXIT CODES: ${JSON.stringify({ pgTap: sqlCode, authAndConcurrency: integrationCode, postgrestRlsHttp: httpCode, architecturePoc: architecturePocCode })}`);
    throw new Error(`Local database suites failed: ${failures.map(([label, code]) => `${label} (exit ${code})`).join("; ")}.`);
  }
  console.log(`LOCAL DATABASE SUITE EXIT CODES: ${JSON.stringify({ pgTap: sqlCode, authAndConcurrency: integrationCode, postgrestRlsHttp: httpCode, architecturePoc: architecturePocCode })}`);
}

main().catch((error) => {
  console.error(`FAIL: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
