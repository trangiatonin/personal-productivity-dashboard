import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { verifyPostgresIdentity } from "./database-safety.mjs";
import { withScratchDatabases } from "./native-postgres-runner-core.mjs";

const { Client } = pg;
const testsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testsDir, "../..");
const migrationDir = resolve(testsDir, "../migrations");
const args = new Set(process.argv.slice(2));
const failureSelfTest = args.has("--self-test-migration-failure");
for (const arg of args) {
  if (arg !== "--self-test-migration-failure") throw new Error(`Unknown runner option '${arg}'.`);
}

function parseAdminUrl(value) {
  if (!value) throw new Error("Set PPD_PG_URL to an administrative URL for a local PostgreSQL 17 test instance.");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("PPD_PG_URL is invalid.");
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error("PPD_PG_URL must use PostgreSQL.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host !== "127.0.0.1" && host !== "::1") throw new Error("PPD_PG_URL must use literal host loopback 127.0.0.1 or ::1.");
  if (decodeURIComponent(url.pathname.replace(/^\//, "")) !== "postgres") {
    throw new Error("PPD_PG_URL must target the local administrative database named postgres.");
  }
  if (url.search || url.hash) throw new Error("PPD_PG_URL must not include query or fragment options.");
  return { url, host, port: url.port || "5432", database: "postgres" };
}

async function discoverMigrations() {
  const entries = await readdir(migrationDir, { withFileTypes: true });
  const unexpected = entries.filter((entry) => entry.isDirectory() || (entry.isFile() && !entry.name.endsWith(".sql"))).map((entry) => entry.name);
  assert.deepEqual(unexpected, [], `Unexpected migration inventory entries: ${unexpected.join(", ")}`);
  const sqlFiles = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".sql")).map((entry) => entry.name);
  const malformed = sqlFiles.filter((name) => !/^\d{14}_[a-z0-9_]+\.sql$/.test(name));
  assert.deepEqual(malformed, [], `Unrecognized migration filename(s): ${malformed.join(", ")}`);
  const migrations = sqlFiles.sort((a, b) => a.localeCompare(b));
  assert.ok(migrations.length >= 2, "Expected an initial migration and at least one upgrade migration.");
  const timestamps = migrations.map((name) => name.slice(0, 14));
  assert.equal(new Set(timestamps).size, timestamps.length, "Migration timestamps must be unique.");
  console.log(`MIGRATION INVENTORY (${migrations.length}, timestamp order): ${migrations.join(", ")}`);
  return migrations.map((name) => resolve(migrationDir, name));
}

function createPsqlRunner(adminTarget) {
  const username = decodeURIComponent(adminTarget.url.username || "postgres");
  const childEnv = { ...process.env };
  if (adminTarget.url.password) childEnv.PGPASSWORD = decodeURIComponent(adminTarget.url.password);
  else delete childEnv.PGPASSWORD;

  return (database, { file, command } = {}) => new Promise((resolvePromise, rejectPromise) => {
    const displayTarget = `database=${database} host=${adminTarget.host} port=${adminTarget.port}`;
    const psqlArgs = [
      "--no-psqlrc", "--set", "ON_ERROR_STOP=1",
      "--host", adminTarget.host, "--port", adminTarget.port,
      "--username", username, "--dbname", database,
    ];
    if (file) psqlArgs.push("--file", file);
    if (command) psqlArgs.push("--command", command);
    const label = file ? `file=${relative(repoRoot, file).replaceAll("\\", "/")}` : "command=<SQL>";
    console.log(`COMMAND: psql ${displayTarget} ${label}`);
    const child = spawn("psql", psqlArgs, { cwd: repoRoot, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => process.stdout.write(chunk));
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.once("error", (error) => rejectPromise(new Error(`Could not start psql from PATH: ${error.message}`, { cause: error })));
    child.once("close", (code, signal) => {
      console.log(`EXIT CODE: ${code ?? `signal ${signal}`} (${displayTarget} ${label})`);
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`psql exited with code ${code ?? `signal ${signal}`} (${displayTarget} ${label}).`));
    });
  });
}

function migrationSequence(migrations, firstIndex, lastIndex) {
  return migrations.slice(firstIndex, lastIndex + 1);
}

async function runNodeRegression(script, database, label, targetUrl) {
  const url = new URL(targetUrl.toString());
  url.pathname = `/${database}`;
  const env = {
    ...process.env,
    PPD_TEST_ENV: "native-postgres",
    PPD_TEST_DATABASE_NAME: database,
    SUPABASE_DB_URL: url.toString(),
  };
  console.log(`COMMAND: node ${relative(repoRoot, script).replaceAll("\\", "/")} database=${database}`);
  const child = await new Promise((resolvePromise, rejectPromise) => {
    const processTest = spawn(process.execPath, [script], { cwd: repoRoot, env, stdio: "inherit" });
    processTest.once("error", rejectPromise);
    processTest.once("close", (code, signal) => resolvePromise({ code, signal }));
  });
  console.log(`EXIT CODE: ${child.code ?? `signal ${child.signal}`} (${label})`);
  if (child.code !== 0) throw new Error(`${label} exited with code ${child.code ?? child.signal}.`);
}

async function main() {
  const adminTarget = parseAdminUrl(process.env.PPD_PG_URL);
  const admin = new Client({ connectionString: adminTarget.url.toString(), application_name: "ppd-env061-runner-admin" });
  let connected = false;
  try {
    await admin.connect();
    connected = true;
    const identity = await verifyPostgresIdentity(admin, {
      mode: "native-postgres",
      database: "postgres",
      host: adminTarget.host,
      port: adminTarget.port,
    });
    assert.equal(identity.server_port, Number(adminTarget.port), "Native PostgreSQL listener port must match PPD_PG_URL.");
    console.log(`DATABASE IDENTITY: database=postgres host=${identity.server_addr} port=${identity.server_port} server_version_num=${identity.server_version_num}`);

    const migrations = await discoverMigrations();
    const psql = createPsqlRunner(adminTarget);
    const collectionSql = await readFile(resolve(testsDir, "collection-integrity.test.sql"), "utf8");
    const assertionCount = (collectionSql.match(/^\s*select\s+(?:ok|is|throws_ok|lives_ok)\(/gim) ?? []).length;
    assert.ok(assertionCount >= 101, "The native shim must execute the complete pgTAP regression inventory.");
    const token = `${process.pid.toString(16).padStart(4, "0")}${randomUUID().replaceAll("-", "").slice(0, 8)}`.slice(-12);
    const names = [`ppd_ci_fresh_${token}`, `ppd_ci_legacy_${token}`];
    await withScratchDatabases({
      names,
      exists: async (name) => {
        const result = await admin.query("select 1 from pg_database where datname = $1", [name]);
        return result.rowCount !== 0;
      },
      create: async (name) => {
        await admin.query(`create database "${name}"`);
        console.log(`CREATED scratch database ${name}`);
      },
      drop: async (name) => {
        await admin.query(`drop database "${name}"`);
        console.log(`CLEANUP dropped scratch database ${name}`);
      },
      run: async ([freshDatabase, legacyDatabase]) => {
        const harness = resolve(testsDir, "native-postgres-harness.sql");
        const collectionTest = resolve(testsDir, "collection-integrity.test.sql");
        await psql(freshDatabase, { file: harness });
        if (failureSelfTest) {
          console.log("SELF-TEST: injecting a deliberate migration SQL failure; non-zero exit and scratch cleanup are expected.");
          await psql(freshDatabase, { command: "select 1 / 0;" });
          throw new Error("Failure injection unexpectedly succeeded.");
        }
        for (const migration of migrations) await psql(freshDatabase, { file: migration });
        await psql(freshDatabase, { file: collectionTest });

        await psql(legacyDatabase, { file: harness });
        await psql(legacyDatabase, { file: migrations[0] });
        await psql(legacyDatabase, { file: resolve(testsDir, "legacy-upgrade-fixtures.sql") });
        for (const migration of migrationSequence(migrations, 1, migrations.length - 1)) {
          await psql(legacyDatabase, { file: migration });
        }
        await psql(legacyDatabase, { file: resolve(testsDir, "legacy-upgrade-assertions.sql") });

        await runNodeRegression(
          resolve(testsDir, "legacy-auth-deletion.mjs"),
          legacyDatabase,
          "legacy Auth deletion regression",
          adminTarget.url,
        );

        const concurrentTarget = new URL(adminTarget.url.toString());
        concurrentTarget.pathname = `/${freshDatabase}`;
        const env = {
          ...process.env,
          PPD_TEST_ENV: "native-postgres",
          PPD_TEST_DATABASE_NAME: freshDatabase,
          SUPABASE_DB_URL: concurrentTarget.toString(),
        };
        console.log(`COMMAND: node --test supabase/tests/concurrency.test.mjs database=${freshDatabase}`);
        const child = await new Promise((resolvePromise, rejectPromise) => {
          const processTest = spawn(process.execPath, ["--test", "supabase/tests/concurrency.test.mjs"], {
            cwd: repoRoot,
            env,
            stdio: "inherit",
          });
          processTest.once("error", rejectPromise);
          processTest.once("close", (code, signal) => resolvePromise({ code, signal }));
        });
        console.log(`EXIT CODE: ${child.code ?? `signal ${child.signal}`} (native concurrency regression)`);
        if (child.code !== 0) throw new Error(`Native concurrency regression exited with code ${child.code ?? child.signal}.`);
      },
    });
    console.log(`PASS: native fresh migration, legacy upgrade, ${assertionCount} PostgreSQL assertions, and concurrency regressions; both scratch databases cleaned.`);
  } finally {
    if (connected) await admin.end();
  }
}

main().catch((error) => {
  console.error(`FAIL: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
