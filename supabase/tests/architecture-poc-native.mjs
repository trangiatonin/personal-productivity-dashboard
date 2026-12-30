import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { validateNativePostgresAdminTarget, verifyPostgresIdentity } from "./database-safety.mjs";
import { classifyTransactionEnd } from "./transaction-outcome.mjs";
import { analyzeTaskGraph } from "./task-graph-oracle.mjs";
import { NOTE_LINK_CASES, SUPPORTED_NOTE_LINK_TYPES } from "./note-link-contracts.mjs";

const { Client } = pg;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const migrationsDir = resolve(repoRoot, "supabase/migrations");
const passed = [];
const failed = [];
const unrun = [];
const baselineFindings = [];
const evidencePath = process.env.PPD_POC_EVIDENCE_LOG;
let scratchConnectionString;

function evidence(poc, event, details = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), poc, event, ...details });
  console.log(`POC_EVIDENCE ${line}`);
  if (evidencePath) appendFileSync(evidencePath, `${line}\n`, { mode: 0o600 });
}

function check(poc, label, condition, details = {}) {
  const status = condition ? "PASS" : "FAIL";
  const { status: responseStatus, ...attributes } = details;
  evidence(poc, "assertion", {
    ...attributes,
    assertion_id: label,
    label,
    ...(responseStatus === undefined ? {} : { response_status: responseStatus }),
    status,
    assertion_status: status,
  });
  (condition ? passed : failed).push(`${poc}: ${label}`);
  return condition;
}

async function outcome(client, sql, params = []) {
  try {
    const result = await client.query(sql, params);
    return { ok: true, rows: result.rows, rowCount: result.rowCount, commandTag: result.command ?? null, sqlstate: null };
  } catch (error) {
    return { ok: false, rows: [], rowCount: null, commandTag: null, sqlstate: error.code ?? null, message: error.message };
  }
}

function baselineFinding(id, reproduced, expected, actual, details = {}) {
  const status = reproduced ? "FAIL" : "PASS";
  const item = { id, status, expected, actual, ...details };
  baselineFindings.push(item);
  evidence(id, "baseline_finding", item);
  return item;
}

function nativeTarget(value) {
  const target = validateNativePostgresAdminTarget(value);
  return { ...target, port: Number(target.port), user: decodeURIComponent(target.url.username || "postgres") };
}

function namedClient(applicationName) {
  const client = new Client({ connectionString: scratchConnectionString, application_name: applicationName, options: "-c statement_timeout=15000 -c deadlock_timeout=1000" });
  client.application_name = applicationName;
  return client;
}

function psql(env, target, database, file) {
  return new Promise((resolvePromise, rejectPromise) => {
    const childEnv = { ...env };
    if (target.url.password) childEnv.PGPASSWORD = decodeURIComponent(target.url.password);
    else delete childEnv.PGPASSWORD;
    const args = ["--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--host", target.host, "--port", String(target.port), "--username", target.user, "--dbname", database, "--file", file];
    evidence("RUNTIME", "command", { command: "psql", args: ["--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--host", target.host, "--port", target.port, "--username", target.user, "--dbname", database, "--file", file.replaceAll("\\", "/")] });
    const child = spawn("psql", args, { cwd: repoRoot, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => process.stdout.write(chunk));
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      evidence("RUNTIME", "command_exit", { command: "psql", file: file.replaceAll("\\", "/"), exit_code: code, signal });
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`psql exited with code ${code ?? `signal ${signal}`} for ${file}.`));
    });
  });
}

async function begin(client, isolation) {
  await client.query(`begin isolation level ${isolation}`);
  // Read a relation and record the snapshot before a race wait for REPEATABLE READ / SERIALIZABLE.
  await client.query("select count(*) from poc.tasks");
  const snapshot = await client.query("select txid_current()::text as transaction_id, txid_current_snapshot()::text as snapshot, pg_backend_pid() as backend_pid");
  const record = { application_name: client.application_name, isolation: isolation.toUpperCase(), snapshot_captured_at: new Date().toISOString(), ...snapshot.rows[0] };
  evidence("TRANSACTION", "transaction_started", record);
  return record;
}

async function activitySnapshot(observer, names) {
  const result = await observer.query(`
    select a.application_name, a.pid, a.state, a.wait_event_type, a.wait_event,
      pg_blocking_pids(a.pid) as blocking_pids,
      coalesce((select jsonb_agg(jsonb_build_object(
        'type', l.locktype, 'mode', l.mode, 'granted', l.granted,
        'relation', l.relation::regclass::text, 'transactionid', l.transactionid::text,
        'classid', l.classid, 'objid', l.objid
      ) order by l.granted, l.locktype, l.mode) from pg_locks l where l.pid = a.pid), '[]'::jsonb) as locks
    from pg_stat_activity a where a.application_name = any($1::text[]) order by a.application_name`, [names]);
  return result.rows;
}

async function waitBlocked(observer, waiter, blocker, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let latest = [];
  do {
    latest = await activitySnapshot(observer, [waiter, blocker]);
    const waitRow = latest.find((row) => row.application_name === waiter);
    if (waitRow?.blocking_pids?.some((pid) => latest.some((row) => row.application_name === blocker && row.pid === pid))) {
      evidence("LOCKS", "blocked_snapshot", { label, snapshot: latest });
      return true;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  } while (Date.now() < deadline);
  evidence("LOCKS", "blocked_snapshot_missing", { label, snapshot: latest });
  return false;
}

async function waitForLockCycle(observer, first, second, label, timeoutMs = 800) {
  const deadline = Date.now() + timeoutMs;
  let latest = [];
  do {
    latest = await activitySnapshot(observer, [first, second]);
    const a = latest.find((row) => row.application_name === first);
    const b = latest.find((row) => row.application_name === second);
    if (a?.blocking_pids?.some((pid) => latest.some((row) => row.application_name === second && row.pid === pid))
      && b?.blocking_pids?.some((pid) => latest.some((row) => row.application_name === first && row.pid === pid))) {
      evidence("LOCKS", "circular_wait_snapshot", { label, snapshot: latest });
      return true;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  } while (Date.now() < deadline);
  evidence("LOCKS", "circular_wait_snapshot_missing", { label, snapshot: latest });
  return false;
}

async function queryEvidence(client, label, sql, params = []) {
  const result = await outcome(client, sql, params);
  evidence("SQL", "query_result", { label, sqlstate: result.sqlstate, ok: result.ok, command_tag: result.commandTag, row_count: result.rowCount, message: result.message ?? null });
  return result;
}

async function transactionEnd(client, label, command = "commit") {
  const result = await queryEvidence(client, label, command);
  const classification = classifyTransactionEnd(result, command);
  evidence("TRANSACTION", "transaction_end", {
    application_name: client.application_name,
    label,
    expected_command: command.toUpperCase(),
    command_tag: classification.commandTag,
    transaction_status: classification.status,
    committed: classification.committed,
    sqlstate: classification.sqlstate,
  });
  return { ...result, ...classification };
}

const prototypeSql = `
create schema poc;
create table poc.tasks (user_id uuid not null, id text not null, id_is_number boolean not null, primary key (user_id,id,id_is_number));
create table poc.goals (user_id uuid not null, id text not null, id_is_number boolean not null, primary key (user_id,id,id_is_number));
create table poc.projects (user_id uuid not null, id text not null, id_is_number boolean not null, primary key (user_id,id,id_is_number));

create table poc.notes_generated (
  user_id uuid not null, id text not null, id_is_number boolean not null,
  linked_entity_type text, linked_entity_id text, linked_entity_id_is_number boolean,
  content text not null default '',
  task_id text generated always as (case when linked_entity_type='tasks' then linked_entity_id end) stored,
  task_id_is_number boolean generated always as (case when linked_entity_type='tasks' then linked_entity_id_is_number end) stored,
  goal_id text generated always as (case when linked_entity_type='goals' then linked_entity_id end) stored,
  goal_id_is_number boolean generated always as (case when linked_entity_type='goals' then linked_entity_id_is_number end) stored,
  project_id text generated always as (case when linked_entity_type='projects' then linked_entity_id end) stored,
  project_id_is_number boolean generated always as (case when linked_entity_type='projects' then linked_entity_id_is_number end) stored,
  primary key (user_id,id,id_is_number),
  constraint notes_generated_link_pair check (
    (linked_entity_type is null and linked_entity_id is null and linked_entity_id_is_number is null)
    or (linked_entity_type is not null and linked_entity_type in ('tasks','goals','projects') and linked_entity_id is not null and linked_entity_id_is_number is not null)
  ),
  constraint notes_generated_task_fk foreign key (user_id,task_id,task_id_is_number) references poc.tasks(user_id,id,id_is_number) match simple on delete restrict,
  constraint notes_generated_goal_fk foreign key (user_id,goal_id,goal_id_is_number) references poc.goals(user_id,id,id_is_number) match simple on delete restrict,
  constraint notes_generated_project_fk foreign key (user_id,project_id,project_id_is_number) references poc.projects(user_id,id,id_is_number) match simple on delete restrict
);

create table poc.notes_shadow (
  user_id uuid not null, id text not null, id_is_number boolean not null,
  linked_entity_type text, linked_entity_id text, linked_entity_id_is_number boolean,
  content text not null default '',
  task_id text, task_id_is_number boolean,
  goal_id text, goal_id_is_number boolean,
  project_id text, project_id_is_number boolean,
  primary key (user_id,id,id_is_number),
  constraint notes_shadow_link_pair check (
    (linked_entity_type is null and linked_entity_id is null and linked_entity_id_is_number is null)
    or (linked_entity_type is not null and linked_entity_type in ('tasks','goals','projects') and linked_entity_id is not null and linked_entity_id_is_number is not null)
  ),
  constraint notes_shadow_task_fk foreign key (user_id,task_id,task_id_is_number) references poc.tasks(user_id,id,id_is_number) match simple on delete restrict,
  constraint notes_shadow_goal_fk foreign key (user_id,goal_id,goal_id_is_number) references poc.goals(user_id,id,id_is_number) match simple on delete restrict,
  constraint notes_shadow_project_fk foreign key (user_id,project_id,project_id_is_number) references poc.projects(user_id,id,id_is_number) match simple on delete restrict
);
create function poc.sync_note_shadow_keys() returns trigger language plpgsql set search_path='' as $$
begin
  new.task_id := case when new.linked_entity_type='tasks' then new.linked_entity_id end;
  new.task_id_is_number := case when new.linked_entity_type='tasks' then new.linked_entity_id_is_number end;
  new.goal_id := case when new.linked_entity_type='goals' then new.linked_entity_id end;
  new.goal_id_is_number := case when new.linked_entity_type='goals' then new.linked_entity_id_is_number end;
  new.project_id := case when new.linked_entity_type='projects' then new.linked_entity_id end;
  new.project_id_is_number := case when new.linked_entity_type='projects' then new.linked_entity_id_is_number end;
  return new;
end $$;
create trigger notes_shadow_sync before insert or update on poc.notes_shadow for each row execute function poc.sync_note_shadow_keys();
`;

async function addTarget(db, table, user, id, numeric = false) {
  await db.query(`insert into poc.${table}(user_id,id,id_is_number) values ($1,$2,$3)`, [user, id, numeric]);
}

function noteInsertSql(table) {
  return `insert into poc.${table}(user_id,id,id_is_number,linked_entity_type,linked_entity_id,linked_entity_id_is_number,content)
    values ($1,$2,false,$3,$4,$5,'poc')`;
}

async function insertPublicTarget(db, type, userId, id, idIsNumber = false) {
  if (type === "tasks") {
    return db.query("insert into public.tasks(user_id,id,id_is_number,created_at,updated_at,title,description,status,priority) values($1,$2,$3,now(),now(),'Matrix Task','','todo','low')", [userId, id, idIsNumber]);
  }
  if (type === "goals") {
    return db.query("insert into public.goals(user_id,id,id_is_number,created_at,updated_at,title,description,status) values($1,$2,$3,now(),now(),'Matrix Goal','','active')", [userId, id, idIsNumber]);
  }
  return db.query("insert into public.projects(user_id,id,id_is_number,created_at,updated_at,name,description,status) values($1,$2,$3,now(),now(),'Matrix Project','','active')", [userId, id, idIsNumber]);
}

async function runPublicNoteNullMatrix(db, userA, userB) {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
  const targetIds = Object.fromEntries(SUPPORTED_NOTE_LINK_TYPES.map((type) => [type, `matrix-${type}-${suffix}`]));
  for (const type of SUPPORTED_NOTE_LINK_TYPES) {
    await insertPublicTarget(db, type, userA, targetIds[type]);
    await insertPublicTarget(db, type, userB, targetIds[type]);
  }
  await insertPublicTarget(db, "tasks", userA, "42", true);
  await insertPublicTarget(db, "tasks", userA, "42", false);
  await insertPublicTarget(db, "tasks", userB, `cross-owner-${suffix}`);

  const cases = NOTE_LINK_CASES.map((item) => ({
    ...item,
    id: item.type === "tasks" && item.id !== null ? (item.flag === true ? "42" : targetIds.tasks) : item.id,
  }));
  const results = [];
  const insertNote = async (caseItem, operation) => {
    const noteId = `matrix-${operation.toLowerCase()}-${suffix}-${results.length}`;
    const params = [userA, noteId, caseItem.type, caseItem.id, caseItem.flag];
    const sql = `insert into public.notes(user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned,linked_entity_type,linked_entity_id,linked_entity_id_is_number)
      values($1,$2,false,now(),now(),'matrix','','[]'::jsonb,false,$3,$4,$5)`;
    const write = await outcome(db, sql, params);
    const inventory = await db.query("select linked_entity_type,linked_entity_id,linked_entity_id_is_number from public.notes where user_id=$1 and id=$2 and id_is_number=false", [userA, noteId]);
    const accepted = write.ok;
    const expectedAccepted = caseItem.valid;
    const postcondition = accepted
      ? inventory.rowCount === 1
        && inventory.rows[0].linked_entity_type === caseItem.type
        && inventory.rows[0].linked_entity_id === caseItem.id
        && inventory.rows[0].linked_entity_id_is_number === caseItem.flag
      : inventory.rowCount === 0;
    const item = {
      operation,
      case: caseItem.name,
      linked_entity_type: caseItem.type,
      linked_entity_id: caseItem.id,
      linked_entity_id_is_number: caseItem.flag,
      expected: expectedAccepted ? "accepted" : "rejected",
      actual: accepted ? "accepted" : "rejected",
      sqlstate: write.sqlstate,
      persisted_row_count: inventory.rowCount,
      persisted_state: inventory.rows[0] ?? null,
      postcondition,
    };
    results.push(item);
    if (!expectedAccepted && accepted) await db.query("delete from public.notes where user_id=$1 and id=$2 and id_is_number=false", [userA, noteId]);
    return item;
  };

  for (const caseItem of cases) await insertNote(caseItem, "INSERT");
  const updateId = `matrix-update-${suffix}`;
  await db.query(`insert into public.notes(user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned,linked_entity_type,linked_entity_id,linked_entity_id_is_number)
    values($1,$2,false,now(),now(),'matrix update','','[]'::jsonb,false,'tasks',$3,false)`, [userA, updateId, targetIds.tasks]);
  for (const caseItem of cases) {
    const before = await db.query("select linked_entity_type,linked_entity_id,linked_entity_id_is_number from public.notes where user_id=$1 and id=$2 and id_is_number=false", [userA, updateId]);
    const params = [caseItem.type, caseItem.id, caseItem.flag, userA, updateId];
    const write = await outcome(db, "update public.notes set linked_entity_type=$1,linked_entity_id=$2,linked_entity_id_is_number=$3 where user_id=$4 and id=$5 and id_is_number=false", params);
    const state = await db.query("select linked_entity_type,linked_entity_id,linked_entity_id_is_number from public.notes where user_id=$1 and id=$2 and id_is_number=false", [userA, updateId]);
    const accepted = write.ok;
    const expectedAccepted = caseItem.valid;
    const expectedState = accepted
      ? { linked_entity_type: caseItem.type, linked_entity_id: caseItem.id, linked_entity_id_is_number: caseItem.flag }
      : before.rows[0];
    const postcondition = before.rowCount === 1 && state.rowCount === 1
      && Object.entries(expectedState).every(([key, value]) => state.rows[0][key] === value);
    const item = {
      operation: "UPDATE",
      case: caseItem.name,
      linked_entity_type: caseItem.type,
      linked_entity_id: caseItem.id,
      linked_entity_id_is_number: caseItem.flag,
      expected: expectedAccepted ? "accepted" : "rejected",
      actual: accepted ? "accepted" : "rejected",
      sqlstate: write.sqlstate,
      pre_update_state: before.rows[0],
      persisted_state: state.rows[0],
      postcondition,
    };
    results.push(item);
    if (accepted && !expectedAccepted) await db.query("update public.notes set linked_entity_type='tasks',linked_entity_id=$1,linked_entity_id_is_number=false where user_id=$2 and id=$3 and id_is_number=false", [targetIds.tasks, userA, updateId]);
  }

  const acceptedInvalid = results.filter((item) => item.expected === "rejected" && item.actual === "accepted");
  const incomplete = results.length !== 18 || results.some((item) => !item.postcondition);
  const summary = {
    coverage_scope: "public.notes",
    expected_case_count: 18,
    observed_case_count: results.length,
    accepted_invalid_count: acceptedInvalid.length,
    invalid_cases_accepted: acceptedInvalid.map((item) => `${item.operation}: ${item.case}`),
    results,
    postconditions_verified: !incomplete,
  };
  evidence("POC-01", "baseline_null_matrix_result", summary);
  baselineFinding("DB-02/CF-01", acceptedInvalid.length > 0,
    "Only all-NULL unlinked and fully valid typed links are accepted by INSERT and UPDATE.",
    acceptedInvalid.length ? `${acceptedInvalid.length} malformed NULL tuple(s) were accepted.` : "All malformed NULL tuples were rejected.", summary);
  check("POC-01", "public.notes INSERT/UPDATE retained all eight NULL tuples, added numeric flag true, and checked persisted postconditions", !incomplete, summary);
  return summary;
}

async function p01(db, observer) {
  const userA = randomUUID();
  const userB = randomUUID();
  const models = ["notes_generated", "notes_shadow"];
  await db.query("insert into auth.users(id,email,encrypted_password) values ($1,$2,'')", [userA, `poc-${userA}@example.invalid`]);
  await db.query("insert into auth.users(id,email,encrypted_password) values ($1,$2,'')", [userB, `poc-${userB}@example.invalid`]);
  const fks = await db.query(`select conname, confdeltype, confmatchtype from pg_constraint
    where conrelid in ('poc.notes_generated'::regclass,'poc.notes_shadow'::regclass) and contype='f' order by conname`);
  check("POC-01", "six composite FKs use MATCH SIMPLE and ON DELETE RESTRICT", fks.rowCount === 6 && fks.rows.every((row) => row.confdeltype === "r" && row.confmatchtype === "s"), { foreign_keys: fks.rows });

  const nullMatrix = await runPublicNoteNullMatrix(db, userA, userB);

  for (const [kind, table] of [["tasks", "tasks"], ["goals", "goals"], ["projects", "projects"]]) {
    for (const model of models) {
      const targetId = `target-${kind}-${model}`;
      await addTarget(db, table, userA, targetId);
      const ins = await outcome(db, noteInsertSql(model), [userA, `valid-${kind}-${model}`, kind, targetId, false]);
      check("POC-01", `${model} links to ${kind} through its own composite FK`, ins.ok, { sqlstate: ins.sqlstate });
      const deleteResult = await outcome(db, `delete from poc.${table} where user_id=$1 and id=$2 and id_is_number=false`, [userA, targetId]);
      check("POC-01", `${kind} target delete is restricted for ${model}`, !deleteResult.ok && deleteResult.sqlstate === "23503", { sqlstate: deleteResult.sqlstate });
    }
  }

  for (const model of models) {
    if (model === models[0]) {
      await addTarget(db, "tasks", userA, "1", true);
      await addTarget(db, "tasks", userA, "1", false);
    }
    await addTarget(db, "tasks", userB, `user-b-${model}`, false);
    const numeric = await outcome(db, noteInsertSql(model), [userA, `numeric-${model}`, "tasks", "1", true]);
    const string = await outcome(db, noteInsertSql(model), [userA, `string-${model}`, "tasks", "1", false]);
    check("POC-01", `${model} preserves numeric 1 vs string "1" identity`, numeric.ok && string.ok, { numeric_sqlstate: numeric.sqlstate, string_sqlstate: string.sqlstate });
    const crossUser = await outcome(db, noteInsertSql(model), [userA, `cross-${model}`, "tasks", `user-b-${model}`, false]);
    check("POC-01", `${model} composite FK prevents cross-user target access`, !crossUser.ok && crossUser.sqlstate === "23503", { sqlstate: crossUser.sqlstate });
    const bypass = await outcome(db, noteInsertSql(model), [userA, `bad-type-${model}`, "unsupported", "anything", false]);
    check("POC-01", `${model} CHECK prevents a NULL-key MATCH SIMPLE bypass`, !bypass.ok && bypass.sqlstate === "23514", { sqlstate: bypass.sqlstate });
    const nullTypeBypass = await outcome(db, noteInsertSql(model), [userA, `null-type-${model}`, null, "dangling", false]);
    const bypassInventory = await db.query(`select count(*)::integer as count from poc.${model} where user_id=$1 and id in ($2,$3,$4)`, [userA, `bad-type-${model}`, `null-type-${model}`, `cross-${model}`]);
    check("POC-01", `${model} rejects prototype bypass writes and leaves no rejected row`, !bypass.ok && bypass.sqlstate === "23514" && !nullTypeBypass.ok && nullTypeBypass.sqlstate === "23514" && Number(bypassInventory.rows[0].count) === 0, { unsupported_sqlstate: bypass.sqlstate, null_type_sqlstate: nullTypeBypass.sqlstate, rejected_rows: bypassInventory.rows[0].count, coverage_scope: `poc.${model}` });
  }
  const generatedWrite = await outcome(db, "update poc.notes_generated set task_id='direct' where id='numeric-notes_generated'");
  check("POC-01", "stored generated key rejects direct writes", !generatedWrite.ok && generatedWrite.sqlstate === "428C9", { sqlstate: generatedWrite.sqlstate });
  const shadowDirect = await outcome(db, "update poc.notes_shadow set task_id='direct',task_id_is_number=false where id='numeric-notes_shadow'");
  const shadowStored = await db.query("select task_id,task_id_is_number from poc.notes_shadow where id='numeric-notes_shadow'");
  check("POC-01", "ordinary shadow writes run trigger and are overwritten from polymorphic source", shadowDirect.ok && shadowStored.rows[0]?.task_id === "1" && shadowStored.rows[0]?.task_id_is_number === true, { result: shadowStored.rows[0] });

  const isolationLevels = ["read committed", "repeatable read", "serializable"];
  for (const model of models) for (const isolation of isolationLevels) for (const operation of ["INSERT", "UPDATE"]) for (const order of ["note-wins", "delete-wins"]) {
    const suffix = `${model}_${isolation.replaceAll(" ", "_")}_${operation.toLowerCase()}_${order}`;
    const victim = `victim-${suffix}`;
    const original = `original-${suffix}`;
    await addTarget(db, "tasks", userA, victim);
    await addTarget(db, "tasks", userA, original);
    if (operation === "UPDATE") {
      await db.query(noteInsertSql(model), [userA, `race-note-${suffix}`, "tasks", original, false]);
    }
    const writer = namedClient(`poc-${suffix}-writer`);
    const deleter = namedClient(`poc-${suffix}-delete`);
    try {
      await writer.connect(); await deleter.connect();
      const writerPid = (await writer.query("select pg_backend_pid() pid")).rows[0].pid;
      const deletePid = (await deleter.query("select pg_backend_pid() pid")).rows[0].pid;
      let writeOutcome;
      let deleteOutcome;
      if (order === "note-wins") {
        await begin(writer, isolation);
        writeOutcome = operation === "INSERT"
          ? await queryEvidence(writer, `${suffix} note first`, noteInsertSql(model), [userA, `race-note-${suffix}`, "tasks", victim, false])
          : await queryEvidence(writer, `${suffix} update first`, `update poc.${model} set linked_entity_id=$1 where user_id=$2 and id=$3`, [victim, userA, `race-note-${suffix}`]);
        await begin(deleter, isolation);
        const deletePromise = queryEvidence(deleter, `${suffix} competing delete`, "delete from poc.tasks where user_id=$1 and id=$2 and id_is_number=false", [userA, victim]);
        const blocked = await waitBlocked(observer, deleter.application_name, writer.application_name, suffix);
        const writerCommit = await transactionEnd(writer, `${suffix} note transaction COMMIT`);
        deleteOutcome = await deletePromise;
        const deleteRollback = await transactionEnd(deleter, `${suffix} target delete ROLLBACK`, "rollback");
        const final = await db.query(`select
          (select count(*)::integer from poc.tasks where user_id=$1 and id=$2 and id_is_number=false) as target_count,
          (select count(*)::integer from poc.${model} where user_id=$1 and id=$3 and id_is_number=false) as note_count,
          (select linked_entity_id from poc.${model} where user_id=$1 and id=$3 and id_is_number=false) as note_target`, [userA, victim, `race-note-${suffix}`]);
        const state = final.rows[0];
        check("POC-01", `${suffix} observes Note-first blocking and retains linked target`, blocked && writeOutcome.ok && writerCommit.committed && !deleteOutcome.ok && deleteOutcome.sqlstate === "23503" && deleteRollback.status === "ROLLED BACK" && state.target_count === 1 && state.note_count === 1 && state.note_target === victim, { writer_pid: writerPid, delete_pid: deletePid, delete_sqlstate: deleteOutcome.sqlstate, writer_commit_command_tag: writerCommit.commandTag, delete_rollback_command_tag: deleteRollback.commandTag, blocked, final_state: state });
      } else {
        await begin(deleter, isolation);
        const deletePromise = queryEvidence(deleter, `${suffix} target delete first`, "delete from poc.tasks where user_id=$1 and id=$2 and id_is_number=false", [userA, victim]);
        const deleteResult = await deletePromise;
        await begin(writer, isolation);
        const writePromise = operation === "INSERT"
          ? queryEvidence(writer, `${suffix} competing Note INSERT`, noteInsertSql(model), [userA, `race-note-${suffix}`, "tasks", victim, false])
          : queryEvidence(writer, `${suffix} competing Note UPDATE`, `update poc.${model} set linked_entity_id=$1 where user_id=$2 and id=$3`, [victim, userA, `race-note-${suffix}`]);
        const blocked = await waitBlocked(observer, writer.application_name, deleter.application_name, suffix);
        const deleterCommit = await transactionEnd(deleter, `${suffix} delete transaction COMMIT`);
        writeOutcome = await writePromise;
        const writerRollback = await transactionEnd(writer, `${suffix} note writer ROLLBACK`, "rollback");
        const final = await db.query(`select
          (select count(*)::integer from poc.tasks where user_id=$1 and id=$2 and id_is_number=false) as target_count,
          (select count(*)::integer from poc.${model} where user_id=$1 and id=$3 and id_is_number=false) as note_count,
          (select linked_entity_id from poc.${model} where user_id=$1 and id=$3 and id_is_number=false) as note_target`, [userA, victim, `race-note-${suffix}`]);
        const state = final.rows[0];
        const validFailure = isolation === "read committed" ? writeOutcome.sqlstate === "23503" : ["23503", "40001"].includes(writeOutcome.sqlstate);
        const noteIsUnchanged = operation === "INSERT" ? state.note_count === 0 : state.note_count === 1 && state.note_target === original;
        check("POC-01", `${suffix} observes delete-first blocking and leaves no new dangling Note`, blocked && deleteResult.ok && deleterCommit.committed && !writeOutcome.ok && validFailure && writerRollback.status === "ROLLED BACK" && state.target_count === 0 && noteIsUnchanged, { writer_pid: writerPid, delete_pid: deletePid, writer_sqlstate: writeOutcome.sqlstate, writer_rollback_command_tag: writerRollback.commandTag, blocked, final_state: state });
      }
    } catch (error) {
      failed.push(`POC-01: ${suffix}: ${error.message}`);
      evidence("POC-01", "scenario_error", { scenario: suffix, message: error.message });
      await transactionEnd(writer, `${suffix} writer cleanup ROLLBACK`, "rollback");
      await transactionEnd(deleter, `${suffix} deleter cleanup ROLLBACK`, "rollback");
    } finally {
      await writer.end(); await deleter.end();
    }
  }
}

async function p02(db) {
  const user = randomUUID();
  await db.query("insert into auth.users(id,email,encrypted_password) values ($1,$2,'')", [user, `legacy-${user}@example.invalid`]);
  await db.query(`create table poc.legacy_notes(user_id uuid not null,id text not null,linked_entity_type text,linked_entity_id text,linked_entity_id_is_number boolean,content text not null default '',primary key(user_id,id))`);
  for (const kind of ["tasks", "goals", "projects"]) {
    await db.query("insert into poc.legacy_notes(user_id,id,linked_entity_type,linked_entity_id,linked_entity_id_is_number) values ($1,$2,$3,$4,false)", [user, `legacy-${kind}`, kind, `missing-${kind}`]);
  }
  await db.query(`alter table poc.legacy_notes
    add column task_id text generated always as (case when linked_entity_type='tasks' then linked_entity_id end) stored,
    add column task_id_is_number boolean generated always as (case when linked_entity_type='tasks' then linked_entity_id_is_number end) stored,
    add column goal_id text generated always as (case when linked_entity_type='goals' then linked_entity_id end) stored,
    add column goal_id_is_number boolean generated always as (case when linked_entity_type='goals' then linked_entity_id_is_number end) stored,
    add column project_id text generated always as (case when linked_entity_type='projects' then linked_entity_id end) stored,
    add column project_id_is_number boolean generated always as (case when linked_entity_type='projects' then linked_entity_id_is_number end) stored`);
  for (const kind of ["tasks", "goals", "projects"]) {
    await db.query(`alter table poc.legacy_notes add constraint legacy_${kind}_fk foreign key(user_id,${kind === "tasks" ? "task" : kind === "goals" ? "goal" : "project"}_id,${kind === "tasks" ? "task" : kind === "goals" ? "goal" : "project"}_id_is_number) references poc.${kind}(user_id,id,id_is_number) match simple on delete restrict not valid`);
  }
  const generatedKeys = await db.query("select id,linked_entity_type,linked_entity_id,task_id,goal_id,project_id from poc.legacy_notes order by id");
  check("POC-02", "stored generated keys are derived for dangling references without target rows", generatedKeys.rowCount === 3 && generatedKeys.rows.every((row) => row[`${row.linked_entity_type.slice(0,-1)}_id`] === row.linked_entity_id && ["tasks","goals","projects"].filter((kind)=>kind!==row.linked_entity_type).every((kind)=>row[`${kind.slice(0,-1)}_id`]===null)), { typed_key_rows: generatedKeys.rows });

  await db.query(`create table poc.legacy_shadow_notes(user_id uuid not null,id text not null,linked_entity_type text,linked_entity_id text,linked_entity_id_is_number boolean,content text not null default '',
      task_id text,task_id_is_number boolean,goal_id text,goal_id_is_number boolean,project_id text,project_id_is_number boolean,primary key(user_id,id),
      check((linked_entity_type is null and linked_entity_id is null and linked_entity_id_is_number is null)
        or(linked_entity_type is not null and linked_entity_type in('tasks','goals','projects') and linked_entity_id is not null and linked_entity_id_is_number is not null)));
    insert into poc.legacy_shadow_notes(user_id,id,linked_entity_type,linked_entity_id,linked_entity_id_is_number,content)
      select user_id,id,linked_entity_type,linked_entity_id,linked_entity_id_is_number,content from poc.legacy_notes;
    update poc.legacy_shadow_notes set
      task_id=case when linked_entity_type='tasks' then linked_entity_id end,
      task_id_is_number=case when linked_entity_type='tasks' then linked_entity_id_is_number end,
      goal_id=case when linked_entity_type='goals' then linked_entity_id end,
      goal_id_is_number=case when linked_entity_type='goals' then linked_entity_id_is_number end,
      project_id=case when linked_entity_type='projects' then linked_entity_id end,
      project_id_is_number=case when linked_entity_type='projects' then linked_entity_id_is_number end;
    create trigger legacy_shadow_sync before insert or update on poc.legacy_shadow_notes for each row execute function poc.sync_note_shadow_keys();
    alter table poc.legacy_shadow_notes add constraint legacy_shadow_tasks_fk foreign key(user_id,task_id,task_id_is_number) references poc.tasks(user_id,id,id_is_number) match simple on delete restrict not valid;
    alter table poc.legacy_shadow_notes add constraint legacy_shadow_goals_fk foreign key(user_id,goal_id,goal_id_is_number) references poc.goals(user_id,id,id_is_number) match simple on delete restrict not valid;
    alter table poc.legacy_shadow_notes add constraint legacy_shadow_projects_fk foreign key(user_id,project_id,project_id_is_number) references poc.projects(user_id,id,id_is_number) match simple on delete restrict not valid`);
  const shadowKeys = await db.query("select id,linked_entity_type,linked_entity_id,task_id,goal_id,project_id from poc.legacy_shadow_notes order by id");
  check("POC-02", "ordinary shadow columns can be backfilled from dangling polymorphic fields", shadowKeys.rowCount === 3 && shadowKeys.rows.every((row) => row[`${row.linked_entity_type.slice(0,-1)}_id`] === row.linked_entity_id && ["tasks","goals","projects"].filter((kind)=>kind!==row.linked_entity_type).every((kind)=>row[`${kind.slice(0,-1)}_id`]===null)), { typed_key_rows: shadowKeys.rows });
  const validated = await db.query("select conname,convalidated from pg_constraint where conrelid in ('poc.legacy_notes'::regclass,'poc.legacy_shadow_notes'::regclass) and contype='f' order by conname");
  check("POC-02", "generated and shadow typed keys calculate over all legacy rows while six FKs remain NOT VALID", validated.rowCount === 6 && validated.rows.every((row) => !row.convalidated), { constraints: validated.rows });
  const before = await outcome(db, "alter table poc.legacy_notes validate constraint legacy_tasks_fk");
  check("POC-02", "validation before target resolution fails with legacy dangling Note and keeps constraint NOT VALID", !before.ok && before.sqlstate === "23503", { sqlstate: before.sqlstate });
  const content = await outcome(db, "update poc.legacy_notes set content='content only' where id='legacy-tasks'");
  const shadowContent = await outcome(db, "update poc.legacy_shadow_notes set content='content only' where id='legacy-tasks'");
  check("POC-02", "content-only UPDATE of generated and shadow legacy Notes succeeds", content.ok && shadowContent.ok, { generated_sqlstate: content.sqlstate, shadow_sqlstate: shadowContent.sqlstate });
  const invalidLink = await outcome(db, "update poc.legacy_notes set linked_entity_id='new-missing-target' where id='legacy-tasks'");
  const shadowInvalidLink = await outcome(db, "update poc.legacy_shadow_notes set linked_entity_id='new-missing-target' where id='legacy-tasks'");
  check("POC-02", "changing generated or shadow legacy link to another missing target is rejected", !invalidLink.ok && invalidLink.sqlstate === "23503" && !shadowInvalidLink.ok && shadowInvalidLink.sqlstate === "23503", { generated_sqlstate: invalidLink.sqlstate, shadow_sqlstate: shadowInvalidLink.sqlstate });
  for (const kind of ["tasks", "goals", "projects"]) {
    await addTarget(db, kind, user, `missing-${kind}`);
    const deleteTarget = await outcome(db, `delete from poc.${kind} where user_id=$1 and id=$2 and id_is_number=false`, [user, `missing-${kind}`]);
    check("POC-02", `creating typed ${kind} target resolves generated and shadow keys and DELETE is restricted`, !deleteTarget.ok && deleteTarget.sqlstate === "23503", { sqlstate: deleteTarget.sqlstate });
  }
  const after = await outcome(db, "alter table poc.legacy_notes validate constraint legacy_tasks_fk");
  const afterGoals = await outcome(db, "alter table poc.legacy_notes validate constraint legacy_goals_fk");
  const afterProjects = await outcome(db, "alter table poc.legacy_notes validate constraint legacy_projects_fk");
  const shadowAfter = await outcome(db, "alter table poc.legacy_shadow_notes validate constraint legacy_shadow_tasks_fk");
  const shadowGoals = await outcome(db, "alter table poc.legacy_shadow_notes validate constraint legacy_shadow_goals_fk");
  const shadowProjects = await outcome(db, "alter table poc.legacy_shadow_notes validate constraint legacy_shadow_projects_fk");
  check("POC-02", "generated and shadow NOT VALID FKs validate after exact typed targets exist", [after,afterGoals,afterProjects,shadowAfter,shadowGoals,shadowProjects].every((item)=>item.ok), { sqlstates: [after.sqlstate, afterGoals.sqlstate, afterProjects.sqlstate, shadowAfter.sqlstate, shadowGoals.sqlstate, shadowProjects.sqlstate] });
  const finalRows = await db.query("select id,linked_entity_type,linked_entity_id,content from poc.legacy_notes order by id");
  check("POC-02", "legacy Note rows were preserved; no link was repaired or deleted", finalRows.rowCount === 3 && finalRows.rows.some((row) => row.id === "legacy-tasks" && row.linked_entity_id === "missing-tasks" && row.content === "content only"), { legacy_rows: finalRows.rows });
}

function taskSql(user, id, parent = null) {
  return [user, id, parent, parent === null ? null : false];
}

async function p03(db, observer) {
  const results = [];
  for (const isolation of ["read committed", "repeatable read", "serializable"]) {
    const user = randomUUID();
    await db.query("insert into auth.users(id,email,encrypted_password) values ($1,$2,'')", [user, `rr-${user}@example.invalid`]);
    await db.query(`insert into public.tasks(user_id,id,id_is_number,created_at,updated_at,title,description,status,priority)
      values ($1,'a',false,now(),now(),'A','','todo','low'),($1,'b',false,now(),now(),'B','','todo','low')`, [user]);
    const appA = `poc-p03-${isolation.replaceAll(" ", "-")}-t1`;
    const appB = `poc-p03-${isolation.replaceAll(" ", "-")}-t2`;
    const a = namedClient(appA);
    const b = namedClient(appB);
    await a.connect(); await b.connect();
    try {
      const snapshotA = await begin(a, isolation);
      const snapshotB = await begin(b, isolation);
      const pidA = (await a.query("select pg_backend_pid() pid")).rows[0].pid;
      const pidB = (await b.query("select pg_backend_pid() pid")).rows[0].pid;
      const one = await queryEvidence(a, `P03 ${isolation} T1 A->B`, "update public.tasks set parent_task_id='b',parent_task_id_is_number=false where user_id=$1 and id='a'", [user]);
      const twoPromise = queryEvidence(b, `P03 ${isolation} T2 B->A`, "update public.tasks set parent_task_id='a',parent_task_id_is_number=false where user_id=$1 and id='b'", [user]);
      const blocked = await waitBlocked(observer, appB, appA, `P03 ${isolation} stale snapshot`);
      const commitA = await queryEvidence(a, `P03 ${isolation} T1 COMMIT`, "commit");
      const transactionAEnd = classifyTransactionEnd(commitA, "COMMIT");
      const two = await twoPromise;
      let transactionBEnd;
      if (two.ok) {
        const commitB = await queryEvidence(b, `P03 ${isolation} T2 COMMIT`, "commit");
        transactionBEnd = classifyTransactionEnd(commitB, "COMMIT");
      } else {
        const rollbackB = await queryEvidence(b, `P03 ${isolation} T2 ROLLBACK`, "rollback");
        transactionBEnd = classifyTransactionEnd(rollbackB, "ROLLBACK");
      }
      const final = await db.query("select user_id,id,id_is_number,parent_task_id,parent_task_id_is_number from public.tasks where user_id=$1 order by id,id_is_number", [user]);
      const graph = analyzeTaskGraph(final.rows);
      const item = {
        isolation: isolation.toUpperCase(),
        schedule: "T1 writes A->B; T2 takes its snapshot before T1 COMMIT, then writes B->A",
        snapshot_a: snapshotA,
        snapshot_b: snapshotB,
        transaction_a_update_sqlstate: one.sqlstate,
        transaction_a_commit_sqlstate: commitA.sqlstate,
        transaction_a_commit_command_tag: transactionAEnd.commandTag,
        transaction_a_status: transactionAEnd.status,
        transaction_b_update_sqlstate: two.sqlstate,
        transaction_b_commit_sqlstate: transactionBEnd.sqlstate,
        transaction_b_commit_command_tag: transactionBEnd.commandTag,
        transaction_b_status: transactionBEnd.status,
        transaction_a_committed: transactionAEnd.committed,
        transaction_b_committed: transactionBEnd.committed,
        graph_has_cycle: graph.cycles.length > 0,
        graph_oracle: graph,
        final_typed_graph: final.rows,
        pids: { t1: pidA, t2: pidB },
      };
      results.push(item);
      evidence("POC-03", "race_result", item);
      if (isolation === "REPEATABLE READ") {
        baselineFinding("DB-01/CF-03", transactionAEnd.committed && transactionBEnd.committed && graph.cycles.length > 0,
          "A REPEATABLE READ stale-snapshot write cannot commit a typed task cycle.",
          transactionAEnd.committed && transactionBEnd.committed && graph.cycles.length > 0
            ? "Both transaction COMMIT commands succeeded and the independent typed graph oracle found a cycle."
            : "The scheduled REPEATABLE READ race did not commit a cycle.",
          item);
      }
      check("POC-03", `${isolation} schedule records snapshot, transaction end command tags, and final typed graph`,
        blocked && snapshotA.snapshot && snapshotB.snapshot && one.ok
          && ["COMMITTED", "ABORTED BEFORE COMMIT", "SERIALIZATION FAILURE", "STATEMENT REJECTED"].includes(transactionAEnd.status)
          && ["COMMITTED", "ABORTED BEFORE COMMIT", "ROLLED BACK", "SERIALIZATION FAILURE", "STATEMENT REJECTED"].includes(transactionBEnd.status)
          && graph.invalidRows.length === 0,
        item);
    } finally {
      await transactionEnd(a, `P03 ${isolation} T1 cleanup ROLLBACK`, "rollback");
      await transactionEnd(b, `P03 ${isolation} T2 cleanup ROLLBACK`, "rollback");
      await a.end(); await b.end();
    }
  }
  return results;
}

const guardSql = `
create schema poc_guard;
create table poc_guard.singleton_guard(singleton boolean primary key default true check(singleton),version bigint not null default 0);
insert into poc_guard.singleton_guard(singleton,version) values(true,0);
revoke all on schema poc_guard from public,anon,authenticated,service_role;
revoke all on poc_guard.singleton_guard from public,anon,authenticated,service_role;
create table poc_guard.tasks(user_id uuid not null,id text not null,id_is_number boolean not null,parent_id text,parent_id_is_number boolean,primary key(user_id,id,id_is_number),
  foreign key(user_id,parent_id,parent_id_is_number) references poc_guard.tasks(user_id,id,id_is_number) match simple on delete restrict,
  check((parent_id is null)=(parent_id_is_number is null)));
create or replace function poc_guard.bump_singleton_guard() returns trigger language plpgsql security definer set search_path='' as $$
begin update poc_guard.singleton_guard set version=version+1 where singleton=true; return null; end $$;
revoke all on function poc_guard.bump_singleton_guard() from public,anon,authenticated,service_role;
create trigger tasks_guard_insert before insert on poc_guard.tasks for each statement execute function poc_guard.bump_singleton_guard();
create trigger tasks_guard_update before update of user_id,id,parent_id,parent_id_is_number on poc_guard.tasks for each statement execute function poc_guard.bump_singleton_guard();
create trigger tasks_guard_delete before delete on poc_guard.tasks for each statement execute function poc_guard.bump_singleton_guard();
create or replace function poc_guard.check_graph_after_statement() returns trigger language plpgsql set search_path='' as $$
begin
  if exists (
    with recursive walk(user_id,start_id,start_is_number,current_id,current_is_number) as (
      select user_id,id,id_is_number,parent_id,parent_id_is_number from poc_guard.tasks where parent_id is not null
      union
      select w.user_id,w.start_id,w.start_is_number,t.parent_id,t.parent_id_is_number from walk w join poc_guard.tasks t
        on t.user_id=w.user_id and t.id=w.current_id and t.id_is_number=w.current_is_number where t.parent_id is not null
    ) select 1 from walk where (start_id,start_is_number)=(current_id,current_is_number)
  ) then raise exception 'Task dependency cycle is not allowed' using errcode='23514'; end if;
  return null;
end $$;
create trigger tasks_graph_insert after insert on poc_guard.tasks for each statement execute function poc_guard.check_graph_after_statement();
create trigger tasks_graph_update after update on poc_guard.tasks for each statement execute function poc_guard.check_graph_after_statement();
alter table poc_guard.tasks enable row level security;
grant usage on schema poc_guard to authenticated;
grant select,insert,update,delete on poc_guard.tasks to authenticated;
create policy task_owner on poc_guard.tasks for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));
`;

async function addGuardTask(db, user, id, parent = null) {
  return outcome(db, "insert into poc_guard.tasks(user_id,id,id_is_number,parent_id,parent_id_is_number) values ($1,$2,false,$3,$4)", [user, id, parent, parent === null ? null : false]);
}

async function p04(db, observer) {
  const authUser = randomUUID();
  await db.query("insert into auth.users(id,email,encrypted_password) values ($1,$2,'')", [authUser, `guard-${authUser}@example.invalid`]);
  const versionBefore = Number((await db.query("select version from poc_guard.singleton_guard where singleton=true")).rows[0].version);
  await addGuardTask(db, authUser, "version-a");
  const versionAfter = Number((await db.query("select version from poc_guard.singleton_guard where singleton=true")).rows[0].version);
  check("POC-04", "singleton guard version changes on a graph statement", versionAfter === versionBefore + 1, { before: versionBefore, after: versionAfter });
  await addGuardTask(db, authUser, "version-b");

  const privilege = await db.query(`select has_table_privilege('authenticated','poc_guard.singleton_guard','select,update') as guard_access,
    has_function_privilege('authenticated','poc_guard.bump_singleton_guard()','execute') as function_access,
    (select prosecdef and proconfig @> array['search_path=""'] from pg_proc where oid='poc_guard.bump_singleton_guard()'::regprocedure) as definer_safe`);
  check("POC-04", "guard table is private and trigger function is SECURITY DEFINER with empty search_path", !privilege.rows[0].guard_access && !privilege.rows[0].function_access && privilege.rows[0].definer_safe, privilege.rows[0]);
  await db.query("begin");
  const roleSet = await outcome(db, "set local role authenticated");
  const claimsSet = await outcome(db, `set local request.jwt.claims='{"sub":"${authUser}"}'`);
  const authUpdate = await outcome(db, "update poc_guard.tasks set parent_id='version-a',parent_id_is_number=false where user_id=$1 and id='version-b'", [authUser]);
  const authUpdateEnd = authUpdate.ok
    ? await transactionEnd(db, "P04 authenticated graph UPDATE COMMIT")
    : await transactionEnd(db, "P04 authenticated graph UPDATE ROLLBACK", "rollback");
  check("POC-04", "authenticated task write executes SECURITY DEFINER guard trigger under RLS", roleSet.ok && claimsSet.ok && authUpdate.ok && authUpdateEnd.committed, { role_set_sqlstate: roleSet.sqlstate, claims_sqlstate: claimsSet.sqlstate, update_sqlstate: authUpdate.sqlstate, command_tag: authUpdateEnd.commandTag });

  const staleResults = [];
  for (const isolation of ["read committed", "repeatable read", "serializable"]) {
    const user = randomUUID();
    await addGuardTask(db, user, "a"); await addGuardTask(db, user, "b");
    const appA = `poc-p04-${isolation.replaceAll(" ", "-")}-t1`;
    const appB = `poc-p04-${isolation.replaceAll(" ", "-")}-t2`;
    const a = namedClient(appA);
    const b = namedClient(appB);
    await a.connect(); await b.connect();
    try {
      await begin(a, isolation); await begin(b, isolation);
      const one = await queryEvidence(a, `P04 ${isolation} T1 A->B`, "update poc_guard.tasks set parent_id='b',parent_id_is_number=false where user_id=$1 and id='a'", [user]);
      const twoPromise = queryEvidence(b, `P04 ${isolation} T2 B->A`, "update poc_guard.tasks set parent_id='a',parent_id_is_number=false where user_id=$1 and id='b'", [user]);
      const blocked = await waitBlocked(observer, appB, appA, `P04 ${isolation} singleton serialization`);
      const commitA = await transactionEnd(a, `P04 ${isolation} T1 COMMIT`);
      const two = await twoPromise;
      let commitB;
      if (two.ok) commitB = await transactionEnd(b, `P04 ${isolation} T2 COMMIT`);
      else commitB = await transactionEnd(b, `P04 ${isolation} T2 ROLLBACK`, "rollback");
      const graphRows = await db.query("select user_id,id,id_is_number,parent_id as parent_task_id,parent_id_is_number as parent_task_id_is_number from poc_guard.tasks where user_id=$1 order by id,id_is_number", [user]);
      const graph = analyzeTaskGraph(graphRows.rows);
      const item = { isolation: isolation.toUpperCase(), blocked, t1_sqlstate: one.sqlstate, t1_commit_sqlstate: commitA.sqlstate, t1_commit_command_tag: commitA.commandTag, t1_status: commitA.status, t2_sqlstate: two.sqlstate, t2_commit_sqlstate: commitB.sqlstate, t2_commit_command_tag: commitB.commandTag, t2_status: commitB.status, graph_has_cycle: graph.cycles.length > 0, typed_graph: graphRows.rows, graph_oracle: graph };
      staleResults.push(item); evidence("POC-04", "stale_snapshot_result", item);
      check("POC-04", `${isolation} guard race leaves typed graph acyclic`, blocked && one.ok && commitA.committed && graph.acyclic, item);
      if (isolation !== "read committed") check("POC-04", `${isolation} stale snapshot reports serialization failure`, [two.sqlstate, commitB.sqlstate].includes("40001"), item);
    } finally { await transactionEnd(a,`P04 ${isolation} A cleanup ROLLBACK`,"rollback"); await transactionEnd(b,`P04 ${isolation} B cleanup ROLLBACK`,"rollback"); await a.end(); await b.end(); }
  }

  // Different users still serialize on the singleton guard.
  const userA = randomUUID(); const userB = randomUUID();
  await addGuardTask(db,userA,"cross-a"); await addGuardTask(db,userA,"cross-a-child"); await addGuardTask(db,userA,"cross-a-child2");
  await addGuardTask(db,userB,"cross-b"); await addGuardTask(db,userB,"cross-b-child");
  const a = namedClient("poc-p04-cross-user-a");
  const b = namedClient("poc-p04-cross-user-b");
  await a.connect(); await b.connect();
  await a.query("begin");
  await a.query("update poc_guard.tasks set parent_id='cross-a',parent_id_is_number=false where user_id=$1 and id='cross-a-child'", [userA]);
  await b.query("begin");
  const waitStart = Date.now();
  const waiting = b.query("update poc_guard.tasks set parent_id='cross-b',parent_id_is_number=false where user_id=$1 and id='cross-b-child'", [userB]).then((r)=>({ok:true,rowCount:r.rowCount}), (e)=>({ok:false,sqlstate:e.code}));
  const blocked = await waitBlocked(observer,b.application_name,a.application_name,"cross-user singleton contention");
  const secondA = await outcome(a,"update poc_guard.tasks set parent_id='cross-a',parent_id_is_number=false where user_id=$1 and id='cross-a-child2'",[userA]);
  const commitAEnd = await transactionEnd(a, "P04 cross-user transaction A COMMIT");
  const second = await waiting;
  const elapsedMs = Date.now()-waitStart;
  const commitBEnd = await transactionEnd(b,"P04 cross-user transaction B COMMIT");
  check("POC-04", "cross-user and multi-statement transactions retain guard, log wait, then resume", blocked && secondA.ok && second.ok && commitAEnd.committed && commitBEnd.committed, { blocked, observed_wait_ms: elapsedMs, a_second_statement: secondA.ok, second, a_commit_command_tag: commitAEnd.commandTag, b_commit_command_tag: commitBEnd.commandTag });
  await a.end(); await b.end();

  // Oppositely ordered multi-row updates serialize at BEFORE STATEMENT then reject the second cycle atomically.
  const multiUser = randomUUID();
  for (const id of ["left-a","left-b","right-a","right-b"]) await addGuardTask(db,multiUser,id);
  const multiA = namedClient("poc-p04-multi-a");
  const multiB = namedClient("poc-p04-multi-b");
  await multiA.connect(); await multiB.connect(); await multiA.query("begin");
  const multiOne = await outcome(multiA,`with chosen as (select id from poc_guard.tasks where user_id=$1 and id in ('left-a','right-a') order by id asc for update)
    update poc_guard.tasks t set parent_id=case t.id when 'left-a' then 'left-b' else 'right-b' end,parent_id_is_number=false where t.user_id=$1 and t.id in (select id from chosen)`,[multiUser]);
  await multiB.query("begin");
  const multiTwoPromise = outcome(multiB,`with chosen as (select id from poc_guard.tasks where user_id=$1 and id in ('left-b','right-b') order by id desc for update)
    update poc_guard.tasks t set parent_id=case t.id when 'left-b' then 'left-a' else 'right-a' end,parent_id_is_number=false where t.user_id=$1 and t.id in (select id from chosen)`,[multiUser]);
  const multiBlocked = await waitBlocked(observer,multiB.application_name,multiA.application_name,"opposite-order multi-row update");
  const multiAEnd = await transactionEnd(multiA, "P04 opposite-order multi-row A COMMIT");
  const multiTwo = await multiTwoPromise;
  const multiBEnd = await transactionEnd(multiB,"P04 opposite-order multi-row B ROLLBACK","rollback");
  const multiRows = await db.query("select id,parent_id from poc_guard.tasks where user_id=$1 order by id",[multiUser]);
  check("POC-04", "opposite-order multi-row updates serialize and second statement rolls back as a unit", multiOne.ok && multiBlocked && multiAEnd.committed && !multiTwo.ok && multiTwo.sqlstate === "23514" && multiBEnd.status === "ROLLED BACK" && multiRows.rows.filter((r)=>r.parent_id!==null).length===2, { blocked:multiBlocked, second_sqlstate:multiTwo.sqlstate, a_commit_command_tag:multiAEnd.commandTag, b_rollback_command_tag:multiBEnd.commandTag, final_rows:multiRows.rows });
  await multiA.end(); await multiB.end();

  const orderUser = randomUUID();
  for (const id of ["order-a", "order-b", "order-a-child", "order-b-child"]) await addGuardTask(db, orderUser, id);
  const orderA = namedClient("poc-p04-order-a");
  const orderB = namedClient("poc-p04-order-b");
  await orderA.connect(); await orderB.connect(); await orderA.query("begin");
  const orderOne = await outcome(orderA, `with chosen as (
      select id from poc_guard.tasks where user_id=$1 and id in ('order-a-child','order-b-child') order by id asc for update)
    update poc_guard.tasks t set parent_id=case t.id when 'order-a-child' then 'order-a' else 'order-b' end,parent_id_is_number=false
    where t.user_id=$1 and t.id in(select id from chosen)`, [orderUser]);
  await orderB.query("begin");
  const orderTwoPromise = outcome(orderB, `with chosen as (
      select id from poc_guard.tasks where user_id=$1 and id in ('order-a-child','order-b-child') order by id desc for update)
    update poc_guard.tasks t set parent_id=null,parent_id_is_number=null where t.user_id=$1 and t.id in(select id from chosen)`, [orderUser]);
  const orderBlocked = await waitBlocked(observer, orderB.application_name, orderA.application_name, "opposite row-lock ordering");
  const orderAEnd = await transactionEnd(orderA,"P04 row-lock ordering transaction A COMMIT");
  const orderTwo = await orderTwoPromise;
  const orderBEnd = orderTwo.ok
    ? await transactionEnd(orderB,"P04 row-lock ordering transaction B COMMIT")
    : await transactionEnd(orderB,"P04 row-lock ordering transaction B ROLLBACK","rollback");
  const orderRows = await db.query("select id,parent_id from poc_guard.tasks where user_id=$1 and id like 'order-%-child' order by id", [orderUser]);
  check("POC-04", "opposing explicit row acquisition order across multi-row UPDATEs is serialized before row locks", orderOne.ok && orderBlocked && orderTwo.ok && orderAEnd.committed && orderBEnd.committed && orderRows.rows.every((row)=>row.parent_id===null), { first_sqlstate:orderOne.sqlstate, second_sqlstate:orderTwo.sqlstate, a_commit_command_tag:orderAEnd.commandTag, b_commit_command_tag:orderBEnd.commandTag, blocked:orderBlocked, final_rows:orderRows.rows });
  await orderA.end(); await orderB.end();

  // Explicit row locks taken before the graph UPDATE can form a new lock-order cycle.
  const lockUser = randomUUID(); await addGuardTask(db,lockUser,"lock-a"); await addGuardTask(db,lockUser,"lock-b");
  const lockA = namedClient("poc-p04-explicit-a");
  const lockB = namedClient("poc-p04-explicit-b");
  await lockA.connect(); await lockB.connect(); await lockA.query("begin"); await lockB.query("begin");
  await lockA.query("select 1 from poc_guard.tasks where user_id=$1 and id='lock-a' for update",[lockUser]);
  await lockB.query("select 1 from poc_guard.tasks where user_id=$1 and id='lock-b' for update",[lockUser]);
  const lockOnePromise = outcome(lockA,"update poc_guard.tasks set parent_id='lock-a',parent_id_is_number=false where user_id=$1 and id='lock-b'",[lockUser]);
  const lockOneBlocked = await waitBlocked(observer,lockA.application_name,lockB.application_name,"explicit row lock before graph update");
  const lockTwoPromise = outcome(lockB,"update poc_guard.tasks set parent_id='lock-b',parent_id_is_number=false where user_id=$1 and id='lock-a'",[lockUser]);
  const lockCycleObserved = await waitForLockCycle(observer,lockA.application_name,lockB.application_name,"explicit row locks then graph updates");
  const [lockOne,lockTwo] = await Promise.all([lockOnePromise,lockTwoPromise]);
  const lockOneEnd = lockOne.ok ? await transactionEnd(lockA,"P04 explicit row-lock A COMMIT") : await transactionEnd(lockA,"P04 explicit row-lock A ROLLBACK","rollback");
  const lockTwoEnd = lockTwo.ok ? await transactionEnd(lockB,"P04 explicit row-lock B COMMIT") : await transactionEnd(lockB,"P04 explicit row-lock B ROLLBACK","rollback");
  evidence("POC-04","explicit_lock_deadlock_result",{t1_sqlstate:lockOne.sqlstate,t2_sqlstate:lockTwo.sqlstate,t1_command_tag:lockOneEnd.commandTag,t2_command_tag:lockTwoEnd.commandTag,blocked:lockOneBlocked,circular_wait_observed:lockCycleObserved,classification:[lockOne.sqlstate,lockTwo.sqlstate].includes("40P01")?"opposing explicit row-lock deadlock":"no 40P01 observed"});
  const lockGraphRows=await db.query("select user_id,id,id_is_number,parent_id as parent_task_id,parent_id_is_number as parent_task_id_is_number from poc_guard.tasks where user_id=$1 order by id,id_is_number",[lockUser]);
  const lockGraph=analyzeTaskGraph(lockGraphRows.rows);
  check("POC-04","explicit row-lock schedule is distinct from A1/A2 and leaves typed graph acyclic", lockOneBlocked && ([lockOne.sqlstate,lockTwo.sqlstate].includes("40P01") || (lockOne.ok && lockTwo.ok)) && lockGraph.acyclic, { t1_sqlstate:lockOne.sqlstate,t2_sqlstate:lockTwo.sqlstate,circular_wait_observed:lockCycleObserved,typed_graph:lockGraphRows.rows,graph_oracle:lockGraph });
  await lockA.end(); await lockB.end();

  // Replace only the scratch database's per-user row lock trigger with the POC's
  // statement guard. Auth cleanup and the production collection schema stay intact.
  await db.query(`drop trigger if exists tasks_lock_dependency_user on public.tasks;
    create trigger poc_guard_task_insert before insert on public.tasks for each statement execute function poc_guard.bump_singleton_guard();
    create trigger poc_guard_task_update before update of user_id,id,id_is_number,parent_task_id,parent_task_id_is_number on public.tasks for each statement execute function poc_guard.bump_singleton_guard();
    create trigger poc_guard_task_delete before delete on public.tasks for each statement execute function poc_guard.bump_singleton_guard();`);

  async function authDeleteRace(kind, operation) {
    const user = randomUUID();
    const suffix = `${kind}-${operation}-${user.slice(0, 8)}`;
    await db.query("insert into auth.users(id,email,encrypted_password) values ($1,$2,'')", [user, `${user}@example.invalid`]);
    if (kind === "task") {
      await db.query(`insert into public.tasks(user_id,id,id_is_number,created_at,updated_at,title,description,status,priority)
        values($1,$2,false,now(),now(),'Task','','todo','low')`, [user, `auth-race-${suffix}`]);
    } else if (operation === "UPDATE") {
      await db.query(`insert into public.notes(user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned)
        values($1,$2,false,now(),now(),'Note','before','[]'::jsonb,false)`, [user, `auth-race-${suffix}`]);
    }
    const appA = `poc-p04-auth-delete-${suffix}`;
    const appB = `poc-p04-auth-write-${suffix}`;
    const a = namedClient(appA);
    const b = namedClient(appB);
    await a.connect(); await b.connect();
    try {
      await a.query("begin");
      const deleteAuth = await queryEvidence(a, `${suffix} Auth DELETE holds cleanup locks`, "delete from auth.users where id=$1", [user]);
      await b.query("begin");
      await b.query("select count(*) from auth.users");
      let sql;
      let params;
      if (kind === "task" && operation === "INSERT") {
        sql = `insert into public.tasks(user_id,id,id_is_number,created_at,updated_at,title,description,status,priority)
          values($1,$2,false,now(),now(),'Task','','todo','low')`;
        params = [user, `late-${suffix}`];
      } else if (kind === "task" && operation === "UPDATE") {
        sql = "update public.tasks set parent_task_id=null,parent_task_id_is_number=null where user_id=$1 and id=$2";
        params = [user, `auth-race-${suffix}`];
      } else if (kind === "task") {
        sql = "delete from public.tasks where user_id=$1 and id=$2";
        params = [user, `auth-race-${suffix}`];
      } else if (operation === "INSERT") {
        sql = `insert into public.notes(user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned)
          values($1,$2,false,now(),now(),'Note','after','[]'::jsonb,false)`;
        params = [user, `late-${suffix}`];
      } else {
        sql = "update public.notes set content='after' where user_id=$1 and id=$2";
        params = [user, `auth-race-${suffix}`];
      }
      const writer = queryEvidence(b, `${suffix} ${kind} ${operation} competes with Auth DELETE`, sql, params);
      const blocked = await waitBlocked(observer, appB, appA, `${suffix}: Auth DELETE vs ${kind} ${operation}`);
      const authCommit = await transactionEnd(a, `${suffix} Auth DELETE COMMIT`);
      const write = await writer;
      const writeEnd = write.ok
        ? await transactionEnd(b, `${suffix} concurrent write COMMIT`)
        : await transactionEnd(b, `${suffix} concurrent write ROLLBACK`, "rollback");
      const remaining = await db.query(`select (select count(*)::integer from auth.users where id=$1) as auth_users,
        (select count(*)::integer from public.tasks where user_id=$1) as tasks,
        (select count(*)::integer from public.notes where user_id=$1) as notes`, [user]);
      const empty = Object.values(remaining.rows[0]).every((count) => count === 0);
      const expected = kind === "task" && operation === "INSERT" ? !write.ok && write.sqlstate === "23503"
        : kind === "note" && operation === "INSERT" ? !write.ok && write.sqlstate === "23503"
          : write.ok && write.rowCount === 0;
      evidence("POC-04", "auth_delete_race_result", { kind, operation, blocked, auth_delete_sqlstate: deleteAuth.sqlstate, auth_commit_sqlstate: authCommit.sqlstate, auth_commit_command_tag: authCommit.commandTag, writer_sqlstate: write.sqlstate, writer_command_tag: writeEnd.commandTag, writer_row_count: write.rowCount, final_state: remaining.rows[0] });
      check("POC-04", `Auth DELETE vs ${kind} ${operation} serializes without an integrity leak`, deleteAuth.ok && authCommit.committed && blocked && expected && empty && (write.ok ? writeEnd.committed : writeEnd.status === "ROLLED BACK"), { blocked, writer_sqlstate: write.sqlstate, auth_command_tag: authCommit.commandTag, writer_command_tag: writeEnd.commandTag, writer_row_count: write.rowCount, final_state: remaining.rows[0] });
    } finally {
      await transactionEnd(a, `${suffix} auth-delete A cleanup ROLLBACK`, "rollback");
      await transactionEnd(b, `${suffix} auth-delete B cleanup ROLLBACK`, "rollback");
      await a.end(); await b.end();
    }
  }

  for (const operation of ["INSERT", "UPDATE", "DELETE"]) await authDeleteRace("task", operation);
  for (const operation of ["INSERT", "UPDATE"]) await authDeleteRace("note", operation);
}

async function main() {
  const target = nativeTarget(process.env.PPD_PG_URL);
  const admin = new Client({ connectionString: target.url.toString(), application_name: "ppd-architecture-poc-admin" });
  const database = `ppd_poc_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let created = false;
  let runtimeComplete = false;
  let scratchCleanupStatus = "NOT RUN";
  const cleanupFailures = [];
  try {
    await admin.connect();
    const identity = await verifyPostgresIdentity(admin, { mode: "native-postgres", database: "postgres", host: target.host, port: target.port });
    const version = await admin.query("select current_setting('server_version') as server_version, current_setting('server_version_num') as server_version_num");
    evidence("RUNTIME", "identity", { server_version: version.rows[0].server_version, server_version_num: identity.server_version_num, server_addr: identity.server_addr, port: identity.server_port, node: process.version });
    check("RUNTIME", "native server is PostgreSQL 17 on configured loopback", Number(String(identity.server_version_num).slice(0,2)) === 17 && identity.server_port === target.port, { server_version: version.rows[0].server_version, server_version_num: identity.server_version_num, server_addr: identity.server_addr, port: identity.server_port });
    const collision = await admin.query("select 1 from pg_database where datname=$1", [database]);
    if (collision.rowCount) throw new Error(`Refusing to reuse existing scratch database ${database}.`);
    await admin.query(`create database "${database}"`); created = true;
    evidence("RUNTIME","scratch_created",{database,exit_code:0});
    const migrations = (await readdir(migrationsDir)).filter((name)=>name.endsWith(".sql")).sort();
    const harness = resolve(repoRoot,"supabase/tests/native-postgres-harness.sql");
    await psql(process.env,target,database,harness);
    for(const name of migrations) await psql(process.env,target,database,resolve(migrationsDir,name));
    const connection = new URL(target.url.toString()); connection.pathname=`/${database}`;
    scratchConnectionString = connection.toString();
    const db = new Client({connectionString:connection.toString(),application_name:"ppd-architecture-poc-main"});
    const observer = new Client({connectionString:connection.toString(),application_name:"ppd-architecture-poc-observer"});
    await db.connect(); await observer.connect();
    try {
      await db.query(prototypeSql);
      await p01(db,observer);
      await p02(db);
      const baseline = await p03(db,observer);
      evidence("POC-03","summary",{status:baseline.some((r)=>r.graph_has_cycle)?"FAIL":"PASS",results:baseline});
      await db.query(guardSql);
      await p04(db,observer);
    } finally { await observer.end(); await db.end(); }
    runtimeComplete = true;
  } finally {
    if(created) {
      try {
        const terminated = await admin.query("select pg_terminate_backend(pid) from pg_stat_activity where datname=$1 and pid<>pg_backend_pid()",[database]);
        evidence("RUNTIME","scratch_connections_terminated",{database, count:terminated.rowCount});
      } catch (error) {
        cleanupFailures.push(`Could not terminate scratch database connections: ${error.message}`);
      }
      try {
        await admin.query(`drop database "${database}"`);
        const remaining=await admin.query("select count(*)::integer count from pg_database where datname=$1",[database]);
        scratchCleanupStatus = remaining.rows[0].count === 0 ? "PASS" : "FAIL";
        evidence("RUNTIME","scratch_cleanup",{database,drop_exit_code:0,remaining:remaining.rows[0].count,status:scratchCleanupStatus});
        if(remaining.rows[0].count!==0) cleanupFailures.push(`Scratch database ${database} remains after cleanup.`);
      } catch (error) {
        scratchCleanupStatus = "FAIL";
        cleanupFailures.push(`Scratch database drop/inventory failed: ${error.message}`);
        evidence("RUNTIME","scratch_cleanup",{database,drop_exit_code:1,status:"FAIL",message:error.message});
      }
    }
    try {
      await admin.end();
    } catch (error) {
      scratchCleanupStatus = "FAIL";
      cleanupFailures.push(`Admin connection close failed: ${error.message}`);
    }
    const candidateStatus = failed.length ? "FAIL" : unrun.length ? "INCONCLUSIVE" : passed.length ? "PASS" : "NOT RUN";
    const requiredBaseline = ["DB-02/CF-01", "DB-01/CF-03"];
    const baselineStatus = baselineFindings.some((item) => item.status === "FAIL")
      ? "FAIL"
      : requiredBaseline.every((id) => baselineFindings.some((item) => item.id === id && item.status === "PASS"))
        ? "PASS"
        : "INCONCLUSIVE";
    const harnessStatus = cleanupFailures.length || scratchCleanupStatus === "FAIL"
      ? "FAIL"
      : runtimeComplete && scratchCleanupStatus === "PASS"
        ? "PASS"
        : "INCONCLUSIVE";
    const databaseGate = baselineStatus === "FAIL" || candidateStatus === "FAIL" || harnessStatus !== "PASS" ? "FAIL" : "PASS";
    evidence("SUMMARY","summary",{
      suite: "architecture-poc-native",
      terminal: true,
      overall_status:databaseGate,
      baseline_invariant_status:baselineStatus,
      baseline_findings:baselineFindings,
      candidate_prototype_status:candidateStatus,
      harness_execution_status:harnessStatus,
      database_quality_gate:databaseGate,
      assertion_count: passed.length + failed.length,
      assertion_pass_count: passed.length,
      assertion_fail_count: failed.length,
      pass_count:passed.length,
      fail_count:failed.length,
      unrun,
      failures:failed,
      cleanup_failures:cleanupFailures,
      scratch_cleanup_status:scratchCleanupStatus,
      runtime_complete:runtimeComplete,
    });
    if(databaseGate!=="PASS" || cleanupFailures.length) process.exitCode=1;
  }
}

main().catch((error)=>{
  evidence("SUMMARY","fatal",{status:"INCONCLUSIVE",message:error.message});
  console.error(`FAIL: ${error.stack??error.message}`);
  process.exitCode=1;
});
