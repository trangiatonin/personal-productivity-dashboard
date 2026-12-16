import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import pg from "pg";
import { validateDatabaseTestTarget, verifyPostgresIdentity } from "./database-safety.mjs";

const { Client } = pg;
const connectionString = process.env.SUPABASE_DB_URL;
const evidencePath = process.env.PPD_EVIDENCE_LOG;
const reports = new Map();
let sequence = 0;

if (evidencePath) mkdirSync(dirname(evidencePath), { recursive: true });

function evidence(scenario, event, details = {}) {
  const entry = {
    sequence: ++sequence,
    at: new Date().toISOString(),
    scenario,
    event,
    ...details,
  };
  const line = `EVIDENCE ${JSON.stringify(entry)}`;
  console.log(line);
  if (evidencePath) appendFileSync(evidencePath, `${JSON.stringify(entry)}\n`, "utf8");
}

function errorDetails(error) {
  return {
    name: error?.name,
    message: error?.message,
    sqlstate: error?.code ?? null,
    severity: error?.severity ?? null,
    detail: error?.detail ?? null,
    hint: error?.hint ?? null,
    constraint: error?.constraint ?? null,
  };
}

class ScenarioIssue extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function requireEvidence(condition, message, details = {}) {
  if (!condition) throw new ScenarioIssue("INCONCLUSIVE", message, details);
}

function requireInvariant(condition, message, details = {}) {
  if (!condition) throw new ScenarioIssue("FAIL", message, details);
}

function safeConnectionTarget() {
  requireEvidence(Boolean(connectionString), "SUPABASE_DB_URL is not set");
  let parsed;
  try {
    parsed = validateDatabaseTestTarget(connectionString);
  } catch (error) {
    throw new ScenarioIssue("INCONCLUSIVE", `Refusing an unverified test database: ${error.message}`);
  }
  return {
    host: parsed.host,
    port: parsed.port,
    database: parsed.database,
    mode: parsed.mode,
  };
}

function client(applicationName) {
  const connection = new Client({
    connectionString,
    application_name: applicationName,
  });
  connection.application_name = applicationName;
  return connection;
}

async function queryEvidence(connection, scenario, transaction, label, sql, params = []) {
  const startAt = new Date().toISOString();
  const started = performance.now();
  evidence(scenario, "sql_start", {
    transaction,
    label,
    application_name: connection.application_name,
    backend_pid: connection.processID,
    sql,
    params,
    start_at: startAt,
  });
  try {
    const result = await connection.query(sql, params);
    evidence(scenario, "sql_end", {
      transaction,
      label,
      application_name: connection.application_name,
      backend_pid: connection.processID,
      end_at: new Date().toISOString(),
      elapsed_ms: Math.round(performance.now() - started),
      sqlstate: null,
      row_count: result.rowCount,
      rows: result.rows,
    });
    return { ok: true, result };
  } catch (error) {
    evidence(scenario, "sql_error", {
      transaction,
      label,
      application_name: connection.application_name,
      backend_pid: connection.processID,
      end_at: new Date().toISOString(),
      elapsed_ms: Math.round(performance.now() - started),
      ...errorDetails(error),
    });
    return { ok: false, error };
  }
}

async function successfulQuery(connection, scenario, transaction, label, sql, params = []) {
  const outcome = await queryEvidence(connection, scenario, transaction, label, sql, params);
  requireEvidence(outcome.ok, `${label} failed before the scenario was established`, {
    error: outcome.error ? errorDetails(outcome.error) : null,
  });
  return outcome.result;
}

async function openScenario(scenario) {
  const target = safeConnectionTarget();
  const token = randomUUID().replaceAll("-", "").slice(0, 8);
  const userId = randomUUID();
  const observer = client(`ppd4531-${scenario.toLowerCase()}-obs-${token}`);
  const transactionA = client(`ppd4531-${scenario.toLowerCase()}-a-${token}`);
  const transactionB = client(`ppd4531-${scenario.toLowerCase()}-b-${token}`);
  const connections = [observer, transactionA, transactionB];

  try {
    await Promise.all(connections.map((connection) => connection.connect()));
    for (const connection of connections) {
      await connection.query("set statement_timeout = '12000ms'");
      await connection.query("set deadlock_timeout = '2000ms'");
    }
    await observer.query("set statement_timeout = '5000ms'");
    const identity = await observer.query(
      "select current_database() as database, current_user as user_name, inet_server_addr()::text as server_addr, inet_server_port() as server_port, current_setting('server_version_num')::integer as server_version_num, version() as version, pg_postmaster_start_time()::text as postmaster_start",
    );
    const row = identity.rows[0];
    const serverAddress = row.server_addr?.split("/")[0];
    try {
      await verifyPostgresIdentity(observer, target);
    } catch (error) {
      throw new ScenarioIssue("INCONCLUSIVE", `Connected PostgreSQL identity could not be verified: ${error.message}`, row);
    }
    requireEvidence(
      serverAddress === target.host || (target.mode === "local-supabase" && /^10\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(serverAddress ?? "")),
      "Connected PostgreSQL server is not the approved loopback or local test-container address",
      row,
    );
    requireEvidence(row.database === target.database, "Connected database does not match SUPABASE_DB_URL", {
      expected_database: target.database,
      observed_database: row.database,
    });
    evidence(scenario, "connection_identity", {
      target,
      observed: row,
      session_settings: {
        transaction_statement_timeout_ms: 12000,
        deadlock_timeout_ms: 2000,
        observer_statement_timeout_ms: 5000,
        scenario_test_timeout_ms: 45000,
      },
      sessions: connections.map((connection) => ({
        application_name: connection.application_name,
        backend_pid: connection.processID,
      })),
    });
    return {
      scenario,
      target,
      userId,
      observer,
      transactionA,
      transactionB,
      connections,
      pending: [],
    };
  } catch (error) {
    await Promise.all(connections.map((connection) => connection.end().catch(() => {})));
    throw error;
  }
}

async function addUser(context, scenario) {
  await successfulQuery(
    context.observer,
    scenario,
    "fixture",
    "insert auth user fixture",
    "insert into auth.users (id, aud, role, email, encrypted_password) values ($1, 'authenticated', 'authenticated', $2, '')",
    [context.userId, `${context.userId}@example.invalid`],
  );
}

function buildTaskInsert(userId, tasks) {
  const params = [];
  const values = tasks.map((task) => {
    const base = params.length + 1;
    params.push(userId, task.id, task.title ?? task.id, task.parentId ?? null, task.parentId === null || task.parentId === undefined ? null : false);
    return `($${base}::uuid, $${base + 1}::text, false, clock_timestamp(), clock_timestamp(), $${base + 2}::text, '', 'todo', 'low', $${base + 3}::text, $${base + 4}::boolean)`;
  });
  return {
    sql: `insert into public.tasks (user_id, id, id_is_number, created_at, updated_at, title, description, status, priority, parent_task_id, parent_task_id_is_number) values\n  ${values.join(",\n  ")}`,
    params,
  };
}

async function addTasks(context, scenario, tasks) {
  const fixture = buildTaskInsert(context.userId, tasks);
  evidence(scenario, "fixture", { rows: tasks, sql: fixture.sql, params: fixture.params });
  await successfulQuery(context.observer, scenario, "fixture", "insert task fixtures", fixture.sql, fixture.params);
}

async function beginTransaction(connection, scenario, transaction) {
  await successfulQuery(connection, scenario, transaction, "begin read committed", "begin isolation level read committed");
  const xid = await successfulQuery(connection, scenario, transaction, "capture transaction id", "select txid_current()::text as transaction_id, pg_backend_pid() as backend_pid");
  evidence(scenario, "transaction_started", {
    transaction,
    application_name: connection.application_name,
    ...xid.rows[0],
    at: new Date().toISOString(),
  });
}

function launchQuery(context, connection, scenario, transaction, label, sql, params = []) {
  const pending = queryEvidence(connection, scenario, transaction, label, sql, params);
  context.pending.push(pending);
  return pending;
}

const lockSnapshotSql = `
select a.application_name, a.pid, a.state, a.wait_event_type, a.wait_event,
       a.xact_start::text as xact_start, a.query_start::text as query_start,
       a.query, pg_blocking_pids(a.pid) as blocking_pids,
       coalesce((
         select jsonb_agg(jsonb_build_object(
           'locktype', l.locktype, 'mode', l.mode, 'granted', l.granted,
           'fastpath', l.fastpath, 'relation', l.relation::regclass::text,
           'page', l.page, 'tuple', l.tuple, 'virtualxid', l.virtualxid::text,
           'transactionid', l.transactionid::text, 'classid', l.classid::text,
           'objid', l.objid::text, 'objsubid', l.objsubid,
           'waitstart', l.waitstart::text
         ) order by l.locktype, l.granted desc)
         from pg_locks l where l.pid = a.pid
       ), '[]'::jsonb) as locks
from pg_stat_activity a
where a.application_name = any($1::text[])
order by a.application_name`;

async function lockSnapshot(context, scenario, applications) {
  const result = await context.observer.query(lockSnapshotSql, [applications]);
  return result.rows;
}

async function waitForLockState(context, scenario, label, applications, predicate, timeoutMs = 6000) {
  evidence(scenario, "lock_observer_started", {
    label,
    observer_application_name: context.observer.application_name,
    sql: lockSnapshotSql,
    applications,
    timeout_ms: timeoutMs,
    polling_note: "Each interval re-queries pg_stat_activity, pg_blocking_pids(), and pg_locks; no sleep is used as proof.",
  });
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + timeoutMs;
  let lastSnapshot = [];
  let probes = 0;
  while (Date.now() < deadline) {
    probes += 1;
    try {
      lastSnapshot = await lockSnapshot(context, scenario, applications);
    } catch (error) {
      throw new ScenarioIssue("INCONCLUSIVE", `${label}: lock observer query failed`, errorDetails(error));
    }
    if (predicate(lastSnapshot)) {
      evidence(scenario, "lock_state_observed", {
        label,
        started_at: startedAt,
        observed_at: new Date().toISOString(),
        elapsed_ms: Date.now() - Date.parse(startedAt),
        probes,
        activities_and_locks: lastSnapshot,
      });
      return lastSnapshot;
    }
    await delay(20);
  }
  evidence(scenario, "lock_state_timeout", {
    label,
    started_at: startedAt,
    observed_at: new Date().toISOString(),
    timeout_ms: timeoutMs,
    probes,
    last_activities_and_locks: lastSnapshot,
  });
  return null;
}

function activity(snapshot, applicationName) {
  return snapshot.find((item) => item.application_name === applicationName);
}

function isBlockedBy(snapshot, waiterName, blockerPid) {
  const waiter = activity(snapshot, waiterName);
  return Boolean(
    waiter?.wait_event_type === "Lock"
      && waiter.blocking_pids?.includes(blockerPid),
  );
}

function hasAdvisoryLock(snapshot, applicationName, granted) {
  const row = activity(snapshot, applicationName);
  return Boolean(row?.locks?.some((lock) => lock.locktype === "advisory" && lock.granted === granted));
}

async function cleanupScenario(context) {
  if (!context) return;
  const appNames = context.connections.map((connection) => connection.application_name);
  try {
    const active = await context.observer.query(
      "select pid, application_name from pg_stat_activity where application_name = any($1::text[]) and state = 'active'",
      [appNames],
    );
    for (const row of active.rows) {
      evidence(context.scenario, "cleanup_cancel_active_query", row);
      await context.observer.query("select pg_cancel_backend($1)", [row.pid]).catch(() => {});
    }
  } catch {
    // Closing the transaction clients below still releases their locks.
  }
  await Promise.all(context.pending);
  for (const [label, connection] of [["A", context.transactionA], ["B", context.transactionB]]) {
    await connection.query("rollback").catch(() => {});
    evidence(context.scenario, "cleanup_rollback", {
      transaction: label,
      application_name: connection.application_name,
      backend_pid: connection.processID,
      at: new Date().toISOString(),
    });
  }
  const deletion = await queryEvidence(
    context.observer,
    context.scenario,
    "cleanup",
    "delete auth user fixture and cascaded test rows",
    "delete from auth.users where id = $1",
    [context.userId],
  );
  evidence(context.scenario, "cleanup_complete", {
    user_id: context.userId,
    deleted_auth_user: deletion.ok,
    at: new Date().toISOString(),
  });
  await Promise.all(context.connections.map((connection) => connection.end().catch(() => {})));
}

async function noteAndTargetState(context, scenario, targetId, noteId) {
  const result = await successfulQuery(
    context.observer,
    scenario,
    "postcondition",
    "check target and note state",
    `select
       (select count(*)::integer from public.tasks where user_id = $1 and id = $2 and id_is_number = false) as target_count,
       (select count(*)::integer from public.notes where user_id = $1 and id = $3 and id_is_number = false) as note_count,
       (select jsonb_build_object(
          'linked_entity_type', linked_entity_type,
          'linked_entity_id', linked_entity_id,
          'linked_entity_id_is_number', linked_entity_id_is_number
        ) from public.notes where user_id = $1 and id = $3 and id_is_number = false) as note_state,
       (select count(*)::integer from public.notes n
          where n.user_id = $1 and n.id = $3 and n.id_is_number = false
            and n.linked_entity_type = 'tasks'
            and not exists (select 1 from public.tasks t where t.user_id = n.user_id and t.id = n.linked_entity_id and t.id_is_number = n.linked_entity_id_is_number)
       ) as dangling_note_count`,
    [context.userId, targetId, noteId],
  );
  return result.rows[0];
}

async function finishTransaction(context, connection, scenario, transaction, outcome) {
  if (outcome?.ok) {
    return queryEvidence(connection, scenario, transaction, "commit", "commit");
  }
  return queryEvidence(connection, scenario, transaction, "rollback", "rollback");
}

function registerScenario(id, description, body) {
  test(`${id} — ${description}`, { timeout: 45000 }, async (testContext) => {
    let result;
    try {
      result = await body();
    } catch (error) {
      result = {
        status: error instanceof ScenarioIssue ? error.status : "INCONCLUSIVE",
        reason: error.message,
        details: error instanceof ScenarioIssue ? error.details : errorDetails(error),
      };
    }
    reports.set(id, result);
    evidence(id, "scenario_result", result);
    testContext.diagnostic(`${id}: ${result.status} — ${result.reason}`);
    if (result.status === "INCONCLUSIVE") testContext.skip(`INCONCLUSIVE: ${result.reason}`);
    if (result.status === "FAIL") assert.fail(`${id}: ${result.reason}`);
  });
}

async function runNoteDeleteRace(scenario, updateExistingNote) {
  let context;
  let transactionAOutcome;
  let transactionBOutcome;
  try {
    context = await openScenario(scenario);
    await addUser(context, scenario);
    const deleteTarget = "delete-target";
    const oldTarget = "old-target";
    const noteId = updateExistingNote ? "move-note" : "insert-note";
    await addTasks(context, scenario, updateExistingNote
      ? [{ id: oldTarget }, { id: deleteTarget }]
      : [{ id: deleteTarget }]);
    if (updateExistingNote) {
      const noteSql = `insert into public.notes
        (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned,
         linked_entity_type, linked_entity_id, linked_entity_id_is_number)
        values ($1, $2, false, clock_timestamp(), clock_timestamp(), 'move fixture', '', '[]'::jsonb, false, 'tasks', $3, false)`;
      evidence(scenario, "fixture", { note_id: noteId, original_target: oldTarget, new_target: deleteTarget, sql: noteSql, params: [context.userId, noteId, oldTarget] });
      await successfulQuery(context.observer, scenario, "fixture", "insert existing note fixture", noteSql, [context.userId, noteId, oldTarget]);
    }

    await beginTransaction(context.transactionA, scenario, "A");
    const lockSql = "select id from public.tasks where user_id = $1 and id = $2 and id_is_number = false for update";
    const locked = await successfulQuery(context.transactionA, scenario, "A", "A locks delete target row first", lockSql, [context.userId, deleteTarget]);
    requireEvidence(locked.rowCount === 1, "Transaction A did not lock the expected target row");

    await beginTransaction(context.transactionB, scenario, "B");
    let noteSql;
    let noteParams;
    if (updateExistingNote) {
      noteSql = `update public.notes
        set linked_entity_type = 'tasks', linked_entity_id = $3, linked_entity_id_is_number = false
        where user_id = $1 and id = $2 and id_is_number = false`;
      noteParams = [context.userId, noteId, deleteTarget];
    } else {
      noteSql = `insert into public.notes
        (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned,
         linked_entity_type, linked_entity_id, linked_entity_id_is_number)
        values ($1, $2, false, clock_timestamp(), clock_timestamp(), 'insert fixture', '', '[]'::jsonb, false, 'tasks', $3, false)`;
      noteParams = [context.userId, noteId, deleteTarget];
    }
    const noteAttempt = launchQuery(context, context.transactionB, scenario, "B", updateExistingNote ? "B updates note target" : "B inserts linked note", noteSql, noteParams);
    const beforeDelete = await waitForLockState(
      context,
      scenario,
      "B has advisory lock and waits on A's target row lock",
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID)
        && hasAdvisoryLock(snapshot, context.transactionB.application_name, true),
      6000,
    );
    requireEvidence(beforeDelete, "Could not prove B held the reference advisory lock while blocked by A's target row lock");

    const deleteSql = "delete from public.tasks where user_id = $1 and id = $2 and id_is_number = false";
    const deleteAttempt = launchQuery(context, context.transactionA, scenario, "A", "A deletes target after B holds advisory lock", deleteSql, [context.userId, deleteTarget]);
    const deadlockCycle = await waitForLockState(
      context,
      scenario,
      "A waits on B advisory lock while B waits on A row transaction",
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionA.application_name, context.transactionB.processID)
        && isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID),
      7000,
    );

    [transactionAOutcome, transactionBOutcome] = await Promise.all([deleteAttempt, noteAttempt]);
    await Promise.all([
      finishTransaction(context, context.transactionA, scenario, "A", transactionAOutcome),
      finishTransaction(context, context.transactionB, scenario, "B", transactionBOutcome),
    ]);
    const state = await noteAndTargetState(context, scenario, deleteTarget, noteId);
    evidence(scenario, "data_integrity_result", {
      target_id: deleteTarget,
      note_id: noteId,
      state,
      invariant: state.dangling_note_count === 0,
    });
    requireInvariant(Number(state.dangling_note_count) === 0, "A1/A2 left a dangling note reference", { state });

    const sqlstates = [transactionAOutcome, transactionBOutcome]
      .filter((outcome) => !outcome.ok)
      .map((outcome) => outcome.error?.code ?? null);
    const deadlockOccurred = sqlstates.includes("40P01");
    evidence(scenario, "race_outcomes", {
      transaction_a_sqlstate: transactionAOutcome.ok ? null : transactionAOutcome.error?.code ?? null,
      transaction_b_sqlstate: transactionBOutcome.ok ? null : transactionBOutcome.error?.code ?? null,
      deadlock_cycle_observed: Boolean(deadlockCycle),
      final_state: state,
    });
    if (deadlockOccurred && deadlockCycle) {
      return {
        status: "FAIL",
        reason: "Reproduced SQLSTATE 40P01 after proving the advisory-lock/target-row-lock inversion; referential data stayed intact.",
        details: { sqlstates, final_state: state },
      };
    }
    if (deadlockOccurred || !deadlockCycle) {
      return {
        status: "INCONCLUSIVE",
        reason: "The complete lock cycle and its SQLSTATE were not both captured.",
        details: { sqlstates, deadlock_cycle_observed: Boolean(deadlockCycle), final_state: state },
      };
    }
    return {
      status: "PASS",
      reason: "Both operations completed without a lock-order deadlock and the note-target invariant held.",
      details: { sqlstates, final_state: state },
    };
  } finally {
    await cleanupScenario(context);
  }
}

registerScenario("A1", "Note INSERT vs target DELETE", () => runNoteDeleteRace("A1", false));
registerScenario("A2", "Note UPDATE vs target DELETE", () => runNoteDeleteRace("A2", true));

registerScenario("B1", "Concurrent UPDATE on different tasks of one user", async () => {
  let context;
  try {
    context = await openScenario("B1");
    await addUser(context, "B1");
    await addTasks(context, "B1", [
      { id: "task-a" }, { id: "task-b" }, { id: "root-a" }, { id: "root-b" },
    ]);
    await beginTransaction(context.transactionA, "B1", "A");
    const updateA = "update public.tasks set parent_task_id = $3, parent_task_id_is_number = false where user_id = $1 and id = $2 and id_is_number = false returning id";
    const outcomeA = await successfulQuery(context.transactionA, "B1", "A", "A updates task-a dependency", updateA, [context.userId, "task-a", "root-a"]);
    requireEvidence(outcomeA.rowCount === 1, "Transaction A did not update task-a");
    await beginTransaction(context.transactionB, "B1", "B");
    const updateB = "update public.tasks set parent_task_id = $3, parent_task_id_is_number = false where user_id = $1 and id = $2 and id_is_number = false returning id";
    const updateBPromise = launchQuery(context, context.transactionB, "B1", "B", "B updates different task-b dependency", updateB, [context.userId, "task-b", "root-b"]);
    const blocked = await waitForLockState(
      context,
      "B1",
      "B waits on the same-user advisory lock before dependency update",
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID)
        && activity(snapshot, context.transactionB.application_name)?.wait_event === "advisory"
        && hasAdvisoryLock(snapshot, context.transactionA.application_name, true)
        && hasAdvisoryLock(snapshot, context.transactionB.application_name, false),
      6000,
    );
    const commitA = await queryEvidence(context.transactionA, "B1", "A", "commit A dependency update", "commit");
    const outcomeB = await updateBPromise;
    await finishTransaction(context, context.transactionB, "B1", "B", outcomeB);
    const finalRows = await successfulQuery(
      context.observer,
      "B1",
      "postcondition",
      "read final task dependencies",
      "select id, parent_task_id from public.tasks where user_id = $1 and id = any($2::text[]) order by id",
      [context.userId, ["task-a", "task-b"]],
    );
    evidence("B1", "data_integrity_result", { rows: finalRows.rows });
    const expected = JSON.stringify([{ id: "task-a", parent_task_id: "root-a" }, { id: "task-b", parent_task_id: "root-b" }]);
    const actual = JSON.stringify(finalRows.rows);
    requireInvariant(commitA.ok && outcomeB.ok && actual === expected, "B1 concurrent updates did not both commit their independent dependencies", { expected, actual });
    requireEvidence(blocked, "B1 did not capture the advisory wait state");
    return { status: "PASS", reason: "B waited on the per-user advisory lock, both updates committed, and no deadlock occurred.", details: { final_rows: finalRows.rows } };
  } finally {
    await cleanupScenario(context);
  }
});

function buildMultiUpdate(userId, changes) {
  const params = [];
  const values = changes.map(({ id, parentId }) => {
    const base = params.length + 1;
    params.push(id, parentId, false);
    return `($${base}::text, $${base + 1}::text, $${base + 2}::boolean)`;
  });
  params.push(userId);
  return {
    sql: `update public.tasks as t
set parent_task_id = v.parent_task_id,
    parent_task_id_is_number = v.parent_task_id_is_number
from (values ${values.join(", ")}) as v(id, parent_task_id, parent_task_id_is_number)
where t.user_id = $${params.length}::uuid and t.id = v.id and t.id_is_number = false
returning t.id`,
    params,
  };
}

registerScenario("B2", "Concurrent multi-row UPDATE and dependency graph validation", async () => {
  let context;
  try {
    context = await openScenario("B2");
    await addUser(context, "B2");
    await addTasks(context, "B2", [
      { id: "left-a" }, { id: "left-b" }, { id: "right-c" }, { id: "right-d" },
    ]);
    await beginTransaction(context.transactionA, "B2", "A");
    const updateA = buildMultiUpdate(context.userId, [
      { id: "left-b", parentId: "left-a" },
      { id: "right-c", parentId: "right-d" },
    ]);
    evidence("B2", "transaction_schedule", { transaction: "A", step: "multi-row UPDATE of left-b and right-c", sql: updateA.sql, params: updateA.params });
    const outcomeA = await successfulQuery(context.transactionA, "B2", "A", "A multi-row UPDATE", updateA.sql, updateA.params);
    requireEvidence(outcomeA.rowCount === 2, "Transaction A did not update both rows");

    await beginTransaction(context.transactionB, "B2", "B");
    const updateB = buildMultiUpdate(context.userId, [
      { id: "left-a", parentId: "left-b" },
      { id: "right-d", parentId: "right-c" },
    ]);
    evidence("B2", "transaction_schedule", { transaction: "B", step: "multi-row UPDATE of left-a and right-d, which would close two cycles after A", sql: updateB.sql, params: updateB.params });
    const updateBPromise = launchQuery(context, context.transactionB, "B2", "B", "B multi-row UPDATE", updateB.sql, updateB.params);
    const blocked = await waitForLockState(
      context,
      "B2",
      "B multi-row UPDATE waits on A same-user advisory lock",
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID)
        && activity(snapshot, context.transactionB.application_name)?.wait_event === "advisory"
        && hasAdvisoryLock(snapshot, context.transactionA.application_name, true)
        && hasAdvisoryLock(snapshot, context.transactionB.application_name, false),
      6000,
    );
    const commitA = await queryEvidence(context.transactionA, "B2", "A", "commit A multi-row dependency update", "commit");
    const outcomeB = await updateBPromise;
    await finishTransaction(context, context.transactionB, "B2", "B", outcomeB);
    const finalRows = await successfulQuery(
      context.observer,
      "B2",
      "postcondition",
      "read all four task dependencies",
      "select id, parent_task_id from public.tasks where user_id = $1 and id = any($2::text[]) order by id",
      [context.userId, ["left-a", "left-b", "right-c", "right-d"]],
    );
    const graphCheck = await queryEvidence(context.observer, "B2", "postcondition", "assert final graph is acyclic", "select private.assert_task_graph_acyclic($1::uuid)", [context.userId]);
    evidence("B2", "data_integrity_result", { rows: finalRows.rows, graph_is_acyclic: graphCheck.ok });
    const expectedRows = [
      { id: "left-a", parent_task_id: null },
      { id: "left-b", parent_task_id: "left-a" },
      { id: "right-c", parent_task_id: "right-d" },
      { id: "right-d", parent_task_id: null },
    ];
    requireInvariant(commitA.ok && outcomeB.error?.code === "23514" && graphCheck.ok
      && JSON.stringify(finalRows.rows) === JSON.stringify(expectedRows),
    "B2 did not atomically reject the second multi-row UPDATE that would create cycles", {
      transaction_b_sqlstate: outcomeB.ok ? null : outcomeB.error?.code,
      expected_rows: expectedRows,
      actual_rows: finalRows.rows,
      graph_check_ok: graphCheck.ok,
    });
    requireEvidence(blocked, "B2 did not capture the advisory wait state");
    return { status: "PASS", reason: "The second multi-row UPDATE serialized, returned SQLSTATE 23514, and left the first acyclic graph intact.", details: { transaction_b_sqlstate: outcomeB.error.code, final_rows: finalRows.rows } };
  } finally {
    await cleanupScenario(context);
  }
});

async function attemptCycleInsert(context, label, tasks, expectedState) {
  await beginTransaction(context.transactionA, "B3", label);
  const fixture = buildTaskInsert(context.userId, tasks);
  evidence("B3", "cycle_insert_fixture", { subscenario: label, tasks, sql: fixture.sql, params: fixture.params, expected_sqlstate: expectedState });
  const outcome = await queryEvidence(context.transactionA, "B3", label, "attempt multi-row cycle INSERT", fixture.sql, fixture.params);
  const sqlstate = outcome.ok ? null : outcome.error?.code ?? null;
  evidence("B3", "cycle_insert_result", { subscenario: label, sqlstate, expected_sqlstate: expectedState, error: outcome.ok ? null : errorDetails(outcome.error) });
  if (outcome.ok) await queryEvidence(context.transactionA, "B3", label, "unexpected INSERT cleanup rollback", "rollback");
  else await queryEvidence(context.transactionA, "B3", label, "rollback rejected cycle INSERT", "rollback");
  const ids = tasks.map((task) => task.id);
  const rows = await successfulQuery(context.observer, "B3", "postcondition", `check ${label} inserted no rows`, "select id from public.tasks where user_id = $1 and id = any($2::text[]) order by id", [context.userId, ids]);
  requireInvariant(sqlstate === expectedState && rows.rowCount === 0, `${label} returned the wrong SQLSTATE or left partial rows`, {
    observed_sqlstate: sqlstate,
    expected_sqlstate: expectedState,
    rows: rows.rows,
  });
}

registerScenario("B3", "Multi-row INSERT: self, two-node, three-node, and concurrent cycles", async () => {
  let context;
  try {
    context = await openScenario("B3");
    await addUser(context, "B3");
    await attemptCycleInsert(context, "self-cycle", [{ id: "self", parentId: "self" }], "23514");
    await attemptCycleInsert(context, "two-node-cycle", [
      { id: "two-a", parentId: "two-b" }, { id: "two-b", parentId: "two-a" },
    ], "23514");
    await attemptCycleInsert(context, "three-node-cycle", [
      { id: "three-a", parentId: "three-b" },
      { id: "three-b", parentId: "three-c" },
      { id: "three-c", parentId: "three-a" },
    ], "23514");

    await beginTransaction(context.transactionA, "B3", "concurrent-A");
    const gateRows = [{ id: "gate-parent" }, { id: "gate-child", parentId: "gate-parent" }];
    const gateFixture = buildTaskInsert(context.userId, gateRows);
    evidence("B3", "transaction_schedule", { transaction: "A", step: "multi-row INSERT valid gate rows while retaining user advisory lock", sql: gateFixture.sql, params: gateFixture.params });
    const gateInsert = await successfulQuery(context.transactionA, "B3", "concurrent-A", "A multi-row INSERT gate rows", gateFixture.sql, gateFixture.params);
    requireEvidence(gateInsert.rowCount === 2, "Transaction A did not insert both gate rows");

    await beginTransaction(context.transactionB, "B3", "concurrent-B");
    const cycleRows = [
      { id: "race-a", parentId: "race-b" }, { id: "race-b", parentId: "race-a" },
    ];
    const cycleFixture = buildTaskInsert(context.userId, cycleRows);
    evidence("B3", "transaction_schedule", { transaction: "B", step: "multi-row INSERT forming a two-node cycle, blocked behind A", sql: cycleFixture.sql, params: cycleFixture.params });
    const cycleInsert = launchQuery(context, context.transactionB, "B3", "concurrent-B", "B multi-row cycle INSERT", cycleFixture.sql, cycleFixture.params);
    const blocked = await waitForLockState(
      context,
      "B3",
      "B cycle INSERT waits on A same-user advisory lock",
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID)
        && activity(snapshot, context.transactionB.application_name)?.wait_event === "advisory"
        && hasAdvisoryLock(snapshot, context.transactionA.application_name, true)
        && hasAdvisoryLock(snapshot, context.transactionB.application_name, false),
      6000,
    );
    const commitA = await queryEvidence(context.transactionA, "B3", "concurrent-A", "commit gate multi-row INSERT", "commit");
    const outcomeB = await cycleInsert;
    await finishTransaction(context, context.transactionB, "B3", "concurrent-B", outcomeB);
    const resultRows = await successfulQuery(
      context.observer,
      "B3",
      "postcondition",
      "read concurrent INSERT final rows",
      "select id, parent_task_id from public.tasks where user_id = $1 and id = any($2::text[]) order by id",
      [context.userId, ["gate-parent", "gate-child", "race-a", "race-b"]],
    );
    const graphCheck = await queryEvidence(context.observer, "B3", "postcondition", "assert concurrent INSERT result is acyclic", "select private.assert_task_graph_acyclic($1::uuid)", [context.userId]);
    evidence("B3", "data_integrity_result", {
      rows: resultRows.rows,
      cycle_insert_sqlstate: outcomeB.ok ? null : outcomeB.error?.code,
      graph_is_acyclic: graphCheck.ok,
    });
    const expectedRows = [
      { id: "gate-child", parent_task_id: "gate-parent" },
      { id: "gate-parent", parent_task_id: null },
    ];
    requireInvariant(commitA.ok && outcomeB.error?.code === "23514" && graphCheck.ok
      && JSON.stringify(resultRows.rows) === JSON.stringify(expectedRows),
    "Concurrent multi-row INSERT did not reject the cycle atomically", {
      blocked_state_observed: Boolean(blocked),
      cycle_insert_sqlstate: outcomeB.ok ? null : outcomeB.error?.code,
      expected_rows: expectedRows,
      actual_rows: resultRows.rows,
      graph_check_ok: graphCheck.ok,
    });
    requireEvidence(blocked, "B3 concurrent INSERT did not capture the advisory wait state");
    return {
      status: "PASS",
      reason: "Self, two-node, three-node, and concurrent multi-row cycles were rejected with SQLSTATE 23514; no partial rows remained.",
      details: { concurrent_sqlstate: outcomeB.error.code, final_rows: resultRows.rows },
    };
  } finally {
    await cleanupScenario(context);
  }
});

test("A1–B3 scenario summary", () => {
  const summary = [...reports.entries()].map(([id, result]) => ({ id, status: result.status, reason: result.reason }));
  const inconclusive = summary.filter((item) => item.status === "INCONCLUSIVE");
  const failures = summary.filter((item) => item.status === "FAIL");
  evidence("SUMMARY", "scenario_status_summary", {
    scenarios: summary,
    pass_count: summary.filter((item) => item.status === "PASS").length,
    fail_count: failures.length,
    inconclusive_count: inconclusive.length,
  });
  assert.equal(inconclusive.length, 0, `INCONCLUSIVE scenarios: ${inconclusive.map((item) => item.id).join(", ")}`);
  assert.equal(failures.length, 0, `FAIL scenarios: ${failures.map((item) => item.id).join(", ")}`);
});
