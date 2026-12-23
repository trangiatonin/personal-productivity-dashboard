import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { cleanupRegisteredAuthUsers } from "./auth-fixtures.mjs";
import {
  LOCAL_SUPABASE,
  validateDatabaseTestTarget,
  validateLocalSupabaseApiTarget,
  verifyPostgresIdentity,
} from "./database-safety.mjs";

const { Client } = pg;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const evidencePath = process.env.PPD_POC_HTTP_EVIDENCE_LOG;
const failures = [];
let assertions = 0;

function evidence(event, detail = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), poc: "POC-05", event, ...detail });
  console.log(`POC_EVIDENCE ${line}`);
  if (evidencePath) appendFileSync(evidencePath, `${line}\n`, { mode: 0o600 });
}

function check(label, condition, detail = {}) {
  const status = condition ? "PASS" : "FAIL";
  assertions += 1;
  evidence("assertion", { assertion_status: status, label, ...detail });
  if (!condition) failures.push(label);
  return condition;
}

async function request(baseUrl, key, bearer, path, { method = "GET", body, prefer } = {}) {
  const headers = { apikey: key, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (prefer) headers.prefer = prefer;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let value = null;
  if (text) { try { value = JSON.parse(text); } catch { value = { raw: text }; } }
  return { response, value, text, server: response.headers.get("server") };
}

async function createLoginUser(baseUrl, anonKey, serviceKey, email, password, registry) {
  const created = await request(baseUrl, serviceKey, serviceKey, "/auth/v1/admin/users", {
    method: "POST", body: { email, password, email_confirm: true },
  });
  if (created.response.status !== 200) throw new Error(`Local Auth fixture creation returned HTTP ${created.response.status}.`);
  const user = created.value?.user ?? created.value;
  if (!user?.id) throw new Error("Local Auth fixture creation returned no user ID.");
  registry.push(user.id);
  const login = await request(baseUrl, anonKey, null, "/auth/v1/token?grant_type=password", { method: "POST", body: { email, password } });
  if (login.response.status !== 200 || !login.value?.access_token) throw new Error(`Local Auth login returned HTTP ${login.response.status}.`);
  return { id: user.id, token: login.value.access_token, email };
}

function rest(table, filters = {}, select = "*") {
  const params = new URLSearchParams({ select, ...filters });
  return `/rest/v1/${table}?${params}`;
}

function expectCode(result, code) { return result.value?.code === code; }

async function waitForTable(baseUrl, serviceKey, table) {
  const deadline = Date.now() + 7000;
  let result;
  do {
    result = await request(baseUrl, serviceKey, serviceKey, rest(table, {}, "id"));
    if (result.response.status === 200) return result;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  } while (Date.now() < deadline);
  return result;
}

function tableDdl(suffix) {
  const targets = ["tasks", "goals", "projects"].map((kind) => `
    create table public.architecture_poc_${kind}_${suffix}(user_id uuid not null,id text not null,id_is_number boolean not null,primary key(user_id,id,id_is_number));
    alter table public.architecture_poc_${kind}_${suffix} enable row level security;
    create policy owner_${kind}_${suffix} on public.architecture_poc_${kind}_${suffix} for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));
  `).join("\n");
  const targetRefs = ["tasks", "goals", "projects"].map((kind) => `
    constraint ${kind}_fk_${suffix} foreign key(user_id,${kind.slice(0,-1)}_id,${kind.slice(0,-1)}_id_is_number)
      references public.architecture_poc_${kind}_${suffix}(user_id,id,id_is_number) match simple on delete restrict`).join(",");
  const computed = ["tasks", "goals", "projects"].map((kind) => `
    ${kind.slice(0,-1)}_id text generated always as (case when linked_entity_type='${kind}' then linked_entity_id end) stored,
    ${kind.slice(0,-1)}_id_is_number boolean generated always as (case when linked_entity_type='${kind}' then linked_entity_id_is_number end) stored`).join(",");
  const ordinary = ["tasks", "goals", "projects"].map((kind) => `
    ${kind.slice(0,-1)}_id text,${kind.slice(0,-1)}_id_is_number boolean`).join(",");
  return `${targets}
    create table public.architecture_poc_notes_generated_${suffix}(
      user_id uuid not null,id text not null,id_is_number boolean not null,
      linked_entity_type text,linked_entity_id text,linked_entity_id_is_number boolean,
      content text not null default '',${computed},primary key(user_id,id,id_is_number),
      constraint link_pair_generated_${suffix} check((linked_entity_type is null and linked_entity_id is null and linked_entity_id_is_number is null)
        or(linked_entity_type is not null and linked_entity_type in('tasks','goals','projects') and linked_entity_id is not null and linked_entity_id_is_number is not null)),${targetRefs}
    );
    create table public.architecture_poc_notes_shadow_${suffix}(
      user_id uuid not null,id text not null,id_is_number boolean not null,
      linked_entity_type text,linked_entity_id text,linked_entity_id_is_number boolean,
      content text not null default '',${ordinary},primary key(user_id,id,id_is_number),
      constraint link_pair_shadow_${suffix} check((linked_entity_type is null and linked_entity_id is null and linked_entity_id_is_number is null)
        or(linked_entity_type is not null and linked_entity_type in('tasks','goals','projects') and linked_entity_id is not null and linked_entity_id_is_number is not null)),${targetRefs}
    );
    create function public.architecture_poc_sync_${suffix}() returns trigger language plpgsql set search_path='' as $$
    begin
      new.task_id:=case when new.linked_entity_type='tasks' then new.linked_entity_id end;
      new.task_id_is_number:=case when new.linked_entity_type='tasks' then new.linked_entity_id_is_number end;
      new.goal_id:=case when new.linked_entity_type='goals' then new.linked_entity_id end;
      new.goal_id_is_number:=case when new.linked_entity_type='goals' then new.linked_entity_id_is_number end;
      new.project_id:=case when new.linked_entity_type='projects' then new.linked_entity_id end;
      new.project_id_is_number:=case when new.linked_entity_type='projects' then new.linked_entity_id_is_number end;
      return new;
    end $$;
    create trigger sync_shadow_${suffix} before insert or update on public.architecture_poc_notes_shadow_${suffix}
      for each row execute function public.architecture_poc_sync_${suffix}();
    grant select,insert,update,delete on public.architecture_poc_notes_generated_${suffix},public.architecture_poc_notes_shadow_${suffix},
      public.architecture_poc_tasks_${suffix},public.architecture_poc_goals_${suffix},public.architecture_poc_projects_${suffix} to authenticated,service_role;
    alter table public.architecture_poc_notes_generated_${suffix} enable row level security;
    alter table public.architecture_poc_notes_shadow_${suffix} enable row level security;
    create policy gen_owner_${suffix} on public.architecture_poc_notes_generated_${suffix} for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));
    create policy shadow_owner_${suffix} on public.architecture_poc_notes_shadow_${suffix} for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));`;
}

async function main() {
  const apiUrl = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const databaseUrl = process.env.SUPABASE_DB_URL;
  if (!apiUrl || !anonKey || !serviceKey || !databaseUrl) throw new Error("POC-05 needs local Supabase URL, keys, and database URL from the local test runner.");
  const apiTarget = validateLocalSupabaseApiTarget(apiUrl);
  const databaseTarget = validateDatabaseTestTarget(databaseUrl);
  const db = new Client({ connectionString: databaseUrl, application_name: "ppd-architecture-poc-postgrest" });
  const registry = [];
  let suffix;
  let tablesCreated = false;
  try {
    await db.connect();
    const identity = await verifyPostgresIdentity(db, databaseTarget);
    const cli = JSON.parse(await readFile(resolve(repoRoot, "node_modules/supabase/package.json"), "utf8")).version;
    evidence("runtime", { api: `${apiTarget.host}:${apiTarget.port}`, database: identity.database, server_version_num: identity.server_version_num, server_addr: identity.server_addr, supabase_cli: cli, node: process.version, postgrest: "local Supabase bundled service (version reported by local container logs)" });
    check("local target identity is Supabase on loopback/private local container and PostgreSQL 17", identity.server_version_num >= 170000 && identity.server_version_num < 180000);

    const suffixValue = randomUUID().replaceAll("-", "").slice(0, 8);
    suffix = suffixValue;
    const userAPassword = `${randomUUID()}-Aa9!`;
    const userBPassword = `${randomUUID()}-Aa9!`;
    const userA = await createLoginUser(apiUrl, anonKey, serviceKey, `poc-a-${suffix}@example.invalid`, userAPassword, registry);
    const userB = await createLoginUser(apiUrl, anonKey, serviceKey, `poc-b-${suffix}@example.invalid`, userBPassword, registry);

    const noteId = `poc-note-${suffix}`;
    const now = new Date().toISOString();
    const notePayload = { user_id: userA.id, id: noteId, id_is_number: false, created_at: now, updated_at: now, title: "POC note", content: "before", tags: [], is_pinned: false };
    const inserted = await request(apiUrl, anonKey, userA.token, "/rest/v1/notes", { method: "POST", prefer: "return=representation", body: notePayload });
    check("Notes INSERT returns HTTP 201 and one representation row", inserted.response.status === 201 && Array.isArray(inserted.value) && inserted.value.length === 1, { status: inserted.response.status, body: inserted.value });
    const selected = await request(apiUrl, anonKey, userA.token, rest("notes", { user_id: `eq.${userA.id}`, id: `eq.${noteId}`, id_is_number: "eq.false" }));
    const selectedKeys = Array.isArray(selected.value) && selected.value[0] ? Object.keys(selected.value[0]).sort() : [];
    check("Notes SELECT * returns existing Note columns without generated typed-key additions", selected.response.status === 200 && selectedKeys.includes("linked_entity_type") && selectedKeys.includes("linked_entity_id_is_number") && selectedKeys.includes("content") && !["task_id", "task_id_is_number", "goal_id", "goal_id_is_number", "project_id", "project_id_is_number"].some((key) => selectedKeys.includes(key)), { status: selected.response.status, keys: selectedKeys, postgrest_server_header: selected.server });
    evidence("postgrest_runtime_header", { server: selected.server });
    const hidden = await request(apiUrl, anonKey, userB.token, rest("notes", { user_id: `eq.${userA.id}`, id: `eq.${noteId}` }));
    check("RLS hides User A Note from User B", hidden.response.status === 200 && Array.isArray(hidden.value) && hidden.value.length === 0, { status: hidden.response.status, rows: hidden.value?.length });
    const updated = await request(apiUrl, anonKey, userA.token, rest("notes", { user_id: `eq.${userA.id}`, id: `eq.${noteId}` }), { method: "PATCH", prefer: "return=representation", body: { content: "after", updated_at: new Date(Date.now() + 1000).toISOString() } });
    check("Notes UPDATE returns HTTP 200 and repository fields", updated.response.status === 200 && updated.value?.[0]?.content === "after", { status: updated.response.status, body: updated.value });

    const missingLink = await request(apiUrl, anonKey, userA.token, "/rest/v1/notes", { method: "POST", prefer: "return=representation", body: { ...notePayload, id: `missing-${suffix}`, linked_entity_type: "tasks", linked_entity_id: `missing-${suffix}`, linked_entity_id_is_number: false } });
    check("Notes invalid target retains SQLSTATE 23503 and stable unavailable message", missingLink.response.status >= 400 && expectCode(missingLink, "23503") && /Linked entity is unavailable/.test(missingLink.value?.message ?? ""), { status: missingLink.response.status, code: missingLink.value?.code, message: missingLink.value?.message });
    const baselineNullBypass = await request(apiUrl, anonKey, userA.token, "/rest/v1/notes", { method: "POST", prefer: "return=representation", body: { ...notePayload, id: `null-bypass-${suffix}`, linked_entity_type: null, linked_entity_id: `dangling-${suffix}`, linked_entity_id_is_number: false } });
    evidence("baseline_null_match_simple_bypass", { classification: baselineNullBypass.response.status === 201 ? "FAIL" : "PASS", severity: baselineNullBypass.response.status === 201 ? "HIGH" : "NONE", status: baselineNullBypass.response.status, code: baselineNullBypass.value?.code ?? null, body: baselineNullBypass.value });

    const taskIdA = `poc-task-a-${suffix}`;
    const taskIdB = `poc-task-b-${suffix}`;
    for (const [user, token, id] of [[userA, userA.token, taskIdA], [userB, userB.token, taskIdB]]) {
      const task = await request(apiUrl, anonKey, token, "/rest/v1/tasks", { method: "POST", prefer: "return=representation", body: { user_id: user.id, id, id_is_number: false, created_at: now, updated_at: now, title: "POC task", description: "", status: "todo", priority: "low" } });
      check(`Task fixture ${id} INSERT works under owner RLS`, task.response.status === 201 && task.value?.length === 1, { status: task.response.status, code: task.value?.code });
    }
    const crossUser = await request(apiUrl, anonKey, userA.token, "/rest/v1/notes", { method: "POST", prefer: "return=representation", body: { ...notePayload, id: `cross-${suffix}`, linked_entity_type: "tasks", linked_entity_id: taskIdB, linked_entity_id_is_number: false } });
    check("Cross-user Note target and missing target share SQLSTATE/message", crossUser.response.status >= 400 && expectCode(crossUser, "23503") && crossUser.value?.message === missingLink.value?.message, { status: crossUser.response.status, code: crossUser.value?.code, message: crossUser.value?.message });
    const linkedId = `linked-${suffix}`;
    const linked = await request(apiUrl, anonKey, userA.token, "/rest/v1/notes", { method: "POST", prefer: "return=representation", body: { ...notePayload, id: linkedId, linked_entity_type: "tasks", linked_entity_id: taskIdA, linked_entity_id_is_number: false } });
    const deleteTarget = await request(apiUrl, anonKey, userA.token, rest("tasks", { user_id: `eq.${userA.id}`, id: `eq.${taskIdA}` }), { method: "DELETE", prefer: "return=representation" });
    check("linked Note target DELETE is rejected through real PostgREST", linked.response.status === 201 && deleteTarget.response.status >= 400 && expectCode(deleteTarget, "23503"), { note_status: linked.response.status, target_delete_status: deleteTarget.response.status, code: deleteTarget.value?.code, message: deleteTarget.value?.message });

    const deleted = await request(apiUrl, anonKey, userA.token, rest("notes", { user_id: `eq.${userA.id}`, id: `eq.${noteId}` }), { method: "DELETE", prefer: "return=representation" });
    check("Notes DELETE returns the removed row", deleted.response.status === 200 && deleted.value?.[0]?.id === noteId, { status: deleted.response.status, body: deleted.value });

    const targetTables = ["tasks", "goals", "projects"].map((kind) => `architecture_poc_${kind}_${suffix}`);
    const generatedTable = `architecture_poc_notes_generated_${suffix}`;
    const shadowTable = `architecture_poc_notes_shadow_${suffix}`;
    tablesCreated = true;
    await db.query(tableDdl(suffix));
    await db.query("select pg_notify('pgrst','reload schema')");
    const ready = await waitForTable(apiUrl, serviceKey, generatedTable);
    check("PostgREST schema cache reload exposes the isolated POC table", ready.response.status === 200, { status: ready.response.status, body: ready.value });
    await db.query(`insert into public.${targetTables[0]}(user_id,id,id_is_number) values($1,$2,false)`, [userA.id, "shadow-target"]);

    const generated = await request(apiUrl, anonKey, userA.token, `/rest/v1/${generatedTable}`, { method: "POST", prefer: "return=representation", body: { user_id: userA.id, id: `gen-${suffix}`, id_is_number: false, linked_entity_type: "tasks", linked_entity_id: "shadow-target", linked_entity_id_is_number: false, content: "generated" } });
    const generatedKeys = generated.value?.[0] ? Object.keys(generated.value[0]).sort() : [];
    check("generated typed columns appear in SELECT * and are synchronized", generated.response.status === 201 && generated.value?.[0]?.task_id === "shadow-target" && generated.value?.[0]?.task_id_is_number === false, { status: generated.response.status, keys: generatedKeys, task_id: generated.value?.[0]?.task_id });
    const generatedNullBypass = await request(apiUrl, anonKey, userA.token, `/rest/v1/${generatedTable}`, { method: "POST", prefer: "return=representation", body: { user_id: userA.id, id: `gen-null-${suffix}`, id_is_number: false, linked_entity_type: null, linked_entity_id: "dangling", linked_entity_id_is_number: false } });
    check("generated-column prototype rejects null-type MATCH SIMPLE bypass", generatedNullBypass.response.status >= 400 && expectCode(generatedNullBypass, "23514"), { status: generatedNullBypass.response.status, code: generatedNullBypass.value?.code, message: generatedNullBypass.value?.message });
    const directGenerated = await request(apiUrl, anonKey, userA.token, rest(generatedTable, { user_id: `eq.${userA.id}`, id: `eq.gen-${suffix}` }), { method: "PATCH", prefer: "return=representation", body: { task_id: "forged" } });
    evidence("generated_direct_write_response", { status: directGenerated.response.status, code: directGenerated.value?.code ?? null, message: directGenerated.value?.message ?? null, sqlstate: directGenerated.value?.code ?? null });
    check("PostgREST does not allow direct writes to generated typed key", directGenerated.response.status >= 400, { status: directGenerated.response.status, code: directGenerated.value?.code, message: directGenerated.value?.message });
    const generatedRls = await request(apiUrl, anonKey, userB.token, rest(generatedTable, { user_id: `eq.${userA.id}` }));
    check("RLS isolates generated prototype table", generatedRls.response.status === 200 && generatedRls.value?.length === 0, { status: generatedRls.response.status, rows: generatedRls.value?.length });

    const shadow = await request(apiUrl, anonKey, userA.token, `/rest/v1/${shadowTable}`, { method: "POST", prefer: "return=representation", body: { user_id: userA.id, id: `shadow-${suffix}`, id_is_number: false, linked_entity_type: "tasks", linked_entity_id: "shadow-target", linked_entity_id_is_number: false, content: "shadow", task_id: "forged", task_id_is_number: false } });
    const directShadow = await request(apiUrl, anonKey, userA.token, rest(shadowTable, { user_id: `eq.${userA.id}`, id: `eq.shadow-${suffix}` }), { method: "PATCH", prefer: "return=representation", body: { task_id: "forged-again", task_id_is_number: false } });
    check("ordinary shadow columns accept direct API writes but trigger overwrites them", shadow.response.status === 201 && directShadow.response.status === 200 && directShadow.value?.[0]?.task_id === "shadow-target" && directShadow.value?.[0]?.task_id_is_number === false, { insert_status: shadow.response.status, patch_status: directShadow.response.status, stored: directShadow.value?.[0] });
    const shadowNullBypass = await request(apiUrl, anonKey, userA.token, `/rest/v1/${shadowTable}`, { method: "POST", prefer: "return=representation", body: { user_id: userA.id, id: `shadow-null-${suffix}`, id_is_number: false, linked_entity_type: null, linked_entity_id: "dangling", linked_entity_id_is_number: false } });
    check("ordinary-shadow prototype rejects null-type MATCH SIMPLE bypass", shadowNullBypass.response.status >= 400 && expectCode(shadowNullBypass, "23514"), { status: shadowNullBypass.response.status, code: shadowNullBypass.value?.code, message: shadowNullBypass.value?.message });

    const contentUpdate = await request(apiUrl, anonKey, userA.token, rest(generatedTable, { user_id: `eq.${userA.id}`, id: `eq.gen-${suffix}` }), { method: "PATCH", prefer: "return=representation", body: { content: "content-only" } });
    check("generated Note business-field UPDATE preserves the generated link", contentUpdate.response.status === 200 && contentUpdate.value?.[0]?.task_id === "shadow-target", { status: contentUpdate.response.status, task_id: contentUpdate.value?.[0]?.task_id });
    evidence("select_star_and_contract", { actual_notes_select_star_keys: selectedKeys, generated_prototype_select_star_keys: generatedKeys, repository_contract: "current application repository/export remains LocalStorage-backed; this POC did not change it", generated_columns_visible_to_postgrest: generatedKeys.filter((key) => ["task_id", "task_id_is_number", "goal_id", "goal_id_is_number", "project_id", "project_id_is_number"].includes(key)) });
    const repositorySource = await readFile(resolve(repoRoot, "js/core/repository.js"), "utf8");
    const exportSource = await readFile(resolve(repoRoot, "js/core/export.js"), "utf8");
    const readmeSource = await readFile(resolve(repoRoot, "README.md"), "utf8");
    const repositoryContract = {
      backed_by_local_provider: /createRepository\(provider = localProvider/.test(repositorySource),
      json_export_reads_repository: /repository\.getAll\(/.test(exportSource),
      json_import_documented_as_absent: /chưa có chức năng nhập JSON/i.test(readmeSource),
      source_review_is_static_not_runtime: true,
    };
    evidence("application_repository_contract_review", repositoryContract);
    check("current LocalStorage repository/export contract is unchanged by DB-only POC", repositoryContract.backed_by_local_provider && repositoryContract.json_export_reads_repository && repositoryContract.json_import_documented_as_absent, repositoryContract);
  } finally {
    if (tablesCreated) {
      try {
        await db.query(`drop table if exists public.architecture_poc_notes_generated_${suffix} cascade;
          drop table if exists public.architecture_poc_notes_shadow_${suffix} cascade;
          drop table if exists public.architecture_poc_tasks_${suffix} cascade;
          drop table if exists public.architecture_poc_goals_${suffix} cascade;
          drop table if exists public.architecture_poc_projects_${suffix} cascade;
          drop function if exists public.architecture_poc_sync_${suffix}() cascade;
          select pg_notify('pgrst','reload schema')`);
        const residue = await db.query("select count(*)::integer as count from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname=any($1::text[])", [[
          `architecture_poc_notes_generated_${suffix}`, `architecture_poc_notes_shadow_${suffix}`,
          `architecture_poc_tasks_${suffix}`, `architecture_poc_goals_${suffix}`, `architecture_poc_projects_${suffix}`,
        ]]);
        const cleanupOk = residue.rows[0].count === 0;
        evidence("prototype_tables_cleanup", { suffix, exit_code: cleanupOk ? 0 : 1, remaining: residue.rows[0].count });
        if (!cleanupOk) failures.push("temporary PostgREST prototype tables remain");
      } catch (error) {
        failures.push("temporary PostgREST prototype table cleanup failed");
        evidence("prototype_tables_cleanup", { suffix, exit_code: 1, message: error.message });
      }
    }
    const cleanup = await cleanupRegisteredAuthUsers(registry, async (id) => {
      const deleted = await request(apiUrl, serviceKey, serviceKey, `/auth/v1/admin/users/${id}`, { method: "DELETE" });
      if (deleted.response.status !== 200 && deleted.response.status !== 204) throw new Error(`Auth cleanup returned HTTP ${deleted.response.status}.`);
    });
    evidence("auth_fixture_cleanup", { deleted_count: cleanup.deleted.length, failure_count: cleanup.failures.length });
    if (cleanup.failures.length) failures.push("temporary Auth users were not all deleted");
    await db.end().catch((error) => {
      failures.push("PostgREST POC database connection cleanup failed");
      evidence("database_connection_cleanup", { exit_code: 1, message: error.message });
    });
  }
  evidence("summary", { status: failures.length ? "FAIL" : "PASS", assertions, fail_count: failures.length, failures });
  if (failures.length) process.exitCode = 1;
}

main().catch((error) => {
  evidence("fatal", { status: "INCONCLUSIVE", message: error.message });
  console.error(`FAIL: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
