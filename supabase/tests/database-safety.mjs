const LOOPBACK = new Set(["127.0.0.1", "::1"]);
const COLLECTION_TABLES = Object.freeze(["tasks", "habits", "goals", "notes", "finance", "projects"]);
const EFFECTIVE_CONSTRAINTS = Object.freeze(["tasks_pkey", "notes_pkey", "notes_linked_entity_pair", "tasks_no_self_parent", "tasks_numeric_id_canonical", "projects_numeric_id_canonical", "notes_tags_nonblank"]);

export const LOCAL_SUPABASE = Object.freeze({
  projectId: "personal-productivity-dashboard-test",
  apiPort: "54321",
  database: "postgres",
  databasePort: "54322",
  databaseServerPort: 5432,
});

function normalizedHost(hostname) {
  return hostname.replace(/\/(?:32|128)$/, "").replace(/^\[|\]$/g, "").toLowerCase();
}

function requireLoopback(hostname, label) {
  const host = normalizedHost(hostname);
  if (!LOOPBACK.has(host)) {
    throw new Error(`${label} must use the literal 127.0.0.1 or ::1 address; received '${hostname}'.`);
  }
  return host;
}

function isPrivateIpv4(address) {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  return octets[0] === 10
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 192 && octets[1] === 168);
}

export function validateDatabaseTestTarget(connectionString, env = process.env) {
  if (!connectionString) throw new Error("SUPABASE_DB_URL is required for database tests.");
  const mode = env.PPD_TEST_ENV;
  if (mode !== "native-postgres" && mode !== "local-supabase") {
    throw new Error("Set PPD_TEST_ENV to native-postgres or local-supabase before database tests.");
  }
  const expectedDatabase = env.PPD_TEST_DATABASE_NAME;
  if (!expectedDatabase) throw new Error("PPD_TEST_DATABASE_NAME is required for database tests.");

  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("The PostgreSQL test URL is invalid.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("The test URL must use PostgreSQL.");
  }
  if (url.search || url.hash) {
    throw new Error("PostgreSQL test URLs must not contain query or fragment options.");
  }
  const host = requireLoopback(url.hostname, "PostgreSQL endpoint");
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!database || database !== expectedDatabase) {
    throw new Error(`PostgreSQL database '${database || "(empty)"}' does not match PPD_TEST_DATABASE_NAME.`);
  }

  const port = url.port || "5432";
  if (mode === "native-postgres") {
    if (!/^ppd_ci_(fresh|legacy)_[a-f0-9]{12}$/.test(database)) {
      throw new Error("Native PostgreSQL tests require a unique ppd_ci_fresh_* or ppd_ci_legacy_* scratch database.");
    }
  } else {
    if (env.PPD_ALLOW_LOCAL_SUPABASE_TESTS !== "1"
      || env.PPD_LOCAL_SUPABASE_PROJECT_ID !== LOCAL_SUPABASE.projectId) {
      throw new Error("Local Supabase tests require explicit local-test opt-in and the configured project ID.");
    }
    if (database !== LOCAL_SUPABASE.database || port !== LOCAL_SUPABASE.databasePort) {
      throw new Error("Local Supabase tests require the configured postgres database on port 54322.");
    }
  }

  return { mode, host, port, database, url };
}

export function validateNativePostgresAdminTarget(connectionString) {
  if (!connectionString) throw new Error("PPD_PG_URL is required for native PostgreSQL tests.");
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("PPD_PG_URL is invalid.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("PPD_PG_URL must use PostgreSQL.");
  }
  if (url.search || url.hash) throw new Error("PPD_PG_URL must not include query or fragment options.");
  const host = requireLoopback(url.hostname, "PPD_PG_URL endpoint");
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (database !== "postgres") throw new Error("PPD_PG_URL must target the local administrative database named postgres.");
  return { url, host, port: url.port || "5432", database };
}

export function validateLocalSupabaseApiTarget(apiUrl, env = process.env) {
  if (env.PPD_TEST_ENV !== "local-supabase"
    || env.PPD_ALLOW_LOCAL_SUPABASE_TESTS !== "1"
    || env.PPD_LOCAL_SUPABASE_PROJECT_ID !== LOCAL_SUPABASE.projectId) {
    throw new Error("Auth integration tests require explicit opt-in to this local Supabase project.");
  }
  let url;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new Error("SUPABASE_URL is invalid.");
  }
  if (url.protocol !== "http:") throw new Error("Local Supabase Auth tests require the configured HTTP API endpoint.");
  if (url.search || url.hash) {
    throw new Error("Local Supabase API URLs must not contain query or fragment options.");
  }
  requireLoopback(url.hostname, "Supabase API endpoint");
  if ((url.port || "80") !== LOCAL_SUPABASE.apiPort || url.username || url.password
    || (url.pathname !== "" && url.pathname !== "/")) {
    throw new Error("Supabase API URL does not match the configured local API endpoint on port 54321.");
  }
  return { host: normalizedHost(url.hostname), port: url.port };
}

export async function verifyPostgresIdentity(client, target) {
  if (!target || (target.mode !== "native-postgres" && target.mode !== "local-supabase")) {
    throw new Error("PostgreSQL identity verification requires an approved native-postgres or local-supabase mode.");
  }
  if (!target.host || !target.port || !target.database) {
    throw new Error("PostgreSQL identity verification requires the approved host, port, and database target.");
  }
  const { rows } = await client.query(
    "select current_database() as database, inet_server_addr()::text as server_addr, inet_server_port() as server_port, current_setting('server_version_num')::integer as server_version_num",
  );
  const identity = rows[0];
  if (!identity || identity.database !== target.database) {
    throw new Error("Connected PostgreSQL database does not match the approved test database name.");
  }
  const serverAddress = normalizedHost(identity.server_addr ?? "");
  const hostLoopback = LOOPBACK.has(serverAddress) && serverAddress === target.host;
  const approvedLocalContainer = target.mode === "local-supabase" && isPrivateIpv4(serverAddress);
  if (!hostLoopback && !approvedLocalContainer) {
    throw new Error(`Connected PostgreSQL server address '${serverAddress || "(unknown)"}' is not the approved loopback endpoint or private local test-container address.`);
  }
  if (identity.server_version_num < 170000 || identity.server_version_num >= 180000) {
    throw new Error("Database tests require PostgreSQL 17; connected server version is outside major version 17.");
  }
  if (target.mode === "native-postgres" && identity.server_port !== Number(target.port)) {
    throw new Error("Connected PostgreSQL listener port does not match the approved native test endpoint.");
  }
  if (target.mode === "local-supabase" && identity.server_port !== LOCAL_SUPABASE.databaseServerPort) {
    throw new Error("Connected PostgreSQL listener port does not match the local Supabase test container.");
  }
  return identity;
}

export async function verifyEffectiveRuntimeSchema(client) {
  const tables = await client.query(
    "select c.relname as table_name, c.relrowsecurity as rls_enabled from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and c.relname=any($1::text[]) order by c.relname",
    [COLLECTION_TABLES],
  );
  const observedTables = tables.rows.map((row) => row.table_name);
  if (JSON.stringify(observedTables) !== JSON.stringify([...COLLECTION_TABLES].sort())) {
    throw new Error("Effective runtime schema does not contain the six required public collections.");
  }
  if (tables.rows.some((row) => row.rls_enabled !== true)) throw new Error("Effective runtime schema has a collection without RLS enabled.");

  const policies = await client.query(
    "select tablename as table_name, array_agg(distinct cmd order by cmd) as commands from pg_catalog.pg_policies where schemaname='public' and tablename=any($1::text[]) group by tablename order by tablename",
    [COLLECTION_TABLES],
  );
  const expectedCommands = ["DELETE", "INSERT", "SELECT", "UPDATE"];
  if (policies.rowCount !== COLLECTION_TABLES.length || policies.rows.some((row) => expectedCommands.some((command) => !row.commands.includes(command)))) {
    throw new Error("Effective runtime schema does not expose the four owner-policy commands on every collection.");
  }

  const constraints = await client.query(
    "select con.conname as constraint_name, con.convalidated as validated from pg_catalog.pg_constraint con join pg_catalog.pg_class rel on rel.oid=con.conrelid join pg_catalog.pg_namespace n on n.oid=rel.relnamespace where n.nspname='public' and rel.relname=any($1::text[]) and con.conname=any($2::text[]) order by con.conname",
    [COLLECTION_TABLES, EFFECTIVE_CONSTRAINTS],
  );
  const constraintNames = constraints.rows.map((row) => row.constraint_name);
  if (EFFECTIVE_CONSTRAINTS.some((name) => !constraintNames.includes(name))) {
    throw new Error("Effective runtime schema is missing a required integrity constraint.");
  }
  return {
    tables: tables.rows,
    policies: policies.rows,
    constraints: constraints.rows,
  };
}
