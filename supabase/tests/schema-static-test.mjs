import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

let assertionCount = 0;
function check(assertion) {
  assertion();
  assertionCount += 1;
}

const migrationDirectory = new URL("../migrations/", import.meta.url);
const migrationEntries = await readdir(migrationDirectory, { withFileTypes: true });
const unexpectedMigrations = migrationEntries.filter((entry) => entry.isDirectory() || (entry.isFile() && !entry.name.endsWith(".sql"))).map((entry) => entry.name);
check(() => assert.deepEqual(unexpectedMigrations, [], "Migration inventory contains unexpected non-SQL entries"));
const sqlNames = migrationEntries.filter((entry) => entry.isFile() && entry.name.endsWith(".sql")).map((entry) => entry.name);
const malformed = sqlNames.filter((name) => !/^\d{14}_[a-z0-9_]+\.sql$/.test(name));
check(() => assert.deepEqual(malformed, [], "Migration inventory contains malformed SQL filenames"));
const orderedNames = [...sqlNames].sort((a, b) => a.localeCompare(b));
check(() => assert.ok(orderedNames.length > 0, "At least one migration must be inventoried"));
check(() => assert.equal(new Set(orderedNames.map((name) => name.slice(0, 14))).size, orderedNames.length, "Migration timestamps must be unique"));
check(() => assert.deepEqual(sqlNames.slice().sort(), orderedNames, "Migration inventory order is deterministic"));
const migrationUrls = orderedNames.map((name) => new URL(name, migrationDirectory));
const migrationText = await Promise.all(migrationUrls.map((url) => readFile(url, "utf8")));
const sql = migrationText.join("\n").toLowerCase();
const tables = ["tasks", "habits", "goals", "notes", "finance", "projects"];

for (const table of tables) {
  check(() => assert.match(sql, new RegExp(`create table public\\.${table}\\s*\\(`), `${table} exists`));
  check(() => assert.ok(sql.includes(`constraint ${table}_pkey primary key (user_id, id, id_is_number)`), `${table} typed PK`));
  check(() => assert.ok(sql.includes(`alter table public.${table} enable row level security`), `${table} RLS`));
}

for (const [name, target, reference] of [
  ["tasks_project_fk", "projects", "project_id, project_id_is_number"],
  ["tasks_goal_fk", "goals", "goal_id, goal_id_is_number"],
  ["tasks_parent_fk", "tasks", "parent_task_id, parent_task_id_is_number"],
  ["finance_project_fk", "projects", "project_id, project_id_is_number"],
]) {
  const escaped = reference.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  check(() => assert.match(sql, new RegExp(`constraint ${name} foreign key \\(user_id, ${escaped}\\)\\s+references public\\.${target}\\(user_id, id, id_is_number\\) on delete restrict`)));
}

check(() => assert.equal((sql.match(/user_id = \(select auth\.uid\(\)\)/g) ?? []).length, 5));
for (const operation of ["select", "insert", "update", "delete"]) {
  check(() => assert.ok(sql.includes(`table_name || '_${operation}_own'`), `${operation} policy is created for every table`));
}
check(() => assert.match(sql, /with check \(user_id = \(select auth\.uid\(\)\)\)/));
check(() => assert.match(sql, /linked_entity_type in \('tasks', 'goals', 'projects'\)/));
check(() => assert.match(sql, /notes_linked_entity_pair/));
check(() => assert.match(sql, /create trigger notes_check_link_target/));
check(() => assert.match(sql, /create trigger tasks_restrict_note_linked_delete/));
check(() => assert.match(sql, /category_id text/));
check(() => assert.doesNotMatch(sql, /foreign key\s*\([^)]*category_id/));
check(() => assert.match(sql, /due_at timestamptz,/));
check(() => assert.match(sql, /end_date date,/));
check(() => assert.match(sql, /target_value double precision,/));
check(() => assert.match(sql, /amount_minor bigint not null check \(amount_minor > 0 and amount_minor <= 9007199254740991\)/));
check(() => assert.match(sql, /create or replace function private\.check_note_link_target\(\)[\s\S]*?security invoker/));
check(() => assert.match(sql, /for key share/));
check(() => assert.match(sql, /tasks_lock_dependency_user/));
check(() => assert.match(sql, /after insert on public\.tasks referencing new table as new_task_rows/));
check(() => assert.match(sql, /tasks_no_self_parent/));
check(() => assert.match(sql, /pg_advisory_xact_lock/));
check(() => assert.match(sql, /auth_user_cleanup_productivity_collections/));
check(() => assert.match(sql, /notes_linked_entity_idx/));
check(() => assert.match(sql, /projects_numeric_id_canonical/));
check(() => assert.match(sql, /notes_tags_nonblank/));

const suite = await readFile(new URL("./collection-integrity.test.sql", import.meta.url), "utf8");
const harness = await readFile(new URL("./native-postgres-harness.sql", import.meta.url), "utf8");
const packageJson = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
const config = await readFile(new URL("../config.jsonc", import.meta.url), "utf8");
const localRunner = await readFile(new URL("./run-local-supabase-tests.mjs", import.meta.url), "utf8");
const nativeRunner = await readFile(new URL("./run-native-postgres.mjs", import.meta.url), "utf8");
const databaseSafety = await readFile(new URL("./database-safety.mjs", import.meta.url), "utf8");
const sqlAssertions = (suite.match(/^\s*select\s+(?:ok|is|throws_ok|lives_ok)\(/gim) ?? []).length;
check(() => assert.ok(sqlAssertions >= 101, "Do not reduce the existing pgTAP regression assertion inventory"));
check(() => assert.match(suite, /^\s*select\s+\*\s+from\s+no_plan\(\);/im, "pgTAP no_plan() syntax"));
check(() => assert.doesNotMatch(suite, /plan\s*\(\s*'no_plan'\s*\)/i));
check(() => assert.match(harness, /create or replace function public\.no_plan\(\)[\s\S]*?returns setof boolean/i, "native shim matches pgTAP no_plan() return shape"));
check(() => assert.equal(packageJson.scripts["test:db:sql"], "supabase test db supabase/tests/collection-integrity.test.sql", "pgTAP discovery is scoped to the SQL regression suite"));
check(() => assert.match(localRunner, /"supabase\/tests\/collection-integrity\.test\.sql"/, "local pgTAP runner passes an explicit SQL path"));
check(() => assert.match(config, /"project_id"\s*:\s*"personal-productivity-dashboard-test"/, "local Supabase stack has a dedicated test project ID"));
check(() => assert.match(config, /"seed"\s*:\s*\{[\s\S]*?"enabled"\s*:\s*false/, "test stack seeds are disabled without seed fixtures"));
check(() => assert.match(databaseSafety, /export async function verifyEffectiveRuntimeSchema\(/, "live runtime catalog assertions are separate from migration text assertions"));
check(() => assert.match(localRunner, /verifyEffectiveRuntimeSchema\(db\)/, "Supabase local evaluates the effective runtime schema"));
check(() => assert.match(nativeRunner, /verifyEffectiveRuntimeSchema\(schemaClient\)/, "native PostgreSQL evaluates the effective runtime schema"));

console.log(`PASS: ${assertionCount} historical migration-source and harness assertions; ${orderedNames.length} migrations inventoried in timestamp order; ${sqlAssertions} pgTAP assertions retained.`);
console.log("EFFECTIVE RUNTIME SCHEMA ASSERTIONS: executed separately by native PostgreSQL and local Supabase jobs against pg_catalog and pg_policies.");
