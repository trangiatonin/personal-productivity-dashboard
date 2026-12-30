import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { cleanupRegisteredAuthUsers, createAndRegisterAuthUser, createAuthFixtureRegistry, paginateAuthAdminUsers } from "./auth-fixtures.mjs";
import { NOTE_LINK_CASES, SUPPORTED_NOTE_LINK_TYPES } from "./note-link-contracts.mjs";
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
const baselineFindings = [];
let assertions = 0;

function evidence(event, detail = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), poc: "POC-05", event, ...detail });
  console.log(`POC_EVIDENCE ${line}`);
  if (evidencePath) appendFileSync(evidencePath, `${line}\n`, { mode: 0o600 });
}

function check(label, condition, detail = {}) {
  const status = condition ? "PASS" : "FAIL";
  assertions += 1;
  const { status: responseStatus, ...attributes } = detail;
  evidence("assertion", {
    ...attributes,
    assertion_id: label,
    label,
    ...(responseStatus === undefined ? {} : { response_status: responseStatus }),
    status,
    assertion_status: status,
  });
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
  const createdUser = await createAndRegisterAuthUser({
    registry,
    email,
    create: async () => {
      const created = await request(baseUrl, serviceKey, serviceKey, "/auth/v1/admin/users", {
        method: "POST", body: { email, password, email_confirm: true },
      });
      if (created.response.status !== 200) throw new Error(`Local Auth fixture creation returned HTTP ${created.response.status}.`);
      const user = created.value?.user ?? created.value;
      if (!user?.id) throw new Error("Local Auth fixture creation response did not include a user ID.");
      return { id: user.id, email: user.email ?? email };
    },
    reconcile: async ({ email: exactEmail }) => {
      const users = await paginateAuthAdminUsers(async (page, perPage) => {
        const list = await request(baseUrl, serviceKey, serviceKey, `/auth/v1/admin/users?page=${page}&perPage=${perPage}`);
        if (list.response.status !== 200) throw new Error(`Current-run Auth reconciliation returned HTTP ${list.response.status}.`);
        return list.value;
      });
      return users.filter((user) => user.email === exactEmail);
    },
    login: async () => {
      const login = await request(baseUrl, anonKey, null, "/auth/v1/token?grant_type=password", { method: "POST", body: { email, password } });
      if (login.response.status !== 200 || !login.value?.access_token) throw new Error(`Local Auth login returned HTTP ${login.response.status}.`);
      return login.value;
    },
  });
  return { id: createdUser.id, token: createdUser.token, email };
}

async function authUsersForMarker(baseUrl, serviceKey, marker) {
  const users = await paginateAuthAdminUsers(async (page, perPage) => {
    const response = await request(baseUrl, serviceKey, serviceKey, `/auth/v1/admin/users?page=${page}&perPage=${perPage}`);
    if (response.response.status !== 200) throw new Error(`Auth fixture inventory returned HTTP ${response.response.status}.`);
    return response.value;
  });
  return users.filter((user) => typeof user.email === "string" && user.email.startsWith(`${marker}-`));
}

async function fixtureCollections(db, userId) {
  const tables = ["tasks", "habits", "goals", "notes", "finance", "projects"];
  const select = tables.map((table) => `(select count(*)::integer from public.${table} where user_id=$1) as ${table}`).join(",");
  const result = await db.query(`select ${select}`, [userId]);
  return result.rows[0];
}

async function verifyAuthFixtureDeleted(baseUrl, serviceKey, db, userId) {
  const auth = await request(baseUrl, serviceKey, serviceKey, `/auth/v1/admin/users/${userId}`);
  const collectionCounts = await fixtureCollections(db, userId);
  return auth.response.status === 404 && Object.values(collectionCounts).every((count) => Number(count) === 0);
}

function recordBaselineFinding(id, acceptedInvalid, details) {
  const item = {
    id,
    status: acceptedInvalid ? "FAIL" : "PASS",
    expected: "Malformed and dangling Note links are rejected; rejected writes do not persist.",
    actual: acceptedInvalid ? "At least one invalid Note reference was accepted and committed." : "All observed invalid Note references were rejected.",
    ...details,
  };
  baselineFindings.push(item);
  evidence("baseline_finding", item);
  return item;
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

async function runNoteNullMatrix({ apiUrl, anonKey, user, suffix, targetIds, db }) {
  const cases = NOTE_LINK_CASES.map((item) => ({
    ...item,
    id: item.type === "tasks" && item.id !== null ? (item.flag === true ? "42" : targetIds.tasks) : item.id,
  }));
  const results = [];
  for (const caseItem of cases) {
    const noteId = `null-insert-${suffix}-${results.length}`;
    const response = await request(apiUrl, anonKey, user.token, "/rest/v1/notes", {
      method: "POST",
      prefer: "return=representation",
      body: {
        user_id: user.id, id: noteId, id_is_number: false,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        title: "matrix", content: "", tags: [], is_pinned: false,
        linked_entity_type: caseItem.type, linked_entity_id: caseItem.id, linked_entity_id_is_number: caseItem.flag,
      },
    });
    const persisted = await db.query("select linked_entity_type,linked_entity_id,linked_entity_id_is_number from public.notes where user_id=$1 and id=$2 and id_is_number=false", [user.id, noteId]);
    const accepted = response.response.status === 201;
    const postcondition = accepted
      ? persisted.rowCount === 1
        && persisted.rows[0].linked_entity_type === caseItem.type
        && persisted.rows[0].linked_entity_id === caseItem.id
        && persisted.rows[0].linked_entity_id_is_number === caseItem.flag
      : persisted.rowCount === 0;
    results.push({
      operation: "INSERT", case: caseItem.name, expected: caseItem.valid ? "accepted" : "rejected",
      actual: accepted ? "accepted" : "rejected", http_status: response.response.status,
      sqlstate: response.value?.code ?? null, persisted_row_count: persisted.rowCount, persisted_state: persisted.rows[0] ?? null, postcondition,
      linked_entity_type: caseItem.type, linked_entity_id: caseItem.id, linked_entity_id_is_number: caseItem.flag,
    });
    if (accepted && !caseItem.valid) await db.query("delete from public.notes where user_id=$1 and id=$2 and id_is_number=false", [user.id, noteId]);
  }

  const updateId = `null-update-${suffix}`;
  await db.query(`insert into public.notes(user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned,linked_entity_type,linked_entity_id,linked_entity_id_is_number)
    values($1,$2,false,now(),now(),'matrix','','[]'::jsonb,false,'tasks',$3,false)`, [user.id, updateId, targetIds.tasks]);
  for (const caseItem of cases) {
    await db.query("update public.notes set linked_entity_type='tasks',linked_entity_id=$1,linked_entity_id_is_number=false where user_id=$2 and id=$3 and id_is_number=false", [targetIds.tasks, user.id, updateId]);
    const response = await request(apiUrl, anonKey, user.token, rest("notes", { user_id: `eq.${user.id}`, id: `eq.${updateId}`, id_is_number: "eq.false" }), {
      method: "PATCH", prefer: "return=representation",
      body: { linked_entity_type: caseItem.type, linked_entity_id: caseItem.id, linked_entity_id_is_number: caseItem.flag },
    });
    const persisted = await db.query("select linked_entity_type,linked_entity_id,linked_entity_id_is_number from public.notes where user_id=$1 and id=$2 and id_is_number=false", [user.id, updateId]);
    const accepted = response.response.status === 200 && Array.isArray(response.value) && response.value.length === 1;
    const expectedState = accepted
      ? { linked_entity_type: caseItem.type, linked_entity_id: caseItem.id, linked_entity_id_is_number: caseItem.flag }
      : { linked_entity_type: "tasks", linked_entity_id: targetIds.tasks, linked_entity_id_is_number: false };
    const postcondition = persisted.rowCount === 1 && Object.entries(expectedState).every(([key, value]) => persisted.rows[0][key] === value);
    results.push({
      operation: "UPDATE", case: caseItem.name, expected: caseItem.valid ? "accepted" : "rejected",
      actual: accepted ? "accepted" : "rejected", http_status: response.response.status,
      sqlstate: response.value?.code ?? null, persisted_state: persisted.rows[0], postcondition,
      linked_entity_type: caseItem.type, linked_entity_id: caseItem.id, linked_entity_id_is_number: caseItem.flag,
    });
  }
  await db.query("delete from public.notes where user_id=$1 and id=$2 and id_is_number=false", [user.id, updateId]);
  const invalidAccepted = results.filter((item) => item.expected === "rejected" && item.actual === "accepted");
  const complete = results.length === 18 && results.every((item) => item.postcondition);
  const summary = {
    coverage_scope: "public.notes",
    expected_case_count: 18,
    observed_case_count: results.length,
    accepted_invalid_count: invalidAccepted.length,
    invalid_cases_accepted: invalidAccepted.map((item) => `${item.operation}: ${item.case}`),
    postconditions_verified: complete,
    results,
  };
  evidence("baseline_null_matrix_result", summary);
  recordBaselineFinding("DB-02/CF-01", invalidAccepted.length > 0, summary);
  check("real PostgREST public.notes INSERT/UPDATE retained all eight NULL tuples, added numeric flag true, and verified stored state", complete, summary);
  return summary;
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
  const registry = createAuthFixtureRegistry(`ppd-poc-${randomUUID()}`);
  let suffix;
  let tablesCreated = false;
  let runtimeComplete = false;
  let cleanupStatus = "NOT RUN";
  let executionFailure;
  const cleanupErrors = [];
  let authCleanupFailures = [];
  try {
    await db.connect();
    const identity = await verifyPostgresIdentity(db, databaseTarget);
    const cli = JSON.parse(await readFile(resolve(repoRoot, "node_modules/supabase/package.json"), "utf8")).version;
    evidence("runtime", { api: `${apiTarget.host}:${apiTarget.port}`, database: identity.database, server_version_num: identity.server_version_num, server_addr: identity.server_addr, supabase_cli: cli, node: process.version, postgrest: "local Supabase bundled service (version reported by local container logs)" });
    check("local target identity is Supabase on loopback/private local container and PostgreSQL 17", identity.server_version_num >= 170000 && identity.server_version_num < 180000);

    const suffixValue = registry.runMarker.replaceAll("-", "").slice(-8);
    suffix = suffixValue;
    const usersBefore = await authUsersForMarker(apiUrl, serviceKey, registry.runMarker);
    evidence("auth_fixture_inventory_before", { run_marker: registry.runMarker, user_ids: usersBefore.map((user) => user.id), count: usersBefore.length });
    check("unique Auth run marker has no pre-existing fixture users", usersBefore.length === 0, { marker: registry.runMarker, count: usersBefore.length });
    const userAPassword = `${randomUUID()}-Aa9!`;
    const userBPassword = `${randomUUID()}-Aa9!`;
    const userA = await createLoginUser(apiUrl, anonKey, serviceKey, `${registry.runMarker}-a@example.invalid`, userAPassword, registry);
    const userB = await createLoginUser(apiUrl, anonKey, serviceKey, `${registry.runMarker}-b@example.invalid`, userBPassword, registry);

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
    const missingLinkState = await db.query("select count(*)::integer as count from public.notes where user_id=$1 and id=$2 and id_is_number=false", [userA.id, `missing-${suffix}`]);
    check("Notes missing target returns HTTP 409 / SQLSTATE 23503 and stores no row", missingLink.response.status === 409 && expectCode(missingLink, "23503") && Number(missingLinkState.rows[0].count) === 0 && /Linked entity is unavailable/.test(missingLink.value?.message ?? ""), { status: missingLink.response.status, code: missingLink.value?.code, persisted_row_count: missingLinkState.rows[0].count, message: missingLink.value?.message });
    const taskIdA = `poc-task-a-${suffix}`;
    const taskIdB = `poc-task-b-${suffix}`;
    for (const [user, token, id] of [[userA, userA.token, taskIdA], [userB, userB.token, taskIdB]]) {
      const task = await request(apiUrl, anonKey, token, "/rest/v1/tasks", { method: "POST", prefer: "return=representation", body: { user_id: user.id, id, id_is_number: false, created_at: now, updated_at: now, title: "POC task", description: "", status: "todo", priority: "low" } });
      check(`Task fixture ${id} INSERT works under owner RLS`, task.response.status === 201 && task.value?.length === 1, { status: task.response.status, code: task.value?.code });
    }
    const targetIds = { tasks: taskIdA };
    for (const type of SUPPORTED_NOTE_LINK_TYPES.slice(1)) {
      const id = `poc-${type}-a-${suffix}`;
      const payload = type === "goals"
        ? { user_id: userA.id, id, id_is_number: false, created_at: now, updated_at: now, title: "POC goal", description: "", status: "active" }
        : { user_id: userA.id, id, id_is_number: false, created_at: now, updated_at: now, name: "POC project", description: "", status: "active" };
      const target = await request(apiUrl, anonKey, userA.token, `/rest/v1/${type}`, { method: "POST", prefer: "return=representation", body: payload });
      check(`${type} target fixture INSERT works under owner RLS`, target.response.status === 201 && target.value?.length === 1, { status: target.response.status, code: target.value?.code });
      targetIds[type] = id;
    }
    for (const numeric of [true, false]) {
      const typed = await request(apiUrl, anonKey, userA.token, "/rest/v1/tasks", {
        method: "POST", prefer: "return=representation",
        body: { user_id: userA.id, id: "42", id_is_number: numeric, created_at: now, updated_at: now, title: "Typed identity", description: "", status: "todo", priority: "low" },
      });
      check(`numeric/string task identity fixture ${numeric} INSERT works`, typed.response.status === 201 && typed.value?.length === 1, { status: typed.response.status, code: typed.value?.code });
    }
    const noncanonical = await request(apiUrl, anonKey, userA.token, "/rest/v1/tasks", {
      method: "POST", prefer: "return=representation",
      body: { user_id: userA.id, id: "1.0", id_is_number: true, created_at: now, updated_at: now, title: "Invalid canonical ID", description: "", status: "todo", priority: "low" },
    });
    const noncanonicalState = await db.query("select count(*)::integer as count from public.tasks where user_id=$1 and id='1.0' and id_is_number=true", [userA.id]);
    check("numeric typed task ID rejects noncanonical 1.0 with SQLSTATE 23514 and stores no row", noncanonical.response.status === 400 && expectCode(noncanonical, "23514") && Number(noncanonicalState.rows[0].count) === 0, { http_status: noncanonical.response.status, sqlstate: noncanonical.value?.code, persisted_row_count: noncanonicalState.rows[0].count });
    const nullMatrix = await runNoteNullMatrix({ apiUrl, anonKey, user: userA, suffix, targetIds, db });
    const transitionedId = `transition-${suffix}`;
    const transitionInsert = await request(apiUrl, anonKey, userA.token, "/rest/v1/notes", {
      method: "POST", prefer: "return=representation",
      body: { ...notePayload, id: transitionedId, linked_entity_type: "tasks", linked_entity_id: targetIds.tasks, linked_entity_id_is_number: false },
    });
    const transitionStatuses = [transitionInsert.response.status];
    for (const type of SUPPORTED_NOTE_LINK_TYPES.slice(1)) {
      const transition = await request(apiUrl, anonKey, userA.token, rest("notes", { user_id: `eq.${userA.id}`, id: `eq.${transitionedId}` }), {
        method: "PATCH", prefer: "return=representation",
        body: { linked_entity_type: type, linked_entity_id: targetIds[type], linked_entity_id_is_number: false },
      });
      transitionStatuses.push(transition.response.status);
    }
    const unlink = await request(apiUrl, anonKey, userA.token, rest("notes", { user_id: `eq.${userA.id}`, id: `eq.${transitionedId}` }), {
      method: "PATCH", prefer: "return=representation",
      body: { linked_entity_type: null, linked_entity_id: null, linked_entity_id_is_number: null },
    });
    transitionStatuses.push(unlink.response.status);
    const relink = await request(apiUrl, anonKey, userA.token, rest("notes", { user_id: `eq.${userA.id}`, id: `eq.${transitionedId}` }), {
      method: "PATCH", prefer: "return=representation",
      body: { linked_entity_type: "tasks", linked_entity_id: "42", linked_entity_id_is_number: true },
    });
    transitionStatuses.push(relink.response.status);
    check("Note link transitions tasks -> goals -> projects -> NULL -> numeric task preserve typed identities", transitionStatuses[0] === 201 && transitionStatuses.slice(1).every((status) => status === 200), { statuses: transitionStatuses, null_matrix_cases: nullMatrix.observed_case_count });
    const crossUser = await request(apiUrl, anonKey, userA.token, "/rest/v1/notes", { method: "POST", prefer: "return=representation", body: { ...notePayload, id: `cross-${suffix}`, linked_entity_type: "tasks", linked_entity_id: taskIdB, linked_entity_id_is_number: false } });
    const crossUserState = await db.query("select count(*)::integer as count from public.notes where user_id=$1 and id=$2 and id_is_number=false", [userA.id, `cross-${suffix}`]);
    check("Cross-user Note target returns HTTP 409 / SQLSTATE 23503 and stores no row", crossUser.response.status === 409 && expectCode(crossUser, "23503") && Number(crossUserState.rows[0].count) === 0, { status: crossUser.response.status, code: crossUser.value?.code, persisted_row_count: crossUserState.rows[0].count, message: crossUser.value?.message });
    const linkedId = `linked-${suffix}`;
    const linked = await request(apiUrl, anonKey, userA.token, "/rest/v1/notes", { method: "POST", prefer: "return=representation", body: { ...notePayload, id: linkedId, linked_entity_type: "tasks", linked_entity_id: taskIdA, linked_entity_id_is_number: false } });
    const deleteTarget = await request(apiUrl, anonKey, userA.token, rest("tasks", { user_id: `eq.${userA.id}`, id: `eq.${taskIdA}` }), { method: "DELETE", prefer: "return=representation" });
    const linkedState = await db.query("select (select count(*)::integer from public.tasks where user_id=$1 and id=$2 and id_is_number=false) as target_count,(select count(*)::integer from public.notes where user_id=$1 and id=$3 and id_is_number=false) as note_count", [userA.id, taskIdA, linkedId]);
    check("linked Note target DELETE returns HTTP 409 / SQLSTATE 23503 and preserves both rows", linked.response.status === 201 && deleteTarget.response.status === 409 && expectCode(deleteTarget, "23503") && linkedState.rows[0].target_count === 1 && linkedState.rows[0].note_count === 1, { note_status: linked.response.status, target_delete_status: deleteTarget.response.status, code: deleteTarget.value?.code, persisted_state: linkedState.rows[0], message: deleteTarget.value?.message });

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
    const ownerReady = await request(apiUrl, anonKey, userA.token, rest(generatedTable, { user_id: `eq.${userA.id}` }, "id"));
    check("Authenticated owner confirms the reloaded prototype schema cache", ownerReady.response.status === 200 && Array.isArray(ownerReady.value), { status: ownerReady.response.status, body: ownerReady.value });
    await db.query(`insert into public.${targetTables[0]}(user_id,id,id_is_number) values($1,$2,false)`, [userA.id, "shadow-target"]);
    await db.query(`insert into public.${targetTables[0]}(user_id,id,id_is_number) values($1,$2,false)`, [userB.id, "cross-target"]);

    const generated = await request(apiUrl, anonKey, userA.token, `/rest/v1/${generatedTable}`, { method: "POST", prefer: "return=representation", body: { user_id: userA.id, id: `gen-${suffix}`, id_is_number: false, linked_entity_type: "tasks", linked_entity_id: "shadow-target", linked_entity_id_is_number: false, content: "generated" } });
    const generatedKeys = generated.value?.[0] ? Object.keys(generated.value[0]).sort() : [];
    const generatedKeysExpected = ["task_id", "task_id_is_number", "goal_id", "goal_id_is_number", "project_id", "project_id_is_number"];
    check("generated typed columns appear in raw SELECT * and are synchronized", generated.response.status === 201 && generatedKeysExpected.every((key) => generatedKeys.includes(key)) && generated.value?.[0]?.task_id === "shadow-target" && generated.value?.[0]?.task_id_is_number === false, { status: generated.response.status, keys: generatedKeys, task_id: generated.value?.[0]?.task_id });
    const generatedNullBypass = await request(apiUrl, anonKey, userA.token, `/rest/v1/${generatedTable}`, { method: "POST", prefer: "return=representation", body: { user_id: userA.id, id: `gen-null-${suffix}`, id_is_number: false, linked_entity_type: null, linked_entity_id: "dangling", linked_entity_id_is_number: false } });
    const generatedNullBypassState = await db.query(`select count(*)::integer as count from public.${generatedTable} where user_id=$1 and id=$2 and id_is_number=false`, [userA.id, `gen-null-${suffix}`]);
    check("generated-column prototype rejects null-type MATCH SIMPLE bypass and persists no row", generatedNullBypass.response.status >= 400 && expectCode(generatedNullBypass, "23514") && Number(generatedNullBypassState.rows[0].count) === 0, { status: generatedNullBypass.response.status, code: generatedNullBypass.value?.code, persisted_row_count: generatedNullBypassState.rows[0].count, message: generatedNullBypass.value?.message, coverage_scope: `public.${generatedTable}` });
    const directGenerated = await request(apiUrl, anonKey, userA.token, rest(generatedTable, { user_id: `eq.${userA.id}`, id: `eq.gen-${suffix}` }), { method: "PATCH", prefer: "return=representation", body: { task_id: "forged" } });
    evidence("generated_direct_write_response", { status: directGenerated.response.status, code: directGenerated.value?.code ?? null, message: directGenerated.value?.message ?? null, sqlstate: directGenerated.value?.code ?? null });
    const directGeneratedState = await db.query(`select task_id,task_id_is_number from public.${generatedTable} where user_id=$1 and id=$2 and id_is_number=false`, [userA.id, `gen-${suffix}`]);
    check("Direct generated-column writes return HTTP 400 / SQLSTATE 428C9 and preserve stored typed key", directGenerated.response.status === 400 && expectCode(directGenerated, "428C9") && directGeneratedState.rows[0]?.task_id === "shadow-target" && directGeneratedState.rows[0]?.task_id_is_number === false, { status: directGenerated.response.status, code: directGenerated.value?.code, stored: directGeneratedState.rows[0], message: directGenerated.value?.message });
    const crossGenerated = await request(apiUrl, anonKey, userA.token, `/rest/v1/${generatedTable}`, {
      method: "POST", prefer: "return=representation",
      body: { user_id: userA.id, id: `gen-cross-${suffix}`, id_is_number: false, linked_entity_type: "tasks", linked_entity_id: "cross-target", linked_entity_id_is_number: false, content: "cross owner" },
    });
    const crossGeneratedState = await db.query(`select count(*)::integer as count from public.${generatedTable} where user_id=$1 and id=$2 and id_is_number=false`, [userA.id, `gen-cross-${suffix}`]);
    check("Generated composite FK rejects cross-user target with HTTP 409 / SQLSTATE 23503 and no row", crossGenerated.response.status === 409 && expectCode(crossGenerated, "23503") && Number(crossGeneratedState.rows[0].count) === 0, { status: crossGenerated.response.status, code: crossGenerated.value?.code, persisted_row_count: crossGeneratedState.rows[0].count });
    const generatedDelete = await request(apiUrl, anonKey, userA.token, rest(targetTables[0], { user_id: `eq.${userA.id}`, id: "eq.shadow-target", id_is_number: "eq.false" }), { method: "DELETE", prefer: "return=representation" });
    const generatedDeleteState = await db.query(`select (select count(*)::integer from public.${targetTables[0]} where user_id=$1 and id='shadow-target' and id_is_number=false) as target_count,(select count(*)::integer from public.${generatedTable} where user_id=$1 and id='gen-${suffix}' and id_is_number=false) as note_count`, [userA.id]);
    check("Generated composite FK RESTRICT rejects target DELETE with HTTP 409 / SQLSTATE 23503 and preserves rows", generatedDelete.response.status === 409 && expectCode(generatedDelete, "23503") && generatedDeleteState.rows[0].target_count === 1 && generatedDeleteState.rows[0].note_count === 1, { status: generatedDelete.response.status, code: generatedDelete.value?.code, state: generatedDeleteState.rows[0] });
    const generatedRls = await request(apiUrl, anonKey, userB.token, rest(generatedTable, { user_id: `eq.${userA.id}` }));
    check("RLS isolates generated prototype table", generatedRls.response.status === 200 && generatedRls.value?.length === 0, { status: generatedRls.response.status, rows: generatedRls.value?.length });

    const shadow = await request(apiUrl, anonKey, userA.token, `/rest/v1/${shadowTable}`, { method: "POST", prefer: "return=representation", body: { user_id: userA.id, id: `shadow-${suffix}`, id_is_number: false, linked_entity_type: "tasks", linked_entity_id: "shadow-target", linked_entity_id_is_number: false, content: "shadow", task_id: "forged", task_id_is_number: false } });
    const directShadow = await request(apiUrl, anonKey, userA.token, rest(shadowTable, { user_id: `eq.${userA.id}`, id: `eq.shadow-${suffix}` }), { method: "PATCH", prefer: "return=representation", body: { task_id: "forged-again", task_id_is_number: false } });
    check("ordinary shadow columns accept direct API writes but trigger overwrites them", shadow.response.status === 201 && directShadow.response.status === 200 && directShadow.value?.[0]?.task_id === "shadow-target" && directShadow.value?.[0]?.task_id_is_number === false, { insert_status: shadow.response.status, patch_status: directShadow.response.status, stored: directShadow.value?.[0] });
    const shadowNullBypass = await request(apiUrl, anonKey, userA.token, `/rest/v1/${shadowTable}`, { method: "POST", prefer: "return=representation", body: { user_id: userA.id, id: `shadow-null-${suffix}`, id_is_number: false, linked_entity_type: null, linked_entity_id: "dangling", linked_entity_id_is_number: false } });
    const shadowNullBypassState = await db.query(`select count(*)::integer as count from public.${shadowTable} where user_id=$1 and id=$2 and id_is_number=false`, [userA.id, `shadow-null-${suffix}`]);
    check("ordinary-shadow prototype rejects null-type MATCH SIMPLE bypass and persists no row", shadowNullBypass.response.status >= 400 && expectCode(shadowNullBypass, "23514") && Number(shadowNullBypassState.rows[0].count) === 0, { status: shadowNullBypass.response.status, code: shadowNullBypass.value?.code, persisted_row_count: shadowNullBypassState.rows[0].count, message: shadowNullBypass.value?.message, coverage_scope: `public.${shadowTable}` });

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
    runtimeComplete = true;
  } catch (error) {
    executionFailure = error;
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
        evidence("prototype_tables_cleanup", { suffix, exit_code: cleanupOk ? 0 : 1, remaining: residue.rows[0].count, status: cleanupOk ? "PASS" : "FAIL" });
        if (!cleanupOk) failures.push("temporary PostgREST prototype tables remain");
      } catch (error) {
        cleanupErrors.push(error);
        failures.push("temporary PostgREST prototype table cleanup failed");
        evidence("prototype_tables_cleanup", { suffix, exit_code: 1, status: "FAIL", message: error.message });
      }
    }
    let cleanup = { deleted: [], failures: [], remaining: registry.users.filter((fixture) => fixture.status !== "verified_deleted").map((fixture) => fixture.id) };
    let usersAfter = [];
    let collectionInventory = [];
    try {
      cleanup = await cleanupRegisteredAuthUsers(registry, async (id) => {
        const deleted = await request(apiUrl, serviceKey, serviceKey, `/auth/v1/admin/users/${id}`, { method: "DELETE" });
        if (deleted.response.status !== 200 && deleted.response.status !== 204 && deleted.response.status !== 404) throw new Error(`Auth cleanup returned HTTP ${deleted.response.status}.`);
      }, (id) => verifyAuthFixtureDeleted(apiUrl, serviceKey, db, id));
      authCleanupFailures = cleanup.failures.map((item) => item.error);
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      usersAfter = await authUsersForMarker(apiUrl, serviceKey, registry.runMarker);
      collectionInventory = await Promise.all(registry.users.map(async (fixture) => ({ id: fixture.id, ...(await fixtureCollections(db, fixture.id)) })));
    } catch (error) {
      cleanupErrors.push(error);
    }
    const tablesClean = !tablesCreated || failures.every((failure) => !failure.includes("temporary PostgREST prototype tables"));
    const authClean = cleanupErrors.length === 0 && cleanup.failures.length === 0 && cleanup.remaining.length === 0 && usersAfter.length === 0
      && collectionInventory.length === registry.users.length
      && collectionInventory.every((item) => Object.entries(item).filter(([key]) => key !== "id").every(([, count]) => Number(count) === 0));
    cleanupStatus = tablesClean && authClean ? "PASS" : "FAIL";
    evidence("auth_fixture_cleanup", {
      run_marker: registry.runMarker,
      created_count: registry.users.length,
      deleted_count: cleanup.deleted.length,
      remaining_ids: cleanup.remaining,
      failure_count: cleanup.failures.length + cleanupErrors.length,
      marker_inventory_after_count: usersAfter.length,
      collection_inventory: collectionInventory,
      status: authClean ? "PASS" : "FAIL",
    });
    if (!authClean) failures.push("temporary Auth fixture cleanup was not verified");
    if (cleanup.failures.length || cleanupErrors.length) failures.push("temporary Auth users were not all deleted or inventoried");
    try {
      await db.end();
    } catch (error) {
      cleanupStatus = "FAIL";
      cleanupErrors.push(error);
      failures.push("PostgREST POC database connection cleanup failed");
      evidence("database_connection_cleanup", { exit_code: 1, message: error.message });
    }
  }
  if (executionFailure && (cleanupErrors.length || authCleanupFailures.length)) {
    throw new AggregateError([executionFailure, ...cleanupErrors, ...authCleanupFailures], "PostgREST POC execution and cleanup both failed.");
  }
  if (executionFailure) throw executionFailure;
  if (cleanupErrors.length || authCleanupFailures.length) throw new AggregateError([...cleanupErrors, ...authCleanupFailures], "PostgREST POC cleanup failed.");
  const baselineStatus = baselineFindings.some((item) => item.status === "FAIL") ? "FAIL" : baselineFindings.length ? "PASS" : "INCONCLUSIVE";
  const candidateStatus = failures.length ? "FAIL" : assertions ? "PASS" : "NOT RUN";
  const harnessStatus = cleanupStatus === "FAIL" ? "FAIL" : runtimeComplete && cleanupStatus === "PASS" ? "PASS" : "INCONCLUSIVE";
  const databaseGate = baselineStatus === "FAIL" || candidateStatus === "FAIL" || harnessStatus !== "PASS" ? "FAIL" : "PASS";
  evidence("summary", {
    suite: "architecture-poc-postgrest",
    terminal: true,
    status: databaseGate,
    baseline_invariant_status: baselineStatus,
    candidate_prototype_status: candidateStatus,
    harness_execution_status: harnessStatus,
    database_quality_gate: databaseGate,
    assertions,
    assertion_count: assertions,
    assertion_pass_count: assertions - failures.length,
    assertion_fail_count: failures.length,
    fail_count: failures.length,
    failures,
    baseline_findings: baselineFindings,
    cleanup_status: cleanupStatus,
    runtime_complete: runtimeComplete,
  });
  if (databaseGate !== "PASS") process.exitCode = 1;
}

main().catch((error) => {
  evidence("fatal", { status: "INCONCLUSIVE", message: error.message });
  console.error(`FAIL: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
