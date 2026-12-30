import assert from "node:assert/strict";
import test from "node:test";
import {
  LOCAL_SUPABASE,
  validateDatabaseTestTarget,
  validateNativePostgresAdminTarget,
  validateLocalSupabaseApiTarget,
  verifyEffectiveRuntimeSchema,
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

test("native administrative URL validation is shared and rejects protocol and URL option bypasses", () => {
  const target = validateNativePostgresAdminTarget("postgresql://postgres:secret@127.0.0.1:5432/postgres");
  assert.equal(target.host, "127.0.0.1");
  assert.equal(target.database, "postgres");
  assert.throws(() => validateNativePostgresAdminTarget("http://127.0.0.1:5432/postgres"), /must use PostgreSQL/);
  assert.throws(() => validateNativePostgresAdminTarget("postgresql://127.0.0.1:5432/postgres?host=192.0.2.1"), /query or fragment/);
  assert.throws(() => validateNativePostgresAdminTarget("postgresql://127.0.0.1:5432/postgres#other"), /query or fragment/);
  assert.throws(() => validateNativePostgresAdminTarget("postgresql://localhost:5432/postgres"), /literal/);
  assert.throws(() => validateNativePostgresAdminTarget("postgresql://127.0.0.1:5432/other"), /administrative database/);
});

test("effective runtime schema checks live tables, RLS policies, and constraints", async () => {
  const expectedTables = ["finance", "goals", "habits", "notes", "projects", "tasks"];
  const expectedCommands = ["DELETE", "INSERT", "SELECT", "UPDATE"];
  const expectedConstraints = ["notes_linked_entity_pair", "notes_pkey", "notes_tags_nonblank", "projects_numeric_id_canonical", "tasks_no_self_parent", "tasks_numeric_id_canonical", "tasks_pkey"];
  const client = {
    query: async (sql, params) => {
      if (sql.includes("pg_constraint")) return { rows: expectedConstraints.map((constraint_name) => ({ constraint_name, validated: false })), rowCount: expectedConstraints.length };
      if (sql.includes("pg_class")) return { rows: expectedTables.map((table_name) => ({ table_name, rls_enabled: true })), rowCount: 6 };
      if (sql.includes("pg_policies")) return { rows: expectedTables.map((table_name) => ({ table_name, commands: expectedCommands })), rowCount: 6 };
      return { rows: [], rowCount: 0 };
    },
  };
  const verified = await verifyEffectiveRuntimeSchema(client);
  assert.equal(verified.tables.length, 6);
  assert.equal(verified.policies.length, 6);
  assert.equal(verified.constraints.length, expectedConstraints.length);
  const noRlsClient = { query: async (sql) => sql.includes("pg_constraint")
    ? { rows: expectedConstraints.map((constraint_name) => ({ constraint_name, validated: false })), rowCount: expectedConstraints.length }
    : sql.includes("pg_class")
      ? { rows: expectedTables.map((table_name) => ({ table_name, rls_enabled: table_name !== "notes" })), rowCount: 6 }
      : { rows: [], rowCount: 0 } };
  await assert.rejects(verifyEffectiveRuntimeSchema(noRlsClient), /without RLS/);
  const noPoliciesClient = { query: async (sql) => sql.includes("pg_constraint")
    ? { rows: expectedConstraints.map((constraint_name) => ({ constraint_name, validated: false })), rowCount: expectedConstraints.length }
    : sql.includes("pg_class")
      ? { rows: expectedTables.map((table_name) => ({ table_name, rls_enabled: true })), rowCount: 6 }
      : { rows: [], rowCount: 0 } };
  await assert.rejects(verifyEffectiveRuntimeSchema(noPoliciesClient), /owner-policy commands/);
  const noConstraintsClient = { query: async (sql) => sql.includes("pg_constraint")
    ? { rows: [], rowCount: 0 }
    : sql.includes("pg_class")
    ? { rows: expectedTables.map((table_name) => ({ table_name, rls_enabled: true })), rowCount: 6 }
    : sql.includes("pg_policies")
      ? { rows: expectedTables.map((table_name) => ({ table_name, commands: expectedCommands })), rowCount: 6 }
      : { rows: [], rowCount: 0 } };
  await assert.rejects(verifyEffectiveRuntimeSchema(noConstraintsClient), /missing a required integrity constraint/);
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
