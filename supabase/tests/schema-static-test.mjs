import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const migrationUrl = new URL("../migrations/20261208000000_create_productivity_collections.sql", import.meta.url);
const sql = (await readFile(migrationUrl, "utf8")).toLowerCase();
const tables = ["tasks", "habits", "goals", "notes", "finance", "projects"];

for (const table of tables) {
  assert.match(sql, new RegExp(`create table public\\.${table}\\s*\\(`), `${table} exists`);
  assert.ok(sql.includes(`constraint ${table}_pkey primary key (user_id, id, id_is_number)`), `${table} typed PK`);
  assert.ok(sql.includes(`alter table public.${table} enable row level security`), `${table} RLS`);
}

for (const [name, target, reference] of [
  ["tasks_project_fk", "projects", "project_id, project_id_is_number"],
  ["tasks_goal_fk", "goals", "goal_id, goal_id_is_number"],
  ["tasks_parent_fk", "tasks", "parent_task_id, parent_task_id_is_number"],
  ["finance_project_fk", "projects", "project_id, project_id_is_number"],
]) {
  const escaped = reference.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(sql, new RegExp(`constraint ${name} foreign key \\(user_id, ${escaped}\\)\\s+references public\\.${target}\\(user_id, id, id_is_number\\) on delete restrict`));
}

assert.equal((sql.match(/user_id = \(select auth\.uid\(\)\)/g) ?? []).length, 5);
for (const operation of ["select", "insert", "update", "delete"]) {
  assert.ok(sql.includes(`table_name || '_${operation}_own'`), `${operation} policy is created for every table`);
}
assert.match(sql, /with check \(user_id = \(select auth\.uid\(\)\)\)/);
assert.match(sql, /linked_entity_type in \('tasks', 'goals', 'projects'\)/);
assert.match(sql, /notes_linked_entity_pair/);
assert.match(sql, /create trigger notes_check_link_target/);
assert.match(sql, /create trigger tasks_restrict_note_linked_delete/);
assert.match(sql, /category_id text/);
assert.doesNotMatch(sql, /foreign key\s*\([^)]*category_id/);
assert.match(sql, /due_at timestamptz,/);
assert.match(sql, /end_date date,/);
assert.match(sql, /target_value double precision,/);
assert.match(sql, /amount_minor bigint not null check \(amount_minor > 0 and amount_minor <= 9007199254740991\)/);

console.log("PASS: six tables, typed PK/FKs, delete restrictions, field constraints, notes triggers, and 24 user-scoped RLS policies");
