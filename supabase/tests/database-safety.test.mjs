import assert from "node:assert/strict";
import test from "node:test";
import {
  LOCAL_SUPABASE,
  validateDatabaseTestTarget,
  validateLocalSupabaseApiTarget,
  verifyPostgresIdentity,
} from "./database-safety.mjs";

const nativeName = "ppd_ci_fresh_0123456789ab";
const nativeEnv = { PPD_TEST_ENV: "native-postgres", PPD_TEST_DATABASE_NAME: nativeName };
const localEnv = {
  PPD_TEST_ENV: "local-supabase",
  PPD_TEST_DATABASE_NAME: LOCAL_SUPABASE.database,
  PPD_ALLOW_LOCAL_SUPABASE_TESTS: "1",
  PPD_LOCAL_SUPABASE_PROJECT_ID: LOCAL_SUPABASE.projectId,
};

test("native database target requires literal loopback and a uniquely named scratch DB", () => {
  const target = validateDatabaseTestTarget(`postgresql://postgres@127.0.0.1:5432/${nativeName}`, nativeEnv);
  assert.equal(target.database, nativeName);
  assert.equal(target.host, "127.0.0.1");
  assert.throws(() => validateDatabaseTestTarget(`postgresql://postgres@localhost:5432/${nativeName}`, nativeEnv), /literal/);
  assert.throws(() => validateDatabaseTestTarget(`postgresql://postgres@192.0.2.4:5432/${nativeName}`, nativeEnv), /literal/);
  assert.throws(() => validateDatabaseTestTarget("postgresql://postgres@127.0.0.1:5432/postgres", {
    ...nativeEnv,
    PPD_TEST_DATABASE_NAME: "postgres",
  }), /scratch database/);
  assert.throws(() => validateDatabaseTestTarget(`postgresql://postgres@127.0.0.1:5432/${nativeName}`, { ...nativeEnv, PPD_TEST_DATABASE_NAME: "other" }), /does not match/);
});

test("local Auth target requires local project opt-in and configured loopback ports", () => {
  assert.deepEqual(validateDatabaseTestTarget("postgresql://postgres@127.0.0.1:54322/postgres", localEnv).database, "postgres");
  assert.deepEqual(validateLocalSupabaseApiTarget("http://127.0.0.1:54321", localEnv), { host: "127.0.0.1", port: "54321" });
  assert.throws(() => validateDatabaseTestTarget("postgresql://postgres@127.0.0.1:54322/postgres", { ...localEnv, PPD_ALLOW_LOCAL_SUPABASE_TESTS: "" }), /explicit local-test opt-in/);
  assert.throws(() => validateDatabaseTestTarget("postgresql://postgres@127.0.0.1:54323/postgres", localEnv), /port 54322/);
  assert.throws(() => validateDatabaseTestTarget("postgresql://postgres@localhost:54322/postgres", localEnv), /literal/);
  assert.throws(() => validateDatabaseTestTarget("postgresql://postgres@127.0.0.1:54322/postgres?host=192.0.2.4", localEnv), /query or fragment/);
  assert.throws(() => validateLocalSupabaseApiTarget("https://example.com", localEnv), /configured HTTP/);
  assert.throws(() => validateLocalSupabaseApiTarget("http://127.0.0.1:54322", localEnv), /port 54321/);
  assert.throws(() => validateLocalSupabaseApiTarget("http://127.0.0.1:54321/?host=192.0.2.4", localEnv), /query or fragment/);
});

test("connected PostgreSQL identity must match the approved loopback DB on version 17", async () => {
  const target = validateDatabaseTestTarget(`postgresql://postgres@127.0.0.1:5432/${nativeName}`, nativeEnv);
  const client = (identity) => ({ query: async () => ({ rows: [identity] }) });
  const valid = { database: nativeName, server_addr: "127.0.0.1", server_port: 5432, server_version_num: 170000 };
  assert.deepEqual(await verifyPostgresIdentity(client(valid), target), valid);
  const inetLoopback = { ...valid, server_addr: "127.0.0.1/32" };
  assert.deepEqual(await verifyPostgresIdentity(client(inetLoopback), target), inetLoopback);
  await assert.rejects(verifyPostgresIdentity(client(valid), {
    database: nativeName, host: "127.0.0.1", port: "5432",
  }), /requires an approved .* mode/);
  await assert.rejects(verifyPostgresIdentity(client({ ...valid, server_addr: "127.0.0.1/31" }), target), /loopback/);
  await assert.rejects(verifyPostgresIdentity(client({ ...valid, database: "postgres" }), target), /database name/);
  await assert.rejects(verifyPostgresIdentity(client({ ...valid, server_addr: "203.0.113.4" }), target), /loopback/);
  await assert.rejects(verifyPostgresIdentity(client({ ...valid, server_version_num: 160000 }), target), /PostgreSQL 17/);
  await assert.rejects(verifyPostgresIdentity(client({ ...valid, server_port: 5433 }), target), /listener port/);
  await assert.rejects(verifyPostgresIdentity(client(valid), { ...target, port: "5433" }), /listener port/);
  const localTarget = validateDatabaseTestTarget("postgresql://postgres@127.0.0.1:54322/postgres", localEnv);
  const localIdentity = await verifyPostgresIdentity(
    client({ ...valid, database: "postgres", server_addr: "172.20.0.3/32", server_port: 5432 }),
    localTarget,
  );
  assert.equal(localIdentity.server_addr, "172.20.0.3/32");
  await assert.rejects(verifyPostgresIdentity(client({ ...valid, database: "postgres", server_addr: "203.0.113.8" }), localTarget), /loopback/);
});
