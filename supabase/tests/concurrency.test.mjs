import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import pg from "pg";
import { validateDatabaseTestTarget, verifyPostgresIdentity } from "./database-safety.mjs";
import { classifyTransactionEnd } from "./transaction-outcome.mjs";
import { analyzeTaskGraph } from "./task-graph-oracle.mjs";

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
      command_tag: result.command ?? null,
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
  const contextId = randomUUID();
  const token = randomUUID().replaceAll("-", "").slice(0, 8);
  const userId = randomUUID();
  const observer = client(`ppd4531-${scenario.toLowerCase()}-obs-${token}`);
  const transactionA = client(`ppd4531-${scenario.toLowerCase()}-a-${token}`);
  const transactionB = client(`ppd4531-${scenario.toLowerCase()}-b-${token}`);
  const connections = [observer, transactionA, transactionB];
  evidence(scenario, "context_open", {
    context_id: contextId,
    expected_connections: connections.map((connection) => connection.application_name),
    at: new Date().toISOString(),
  });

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
      context_id: contextId,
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
      contextId,
      target,
      userId,
      observer,
      transactionA,
      transactionB,
      connections,
      pending: [],
    };
  } catch (error) {
    const endings = await Promise.allSettled(connections.map((connection) => connection.end()));
    const cleanupFailures = endings.flatMap((result, index) => result.status === "rejected"
      ? [`${connections[index].application_name}: ${result.reason?.message ?? result.reason}`]
      : []);
    evidence(scenario, "cleanup_complete", {
      context_id: contextId,
      inventory_verified: true,
      inventory_clear: true,
      remaining_fixture_rows: { auth_users: 0, tasks: 0, habits: 0, goals: 0, notes: 0, finance: 0, projects: 0 },
      expected_connections: connections.map((connection) => connection.application_name),
      inventory_scope: "scenario setup did not complete and no fixtures were created",
      connections_closed: cleanupFailures.length === 0,
      closed_connections: connections.filter((connection, index) => endings[index]?.status === "fulfilled").map((connection) => connection.application_name),
      status: cleanupFailures.length ? "FAIL" : "PASS",
      failures: cleanupFailures,
      at: new Date().toISOString(),
    });
    if (cleanupFailures.length) throw new AggregateError([error, ...cleanupFailures.map((message) => new Error(message))], "Scenario setup and connection cleanup failed.");
    throw error;
  }
}

async function addUser(context, scenario, userId = context.userId) {
  await successfulQuery(
    context.observer,
    scenario,
    "fixture",
    "insert auth user fixture",
    "insert into auth.users (id, aud, role, email, encrypted_password) values ($1, 'authenticated', 'authenticated', $2, '')",
    [userId, `${userId}@example.invalid`],
  );
}

function buildTaskInsert(userId, tasks) {
  const params = [];
  const values = tasks.map((task) => {
    const base = params.length + 1;
    params.push(
      userId,
      task.id,
      task.idIsNumber ?? false,
      task.title ?? task.id,
      task.parentId ?? null,
      task.parentId === null || task.parentId === undefined ? null : (task.parentIdIsNumber ?? false),
      task.projectId ?? null,
      task.projectId === null || task.projectId === undefined ? null : (task.projectIdIsNumber ?? false),
      task.goalId ?? null,
      task.goalId === null || task.goalId === undefined ? null : (task.goalIdIsNumber ?? false),
    );
    return `($${base}::uuid, $${base + 1}::text, $${base + 2}::boolean, clock_timestamp(), clock_timestamp(), $${base + 3}::text, '', 'todo', 'low', $${base + 4}::text, $${base + 5}::boolean, $${base + 6}::text, $${base + 7}::boolean, $${base + 8}::text, $${base + 9}::boolean)`;
  });
  return {
    sql: `insert into public.tasks (user_id, id, id_is_number, created_at, updated_at, title, description, status, priority, parent_task_id, parent_task_id_is_number, project_id, project_id_is_number, goal_id, goal_id_is_number) values\n  ${values.join(",\n  ")}`,
    params,
  };
}

async function addTasks(context, scenario, tasks) {
  const fixture = buildTaskInsert(context.userId, tasks);
  evidence(scenario, "fixture", { rows: tasks, sql: fixture.sql, params: fixture.params });
  await successfulQuery(context.observer, scenario, "fixture", "insert task fixtures", fixture.sql, fixture.params);
}

async function beginTransaction(connection, scenario, transaction, isolation = "read committed", captureSnapshot = false) {
  const normalizedIsolation = isolation.toLowerCase();
  requireEvidence(["read committed", "repeatable read", "serializable"].includes(normalizedIsolation), "Unsupported isolation level requested", { isolation });
  await successfulQuery(connection, scenario, transaction, `begin isolation level ${normalizedIsolation}`, `begin isolation level ${normalizedIsolation}`);
  const captureSql = captureSnapshot
    ? "select txid_current()::text as transaction_id, txid_current_snapshot()::text as snapshot, pg_backend_pid() as backend_pid"
    : "select txid_current()::text as transaction_id, pg_backend_pid() as backend_pid";
  const xid = await successfulQuery(connection, scenario, transaction, captureSnapshot ? "capture transaction id and snapshot" : "capture transaction id", captureSql);
  evidence(scenario, "transaction_started", {
    transaction,
    isolation: normalizedIsolation,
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

async function cleanupScenario(context) {
  if (!context) return;
  const failures = [];
  const appNames = context.connections.map((connection) => connection.application_name);
  try {
    const active = await context.observer.query(
      "select pid, application_name from pg_stat_activity where application_name = any($1::text[]) and state = 'active' and pid <> pg_backend_pid()",
      [appNames],
    );
    for (const row of active.rows) {
      evidence(context.scenario, "cleanup_cancel_active_query", row);
      const cancelled = await context.observer.query("select pg_cancel_backend($1) as cancelled", [row.pid]);
      if (cancelled.rows[0]?.cancelled !== true) {
        const stillActive = await context.observer.query("select exists(select 1 from pg_stat_activity where pid=$1 and state='active') as active", [row.pid]);
        if (stillActive.rows[0]?.active) failures.push(`Could not cancel active backend ${row.pid}.`);
      }
    }
  } catch (error) {
    failures.push(`Active-query inspection/cancellation failed: ${error.message}`);
  }
  const pendingComplete = await Promise.race([
    Promise.all(context.pending).then(() => true),
    delay(15000).then(() => false),
  ]);
  if (!pendingComplete) failures.push("A pending statement did not settle within the 15 second cleanup bound.");
  for (const [label, connection] of [["A", context.transactionA], ["B", context.transactionB]]) {
    try {
      const rollback = await queryEvidence(connection, context.scenario, label, "cleanup rollback", "rollback");
      const classification = classifyTransactionEnd(rollback, "ROLLBACK");
      evidence(context.scenario, "cleanup_rollback", {
        transaction: label,
        application_name: connection.application_name,
        backend_pid: connection.processID,
        command_tag: rollback.result?.command ?? null,
        status: classification.status,
        sqlstate: rollback.error?.code ?? null,
        at: new Date().toISOString(),
      });
      if (classification.status !== "ROLLED BACK") failures.push(`Transaction ${label} cleanup returned ${classification.status}.`);
    } catch (error) {
      failures.push(`Transaction ${label} cleanup rollback failed: ${error.message}`);
    }
  }
  const cleanupUserIds = [...new Set([context.userId, ...(context.cleanupUserIds ?? [])])];
  let deletion;
  let inventory;
  try {
    deletion = await queryEvidence(
      context.observer,
      context.scenario,
      "cleanup",
      "delete auth user fixtures and cascaded test rows",
      "delete from auth.users where id = any($1::uuid[])",
      [cleanupUserIds],
    );
    inventory = await queryEvidence(
      context.observer,
      context.scenario,
      "cleanup",
      "verify auth and collection fixtures are absent",
      `select
      (select count(*)::integer from auth.users where id = any($1::uuid[])) as auth_users,
      (select count(*)::integer from public.notes where user_id = any($1::uuid[])) as notes,
      (select count(*)::integer from public.tasks where user_id = any($1::uuid[])) as tasks,
      (select count(*)::integer from public.goals where user_id = any($1::uuid[])) as goals,
      (select count(*)::integer from public.projects where user_id = any($1::uuid[])) as projects,
      (select count(*)::integer from public.finance where user_id = any($1::uuid[])) as finance,
      (select count(*)::integer from public.habits where user_id = any($1::uuid[])) as habits`,
      [cleanupUserIds],
    );
  } catch (error) {
    failures.push(`Fixture deletion or inventory verification failed: ${error.message}`);
  }
  const inventoryClear = inventory?.ok && Object.values(inventory.result.rows[0]).every((count) => Number(count) === 0);
  if (!deletion?.ok) failures.push(`Fixture deletion failed: ${deletion?.error?.message ?? "no result"}`);
  if (!inventoryClear) failures.push(`Fixture inventory did not verify empty: ${inventory?.ok ? JSON.stringify(inventory.result.rows[0]) : inventory?.error?.message ?? "no result"}`);
  const closedConnections = [];
  for (const connection of context.connections) {
    try {
      await connection.end();
      closedConnections.push(connection.application_name);
    } catch (error) {
      failures.push(`Connection ${connection.application_name} close failed: ${error.message}`);
    }
  }
  const cleanupStatus = failures.length || !deletion?.ok || !inventoryClear || closedConnections.length !== context.connections.length ? "FAIL" : "PASS";
  evidence(context.scenario, "cleanup_complete", {
    context_id: context.contextId,
    user_ids: cleanupUserIds,
    deleted_auth_user: Boolean(deletion?.ok),
    deleted_user_rows: deletion?.ok ? deletion.result.rowCount : null,
    inventory_verified: Boolean(inventory?.ok),
    inventory_clear: inventoryClear,
    remaining_fixture_rows: inventory?.ok ? inventory.result.rows[0] : null,
    expected_connections: context.connections.map((connection) => connection.application_name),
    closed_connections: closedConnections,
    connections_closed: closedConnections.length === context.connections.length,
    status: cleanupStatus,
    failures,
    at: new Date().toISOString(),
  });
  if (failures.length) throw new ScenarioIssue("FAIL", "Scenario fixture cleanup failed or could not be verified.", { failures });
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

async function finishTransaction(context, connection, scenario, transaction, statementOutcome) {
  const command = statementOutcome?.ok ? "commit" : "rollback";
  const end = await queryEvidence(connection, scenario, transaction, command, command);
  const classification = classifyTransactionEnd(end, command);
  evidence(scenario, "transaction_outcome", {
    transaction,
    statement_succeeded: Boolean(statementOutcome?.ok),
    statement_sqlstate: statementOutcome?.error?.code ?? null,
    transaction_status: classification.status,
    command_tag: classification.commandTag ?? end.result?.command ?? null,
    sqlstate: end.error?.code ?? null,
    committed: classification.committed,
  });
  return { ...end, ...classification, statementOutcome };
}

async function commitTransaction(context, connection, scenario, transaction) {
  return finishTransaction(context, connection, scenario, transaction, { ok: true });
}

async function waitForBlockOrCompletion(context, scenario, waiterName, blockerName, blockerPid, getCompletedOutcome, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let latest = [];
  do {
    latest = await lockSnapshot(context, scenario, [waiterName, blockerName]);
    const blocked = isBlockedBy(latest, waiterName, blockerPid);
    if (blocked) {
      evidence(scenario, "schedule_observation", {
        outcome: "blocked_by_target_row_lock",
        waiter: activity(latest, waiterName),
        blocker: activity(latest, blockerName),
        observer: context.observer.application_name,
        observer_backend_pid: context.observer.processID,
      });
      return { kind: "blocked", snapshot: latest };
    }
    const completed = getCompletedOutcome();
    if (completed) {
      evidence(scenario, "schedule_observation", {
        outcome: "statement_completed_before_block_observation",
        waiter: activity(latest, waiterName),
        blocker: activity(latest, blockerName),
        statement_ok: completed.ok,
        sqlstate: completed.error?.code ?? null,
        observer: context.observer.application_name,
        observer_backend_pid: context.observer.processID,
      });
      return { kind: "completed", snapshot: latest, outcome: completed };
    }
    await delay(20);
  } while (Date.now() < deadline);
  evidence(scenario, "schedule_observation", {
    outcome: "not_observed",
    waiter: activity(latest, waiterName),
    blocker: activity(latest, blockerName),
    observer: context.observer.application_name,
    observer_backend_pid: context.observer.processID,
  });
  return { kind: "timeout", snapshot: latest };
}

function registerScenario(id, description, body, timeout = 45000) {
  test(`${id} — ${description}`, { timeout }, async (testContext) => {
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
  let transactionAFinal;
  let transactionBFinal;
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
    let noteSettled = null;
    const noteAttempt = launchQuery(context, context.transactionB, scenario, "B", updateExistingNote ? "B updates note target" : "B inserts linked note", noteSql, noteParams)
      .then((result) => { noteSettled = result; return result; });
    const schedule = await waitForBlockOrCompletion(
      context,
      scenario,
      context.transactionB.application_name,
      context.transactionA.application_name,
      context.transactionA.processID,
      () => noteSettled,
      6000,
    );
    requireEvidence(schedule.kind !== "timeout", "B was neither observed blocked by A nor observed completing within the bounded schedule window", {
      transaction_a_pid: context.transactionA.processID,
      transaction_b_pid: context.transactionB.processID,
      schedule: schedule.kind,
    });
    if (schedule.kind === "completed" && !schedule.outcome.ok
      && !["23503", "23514", "40001", "55P03"].includes(schedule.outcome.error?.code)) {
      throw new ScenarioIssue("INCONCLUSIVE", "B completed before the target-lock wait with an unexpected SQLSTATE.", {
        sqlstate: schedule.outcome.error?.code ?? null,
      });
    }
    evidence(scenario, "transaction_schedule", {
      step_1: "A holds the typed target row lock",
      step_2: "B starts the Note INSERT/UPDATE and is observed blocked by A or completes with a typed integrity/retry SQLSTATE",
      step_3: "A issues target DELETE only after the actual B schedule is recorded",
      transaction_a: { application_name: context.transactionA.application_name, backend_pid: context.transactionA.processID },
      transaction_b: { application_name: context.transactionB.application_name, backend_pid: context.transactionB.processID },
      observer: { application_name: context.observer.application_name, backend_pid: context.observer.processID },
      schedule_observation: schedule.kind,
    });
    const deleteSql = "delete from public.tasks where user_id = $1 and id = $2 and id_is_number = false";
    if (schedule.kind === "completed") {
      transactionBOutcome = schedule.outcome;
      transactionBFinal = await finishTransaction(context, context.transactionB, scenario, "B", transactionBOutcome);
    }
    const deleteAttempt = launchQuery(context, context.transactionA, scenario, "A", "A deletes target after B schedule observation", deleteSql, [context.userId, deleteTarget]);
    if (schedule.kind === "blocked") {
      const first = await Promise.race([
        deleteAttempt.then((outcome) => ({ transaction: "A", outcome })),
        noteAttempt.then((outcome) => ({ transaction: "B", outcome })),
      ]);
      if (first.transaction === "A") {
        transactionAOutcome = first.outcome;
        transactionAFinal = await finishTransaction(context, context.transactionA, scenario, "A", transactionAOutcome);
      } else {
        transactionBOutcome = first.outcome;
        transactionBFinal = await finishTransaction(context, context.transactionB, scenario, "B", transactionBOutcome);
      }
      const pendingOutcome = first.transaction === "A"
        ? await Promise.race([noteAttempt, delay(15000).then(() => null)])
        : await Promise.race([deleteAttempt, delay(15000).then(() => null)]);
      requireEvidence(pendingOutcome !== null, "The remaining transaction did not settle within the 15 second statement bound.", {
        first_completed: first.transaction,
      });
      if (first.transaction === "A") transactionBOutcome = pendingOutcome;
      else transactionAOutcome = pendingOutcome;
      if (first.transaction === "A") transactionBFinal = await finishTransaction(context, context.transactionB, scenario, "B", transactionBOutcome);
      else transactionAFinal = await finishTransaction(context, context.transactionA, scenario, "A", transactionAOutcome);
    } else {
      transactionAOutcome = await Promise.race([deleteAttempt, delay(15000).then(() => null)]);
      requireEvidence(transactionAOutcome !== null, "The target DELETE did not settle within the 15 second statement bound.");
      transactionAFinal = await finishTransaction(context, context.transactionA, scenario, "A", transactionAOutcome);
    }
    const state = await noteAndTargetState(context, scenario, deleteTarget, noteId);
    evidence(scenario, "data_integrity_result", {
      target_id: deleteTarget,
      note_id: noteId,
      state,
      original_link: updateExistingNote ? { linked_entity_type: "tasks", linked_entity_id: oldTarget, linked_entity_id_is_number: false } : null,
      original_link_preserved: updateExistingNote
        ? state.note_state?.linked_entity_type === "tasks"
          && state.note_state?.linked_entity_id === oldTarget
          && state.note_state?.linked_entity_id_is_number === false
        : null,
      invariant: state.dangling_note_count === 0,
    });
    requireInvariant(Number(state.dangling_note_count) === 0, "A1/A2 left a dangling note reference", { state });

    const sqlstates = [transactionAOutcome, transactionBOutcome, transactionAFinal, transactionBFinal]
      .map((outcome) => outcome?.error?.code ?? outcome?.sqlstate ?? null)
      .filter(Boolean);
    const deadlockOccurred = sqlstates.includes("40P01");
    const originalLinkPreserved = !updateExistingNote || (state.note_state?.linked_entity_type === "tasks"
      && state.note_state?.linked_entity_id === oldTarget
      && state.note_state?.linked_entity_id_is_number === false);
    evidence(scenario, "race_outcomes", {
      target_identity: { linked_entity_type: "tasks", id: deleteTarget, id_is_number: false },
      transaction_a_sqlstate: transactionAOutcome?.error?.code ?? transactionAFinal?.sqlstate ?? null,
      transaction_b_sqlstate: transactionBOutcome?.error?.code ?? transactionBFinal?.sqlstate ?? null,
      transaction_a_statement: { ok: Boolean(transactionAOutcome?.ok), sqlstate: transactionAOutcome?.error?.code ?? null, command_tag: transactionAOutcome?.result?.command ?? null, row_count: transactionAOutcome?.result?.rowCount ?? null },
      transaction_b_statement: { ok: Boolean(transactionBOutcome?.ok), sqlstate: transactionBOutcome?.error?.code ?? null, command_tag: transactionBOutcome?.result?.command ?? null, row_count: transactionBOutcome?.result?.rowCount ?? null },
      transaction_a_commit_command_tag: transactionAFinal?.commandTag ?? transactionAFinal?.result?.command ?? null,
      transaction_b_commit_command_tag: transactionBFinal?.commandTag ?? transactionBFinal?.result?.command ?? null,
      transaction_a_committed: Boolean(transactionAFinal?.committed),
      transaction_b_committed: Boolean(transactionBFinal?.committed),
      transaction_a_end_sqlstate: transactionAFinal?.sqlstate ?? transactionAFinal?.error?.code ?? null,
      transaction_b_end_sqlstate: transactionBFinal?.sqlstate ?? transactionBFinal?.error?.code ?? null,
      schedule_observation: schedule.kind,
      schedule_classification: schedule.kind === "blocked"
        ? "observed_blocking"
        : schedule.kind === "completed" && schedule.outcome?.ok === false
          ? "fail_fast_rejection"
          : "schedule_not_fully_established",
      original_link: updateExistingNote ? { linked_entity_type: "tasks", linked_entity_id: oldTarget, linked_entity_id_is_number: false } : null,
      original_link_preserved: updateExistingNote ? originalLinkPreserved : null,
      final_state: state,
    });
    if (deadlockOccurred) {
      return {
        status: "FAIL",
        reason: "Reproduced SQLSTATE 40P01 after the scheduled target-lock/Note-write race; referential state was checked independently.",
        details: { sqlstates, schedule_observation: schedule.kind, final_state: state },
      };
    }
    const noteCommitted = Boolean(transactionBFinal?.committed);
    const deleteCommitted = Boolean(transactionAFinal?.committed);
    const deleteWon = deleteCommitted && !noteCommitted && Number(state.target_count) === 0
      && Number(state.dangling_note_count) === 0
      && Number(state.note_count) === (updateExistingNote ? 1 : 0)
      && originalLinkPreserved;
    const noteWon = noteCommitted && !deleteCommitted && Number(state.target_count) === 1
      && Number(state.note_count) === 1
      && state.note_state?.linked_entity_type === "tasks"
      && state.note_state?.linked_entity_id === deleteTarget
      && Number(state.dangling_note_count) === 0;
    if (!deleteWon && !noteWon) {
      return {
        status: "INCONCLUSIVE",
        reason: "No accepted transaction winner was established with a verified final typed referential state.",
        details: {
          sqlstates,
          transaction_a_committed: deleteCommitted,
          transaction_b_committed: noteCommitted,
          transaction_a_commit_command_tag: transactionAFinal?.commandTag ?? null,
          transaction_b_commit_command_tag: transactionBFinal?.commandTag ?? null,
          final_state: state,
        },
      };
    }
    return {
      status: "PASS",
      reason: deleteWon
        ? "Target DELETE committed, Note write did not commit, and the independent final-state check found no dangling reference."
        : "Note write committed, target DELETE did not commit, and the independent final-state check preserved the typed target.",
      details: { sqlstates, transaction_a_committed: deleteCommitted, transaction_b_committed: noteCommitted, final_state: state },
    };
  } finally {
    await cleanupScenario(context);
  }
}

registerScenario("A1", "Note INSERT vs target DELETE", () => runNoteDeleteRace("A1", false));
registerScenario("A2", "Note UPDATE vs target DELETE", () => runNoteDeleteRace("A2", true));

const entityTables = Object.freeze({ tasks: "tasks", goals: "goals", projects: "projects" });

async function addEntity(context, scenario, entityType, id, idIsNumber = false) {
  requireEvidence(Object.hasOwn(entityTables, entityType), "Unsupported linked entity fixture type", { entityType });
  const isProject = entityType === "projects";
  const sql = isProject
    ? "insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values ($1, $2, $3, clock_timestamp(), clock_timestamp(), 'race project', '', 'active')"
    : entityType === "goals"
      ? "insert into public.goals (user_id, id, id_is_number, created_at, updated_at, title, description, status) values ($1, $2, $3, clock_timestamp(), clock_timestamp(), 'race goal', '', 'active')"
      : null;
  if (!sql) return addTasks(context, scenario, [{ id, idIsNumber }]);
  await successfulQuery(context.observer, scenario, "fixture", `insert ${entityType} target fixture`, sql, [context.userId, id, idIsNumber]);
}

async function addFinance(context, scenario, id, projectId = null) {
  const sql = `insert into public.finance
    (user_id, id, id_is_number, created_at, updated_at, type, amount_minor, currency, description, occurred_at, project_id, project_id_is_number)
    values ($1, $2, false, clock_timestamp(), clock_timestamp(), 'expense', 1, 'VND', 'race fixture', clock_timestamp(), $3, $4)`;
  await successfulQuery(context.observer, scenario, "fixture", "insert finance fixture", sql, [context.userId, id, projectId, projectId === null ? null : false]);
}

async function readNoteTargetState(context, scenario, entityType, targetId, targetIdIsNumber, noteId) {
  const table = entityTables[entityType];
  requireEvidence(Boolean(table), "Unsupported linked entity state query", { entityType });
  const sql = `select
    (select count(*)::integer from public.${table} where user_id = $1 and id = $2 and id_is_number = $3) as target_count,
    (select count(*)::integer from public.notes where user_id = $1 and id = $4 and id_is_number = false) as note_count,
    (select jsonb_build_object('linked_entity_type', linked_entity_type, 'linked_entity_id', linked_entity_id, 'linked_entity_id_is_number', linked_entity_id_is_number)
       from public.notes where user_id = $1 and id = $4 and id_is_number = false) as note_state,
    (select count(*)::integer from public.notes n where n.user_id = $1 and n.linked_entity_type = $5
       and n.linked_entity_id = $2 and n.linked_entity_id_is_number = $3
       and not exists (select 1 from public.${table} target where target.user_id = n.user_id and target.id = n.linked_entity_id and target.id_is_number = n.linked_entity_id_is_number)
    ) as dangling_note_count`;
  const result = await successfulQuery(context.observer, scenario, "postcondition", "check deleted target and note state", sql, [context.userId, targetId, targetIdIsNumber, noteId, entityType]);
  return result.rows[0];
}

async function readReferentialIntegrity(context, scenario, userId = context.userId) {
  const sql = `select
    (select count(*)::integer from public.notes n where n.user_id = $1 and n.linked_entity_type is not null and not case n.linked_entity_type
      when 'tasks' then exists (select 1 from public.tasks t where (t.user_id,t.id,t.id_is_number)=(n.user_id,n.linked_entity_id,n.linked_entity_id_is_number))
      when 'goals' then exists (select 1 from public.goals g where (g.user_id,g.id,g.id_is_number)=(n.user_id,n.linked_entity_id,n.linked_entity_id_is_number))
      when 'projects' then exists (select 1 from public.projects p where (p.user_id,p.id,p.id_is_number)=(n.user_id,n.linked_entity_id,n.linked_entity_id_is_number))
      else false end) as dangling_notes,
    (select count(*)::integer from public.tasks t where t.user_id = $1 and t.parent_task_id is not null
      and not exists (select 1 from public.tasks p where (p.user_id,p.id,p.id_is_number)=(t.user_id,t.parent_task_id,t.parent_task_id_is_number))) as dangling_task_parents,
    (select count(*)::integer from public.tasks t where t.user_id = $1 and t.project_id is not null
      and not exists (select 1 from public.projects p where (p.user_id,p.id,p.id_is_number)=(t.user_id,t.project_id,t.project_id_is_number))) as dangling_task_projects,
    (select count(*)::integer from public.tasks t where t.user_id = $1 and t.goal_id is not null
      and not exists (select 1 from public.goals g where (g.user_id,g.id,g.id_is_number)=(t.user_id,t.goal_id,t.goal_id_is_number))) as dangling_task_goals,
    (select count(*)::integer from public.finance f where f.user_id = $1 and f.project_id is not null
      and not exists (select 1 from public.projects p where (p.user_id,p.id,p.id_is_number)=(f.user_id,f.project_id,f.project_id_is_number))) as dangling_finance_projects`;
  const result = await successfulQuery(context.observer, scenario, "postcondition", "check all fixture referential integrity", sql, [userId]);
  const counts = result.rows[0];
  evidence(scenario, "referential_integrity_snapshot", { user_id: userId, counts });
  requireInvariant(Object.values(counts).every((count) => Number(count) === 0), "A concurrency scenario left an orphan reference", { user_id: userId, counts });
  return counts;
}

async function readIndependentTypedGraph(context, scenario, userId = context.userId) {
  const result = await successfulQuery(
    context.observer,
    scenario,
    "postcondition",
    "read final typed task graph for independent oracle",
    "select user_id, id, id_is_number, parent_task_id, parent_task_id_is_number from public.tasks where user_id = $1 order by id, id_is_number",
    [userId],
  );
  const analysis = analyzeTaskGraph(result.rows);
  evidence(scenario, "typed_graph_oracle", {
    user_id: userId,
    identity: ["user_id", "id", "id_is_number"],
    parent_identity: ["same user_id", "parent_task_id", "parent_task_id_is_number"],
    typed_graph: result.rows,
    cycle_detection: analysis,
  });
  return { rows: result.rows, analysis };
}

function noteWriteStatement(context, entityType, targetId, operation, noteId) {
  if (operation === "insert") {
    return {
      sql: `insert into public.notes
        (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number)
        values ($1, $2, false, clock_timestamp(), clock_timestamp(), 'race note', '', '[]'::jsonb, false, $3, $4, $5)`,
      params: [context.userId, noteId, entityType, targetId, false],
      label: `insert note linked to ${entityType}`,
    };
  }
  return {
    sql: `update public.notes set linked_entity_type = $3, linked_entity_id = $4, linked_entity_id_is_number = $5
      where user_id = $1 and id = $2 and id_is_number = false returning id`,
    params: [context.userId, noteId, entityType, targetId, false],
    label: `update note to reference ${entityType}`,
  };
}

function subcaseResult(label, result) {
  return { subcase: label, ...result };
}

async function captureSubcase(scenario, label, run) {
  try {
    const result = await run();
    const captured = subcaseResult(label, result);
    evidence(scenario, "subscenario_result", captured);
    return captured;
  } catch (error) {
    const captured = subcaseResult(label, {
      status: error instanceof ScenarioIssue ? error.status : "INCONCLUSIVE",
      reason: error.message,
      details: error instanceof ScenarioIssue ? error.details : errorDetails(error),
    });
    evidence(scenario, "subscenario_result", captured);
    return captured;
  }
}

function aggregateSubcases(results, reason) {
  const failed = results.filter((result) => result.status === "FAIL");
  const inconclusive = results.filter((result) => result.status === "INCONCLUSIVE");
  return {
    status: failed.length ? "FAIL" : inconclusive.length ? "INCONCLUSIVE" : "PASS",
    reason: failed.length ? `${failed.length} subscenario(s) failed.` : inconclusive.length ? `${inconclusive.length} subscenario(s) were inconclusive.` : reason,
    details: { subscenarios: results },
  };
}

async function runUnstagedNoteDeleteRace(scenario, { entityType, operation, isolation = "read committed", writerFirst = false }) {
  let context;
  try {
    context = await openScenario(scenario);
    await addUser(context, scenario);
    const targetId = `${entityType}-delete-target`;
    const oldTargetId = `${entityType}-old-target`;
    const noteId = `${entityType}-${operation}-note`;
    await addEntity(context, scenario, entityType, targetId);
    if (operation === "update") {
      await addEntity(context, scenario, entityType, oldTargetId);
      const noteSql = `insert into public.notes
        (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number)
        values ($1, $2, false, clock_timestamp(), clock_timestamp(), 'existing race note', '', '[]'::jsonb, false, $3, $4, false)`;
      await successfulQuery(context.observer, scenario, "fixture", "insert note update fixture", noteSql, [context.userId, noteId, entityType, oldTargetId]);
    }

    if (writerFirst) await beginTransaction(context.transactionB, scenario, "B", isolation, true);
    await beginTransaction(context.transactionA, scenario, "A");
    const targetDeleteSql = `delete from public.${entityTables[entityType]} where user_id = $1 and id = $2 and id_is_number = false returning id`;
    evidence(scenario, "transaction_schedule", {
      subcase: `${isolation} ${operation} ${entityType}`,
      step_1: "A executes and completes DELETE without any SELECT or SELECT FOR UPDATE of the target",
      transaction_a_sql: targetDeleteSql,
      transaction_a_application_name: context.transactionA.application_name,
      transaction_a_pid: context.transactionA.processID,
    });
    const deleteOutcome = await successfulQuery(context.transactionA, scenario, "A", "A deletes target without staging a row lock", targetDeleteSql, [context.userId, targetId]);
    requireEvidence(deleteOutcome.rowCount === 1, "A did not delete exactly the intended target row", { row_count: deleteOutcome.rowCount });
    if (!writerFirst) await beginTransaction(context.transactionB, scenario, "B", isolation, isolation !== "read committed");

    const writer = noteWriteStatement(context, entityType, targetId, operation, noteId);
    evidence(scenario, "transaction_schedule", {
      subcase: `${isolation} ${operation} ${entityType}`,
      step_2: "B executes Note INSERT/UPDATE while A's DELETE remains uncommitted",
      transaction_b_sql: writer.sql,
      transaction_b_application_name: context.transactionB.application_name,
      transaction_b_pid: context.transactionB.processID,
    });
    const noteAttempt = launchQuery(context, context.transactionB, scenario, "B", writer.label, writer.sql, writer.params);
    const blocked = await waitForLockState(
      context,
      scenario,
      `B Note ${operation} waits on A target DELETE (${isolation}, ${entityType})`,
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID),
      2500,
    );
    const commitA = await commitTransaction(context, context.transactionA, scenario, "A");
    const noteOutcome = await noteAttempt;
    await finishTransaction(context, context.transactionB, scenario, "B", noteOutcome);
    const state = await readNoteTargetState(context, scenario, entityType, targetId, false, noteId);
    const integrity = await readReferentialIntegrity(context, scenario);
    evidence(scenario, "race_outcomes", {
      subcase: `${isolation} ${operation} ${entityType}`,
      isolation,
      transaction_a_sqlstate: commitA.ok ? null : commitA.error?.code ?? null,
      transaction_b_sqlstate: noteOutcome.ok ? null : noteOutcome.error?.code ?? null,
      transaction_b_error: noteOutcome.ok ? null : errorDetails(noteOutcome.error),
      blocked_lock_state_observed: Boolean(blocked),
      final_note_target_state: state,
      referential_integrity: integrity,
    });

    const expectedNoteCount = operation === "insert" ? 0 : 1;
    requireInvariant(commitA.committed && state.target_count === 0 && Number(state.note_count) === expectedNoteCount
      && Number(state.dangling_note_count) === 0,
    "Note/delete postconditions did not match the scheduled winner", { state, commit_a_committed: commitA.committed, operation });
    if (!blocked) return { status: "INCONCLUSIVE", reason: "The expected live lock wait was not observed in pg_stat_activity/pg_locks/pg_blocking_pids.", details: { sqlstate: noteOutcome.ok ? null : noteOutcome.error?.code, state } };
    if (!noteOutcome.ok && noteOutcome.error?.code === "40P01") {
      return { status: "FAIL", reason: "A real deadlock was reported as SQLSTATE 40P01 during the target DELETE race.", details: { state, lock_snapshot_observed: true } };
    }
    if (!noteOutcome.ok && ["23503", "40001"].includes(noteOutcome.error?.code)) {
      return { status: "PASS", reason: "The target DELETE committed; the competing note write aborted with a referential or serialization SQLSTATE and left no orphan.", details: { sqlstate: noteOutcome.error.code, state } };
    }
    return { status: "FAIL", reason: "The competing Note write unexpectedly succeeded or returned an unrecognized SQLSTATE.", details: { sqlstate: noteOutcome.ok ? null : noteOutcome.error?.code, state } };
  } finally {
    await cleanupScenario(context);
  }
}

registerScenario("A3", "Note INSERT/UPDATE races with target DELETE and no staged SELECT FOR UPDATE", async () => {
  const results = [];
  for (const entityType of ["tasks", "goals", "projects"]) {
    for (const operation of ["insert", "update"]) {
      results.push(await captureSubcase("A3", `${operation} ${entityType}`, () =>
        runUnstagedNoteDeleteRace("A3", { entityType, operation })));
    }
  }
  return aggregateSubcases(results, "All Note INSERT/UPDATE target DELETE races exposed the real wait and completed without orphans.");
});

registerScenario("A4", "Note INSERT/UPDATE vs target DELETE under three isolation levels", async () => {
  const results = [];
  for (const isolation of ["read committed", "repeatable read", "serializable"]) {
    for (const entityType of ["tasks", "goals", "projects"]) {
      for (const operation of ["insert", "update"]) {
        results.push(await captureSubcase("A4", `${isolation} ${operation} ${entityType}`, () =>
          runUnstagedNoteDeleteRace("A4", { entityType, operation, isolation, writerFirst: true })));
      }
    }
  }
  return aggregateSubcases(results, "All isolation-level Note/target races were observed and left referentially valid state.");
}, 120000);

async function runAuthDeleteRace(scenario, writeType) {
  let context;
  try {
    context = await openScenario(scenario);
    await addUser(context, scenario);
    await addTasks(context, scenario, [{ id: "auth-race-target" }]);
    if (writeType === "note-insert") {
      const noteSql = `insert into public.notes
        (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number)
        values ($1, 'auth-race-note', false, clock_timestamp(), clock_timestamp(), 'auth race', '', '[]'::jsonb, false, 'tasks', 'auth-race-target', false)`;
      evidence(scenario, "transaction_schedule", { subcase: writeType, step_1: "A DELETEs auth.users and its cleanup trigger deletes collection rows, but A stays uncommitted", step_2: "B INSERTs a Note referencing the task being deleted", transaction_a_sql: "delete from auth.users where id = $1 returning id", transaction_b_sql: noteSql });
    }
    await beginTransaction(context.transactionA, scenario, "A");
    const deleteUser = await successfulQuery(context.transactionA, scenario, "A", "A deletes auth user and invokes cleanup trigger", "delete from auth.users where id = $1 returning id", [context.userId]);
    requireEvidence(deleteUser.rowCount === 1, "A did not delete the expected auth.users fixture");
    await beginTransaction(context.transactionB, scenario, "B");

    let write;
    if (writeType === "note-insert") {
      write = {
        label: "B inserts Note against task under auth cleanup",
        sql: `insert into public.notes
          (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number)
          values ($1, 'auth-race-note', false, clock_timestamp(), clock_timestamp(), 'auth race', '', '[]'::jsonb, false, 'tasks', 'auth-race-target', false)`,
        params: [context.userId],
      };
    } else if (writeType === "task-insert") {
      const task = buildTaskInsert(context.userId, [{ id: "auth-race-new-task" }]);
      write = { label: "B inserts Task under auth cleanup", ...task };
    } else {
      write = {
        label: "B updates Task title under auth cleanup",
        sql: "update public.tasks set title = 'concurrent title' where user_id = $1 and id = 'auth-race-target' and id_is_number = false returning id",
        params: [context.userId],
      };
    }
    evidence(scenario, "transaction_schedule", {
      subcase: writeType,
      step_1: "A's auth.users DELETE and before trigger have completed; A holds the delete transaction open",
      step_2: "B starts the specified Note/Task write against A's pending cleanup",
      transaction_a_application_name: context.transactionA.application_name,
      transaction_a_pid: context.transactionA.processID,
      transaction_b_sql: write.sql,
      transaction_b_application_name: context.transactionB.application_name,
      transaction_b_pid: context.transactionB.processID,
    });
    const attempt = launchQuery(context, context.transactionB, scenario, "B", write.label, write.sql, write.params);
    const blocked = await waitForLockState(
      context,
      scenario,
      `B ${writeType} waits for A auth.users cleanup`,
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID),
      2500,
    );
    const commitA = await commitTransaction(context, context.transactionA, scenario, "A");
    const outcome = await attempt;
    await finishTransaction(context, context.transactionB, scenario, "B", outcome);
    const state = await successfulQuery(
      context.observer,
      scenario,
      "postcondition",
      "check auth user and all collections after concurrent delete",
      `select
        (select count(*)::integer from auth.users where id = $1) as auth_user_count,
        (select count(*)::integer from public.notes where user_id = $1) as notes_count,
        (select count(*)::integer from public.tasks where user_id = $1) as tasks_count,
        (select count(*)::integer from public.goals where user_id = $1) as goals_count,
        (select count(*)::integer from public.projects where user_id = $1) as projects_count,
        (select count(*)::integer from public.finance where user_id = $1) as finance_count`,
      [context.userId],
    );
    const integrity = await readReferentialIntegrity(context, scenario);
    evidence(scenario, "race_outcomes", {
      subcase: writeType,
      transaction_a_sqlstate: commitA.ok ? null : commitA.error?.code ?? null,
      transaction_b_sqlstate: outcome.ok ? null : outcome.error?.code ?? null,
      transaction_b_row_count: outcome.ok ? outcome.result.rowCount : null,
      blocked_lock_state_observed: Boolean(blocked),
      final_state: state.rows[0],
      referential_integrity: integrity,
    });
    requireInvariant(commitA.committed && Object.values(state.rows[0]).every((count) => Number(count) === 0), "auth.users delete and cleanup did not remove the entire user fixture", { state: state.rows[0] });
    if (!blocked) return { status: "INCONCLUSIVE", reason: "The lock observer did not capture B blocked by A before either transaction completed.", details: { sqlstate: outcome.ok ? null : outcome.error?.code, state: state.rows[0] } };
    if (!outcome.ok && outcome.error?.code === "40P01") return { status: "FAIL", reason: "Concurrent auth cleanup reproduced SQLSTATE 40P01.", details: { state: state.rows[0] } };
    const expected = writeType === "task-update" ? outcome.ok && outcome.result.rowCount === 0 : !outcome.ok && outcome.error?.code === "23503";
    requireInvariant(expected, "Concurrent Note/Task write had an unexpected outcome after auth deletion", { write_type: writeType, sqlstate: outcome.ok ? null : outcome.error?.code, row_count: outcome.ok ? outcome.result.rowCount : null });
    return { status: "PASS", reason: "Auth cleanup won the observed lock race; the concurrent write failed or matched zero deleted rows and left no fixture data.", details: { write_type: writeType, sqlstate: outcome.ok ? null : outcome.error?.code, row_count: outcome.ok ? outcome.result.rowCount : null } };
  } finally {
    await cleanupScenario(context);
  }
}

registerScenario("A5", "DELETE auth.users vs concurrent Note and Task writes", async () => {
  const results = [];
  for (const writeType of ["note-insert", "task-insert", "task-update"]) {
    results.push(await captureSubcase("A5", writeType, () => runAuthDeleteRace("A5", writeType)));
  }
  return aggregateSubcases(results, "Auth deletion races against Note INSERT, Task INSERT, and Task UPDATE were observed and cleaned.");
});

registerScenario("C1", "Cross-user lock isolation and strict numeric/string identity", async () => {
  let context;
  try {
    context = await openScenario("C1");
    const otherUserId = randomUUID();
    context.cleanupUserIds = [otherUserId];
    await addUser(context, "C1", context.userId);
    await addUser(context, "C1", otherUserId);
    await addTasks(context, "C1", [{ id: "shared-target" }]);
    await successfulQuery(context.observer, "C1", "fixture", "insert same textual target for other user", "insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority) values ($1,'shared-target',false,clock_timestamp(),clock_timestamp(),'other user task','','todo','low')", [otherUserId]);
    await beginTransaction(context.transactionA, "C1", "A");
    const deleteA = await successfulQuery(context.transactionA, "C1", "A", "A deletes User A shared target and holds commit", "delete from public.tasks where user_id = $1 and id = 'shared-target' and id_is_number = false returning id", [context.userId]);
    requireEvidence(deleteA.rowCount === 1, "A did not delete User A target");
    await beginTransaction(context.transactionB, "C1", "B");
    const noteSql = `insert into public.notes
      (user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned,linked_entity_type,linked_entity_id,linked_entity_id_is_number)
      values ($1,'other-user-note',false,clock_timestamp(),clock_timestamp(),'other user note','','[]'::jsonb,false,'tasks','shared-target',false)`;
    evidence("C1", "transaction_schedule", { step_1: "A holds User A target DELETE open", step_2: "B inserts a Note for User B referencing User B's same-text target", transaction_a_pid: context.transactionA.processID, transaction_b_pid: context.transactionB.processID, transaction_b_sql: noteSql });
    const otherWrite = await queryEvidence(context.transactionB, "C1", "B", "B writes User B note while User A delete is open", noteSql, [otherUserId]);
    const otherWriteCompletedAt = new Date().toISOString();
    const crossUserSnapshot = await lockSnapshot(context, "C1", [context.transactionA.application_name, context.transactionB.application_name]);
    const rowA = activity(crossUserSnapshot, context.transactionA.application_name);
    const rowB = activity(crossUserSnapshot, context.transactionB.application_name);
    evidence("C1", "cross_user_lock_state", {
      same_textual_target_id: "shared-target",
      different_user_ids: [context.userId, otherUserId],
      transaction_a_still_open: rowA?.state === "idle in transaction",
      transaction_b_blocking_pids: rowB?.blocking_pids ?? null,
      activities_and_locks: crossUserSnapshot,
    });
    requireEvidence(rowA?.state === "idle in transaction", "A was no longer holding the User A target delete when cross-user isolation was sampled", { activities_and_locks: crossUserSnapshot });
    requireInvariant(otherWrite.ok, "User B's write was affected by User A's competing delete", { sqlstate: otherWrite.ok ? null : otherWrite.error?.code, error: otherWrite.ok ? null : errorDetails(otherWrite.error) });
    requireInvariant(!(rowB?.blocking_pids?.includes(context.transactionA.processID)), "User B writer was blocked by User A transaction despite distinct owner identity", { activities_and_locks: crossUserSnapshot });
    const commitB = await commitTransaction(context, context.transactionB, "C1", "B");
    const aCommitStartedAt = new Date().toISOString();
    const commitA = await commitTransaction(context, context.transactionA, "C1", "A");
    requireInvariant(commitA.committed && commitB.committed, "Cross-user race did not commit both independent outcomes");
    evidence("C1", "race_outcomes", {
      subcase: "same textual target across different users",
      transaction_a_sqlstate: commitA.ok ? null : commitA.error?.code ?? null,
      transaction_b_note_sqlstate: otherWrite.ok ? null : otherWrite.error?.code ?? null,
      transaction_b_commit_sqlstate: commitB.ok ? null : commitB.error?.code ?? null,
      transaction_b_blocking_pids: rowB?.blocking_pids ?? [],
      transaction_b_write_completed_at: otherWriteCompletedAt,
      transaction_a_commit_started_at: aCommitStartedAt,
      transaction_b_completed_before_a_commit: Date.parse(otherWriteCompletedAt) < Date.parse(aCommitStartedAt),
    });
    requireInvariant(Date.parse(otherWriteCompletedAt) < Date.parse(aCommitStartedAt), "Cross-user write did not finish while User A's delete transaction was still open");

    await addTasks(context, "C1", [
      { id: "42", idIsNumber: true },
      { id: "42", idIsNumber: false },
      { id: "7", idIsNumber: true },
      { id: "8", idIsNumber: false },
    ]);
    const insertValidNote = async (id, targetId, targetFlag) => successfulQuery(
      context.observer,
      "C1",
      "identity-check",
      `insert ${targetFlag ? "number" : "string"} identity note ${id}`,
      `insert into public.notes
       (user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned,linked_entity_type,linked_entity_id,linked_entity_id_is_number)
       values ($1,$2,false,clock_timestamp(),clock_timestamp(),'identity','','[]'::jsonb,false,'tasks',$3,$4)`,
      [context.userId, id, targetId, targetFlag],
    );
    await insertValidNote("number-42-note", "42", true);
    await insertValidNote("string-42-note", "42", false);
    const mismatchOutcomes = [];
    for (const [noteId, targetId, flag] of [["wrong-string-flag", "7", false], ["wrong-number-flag", "8", true]]) {
      await beginTransaction(context.transactionB, "C1", `identity-${noteId}`);
      const sql = `insert into public.notes
        (user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned,linked_entity_type,linked_entity_id,linked_entity_id_is_number)
        values ($1,$2,false,clock_timestamp(),clock_timestamp(),'identity','','[]'::jsonb,false,'tasks',$3,$4)`;
      const outcome = await queryEvidence(context.transactionB, "C1", `identity-${noteId}`, "attempt mismatched strict ID identity", sql, [context.userId, noteId, targetId, flag]);
      await finishTransaction(context, context.transactionB, "C1", `identity-${noteId}`, outcome);
      mismatchOutcomes.push({ note_id: noteId, target_id: targetId, id_is_number: flag, sqlstate: outcome.ok ? null : outcome.error?.code ?? null });
    }
    const identityState = await successfulQuery(context.observer, "C1", "postcondition", "read strict ID identity notes", "select id, linked_entity_id, linked_entity_id_is_number from public.notes where user_id = $1 order by id", [context.userId]);
    const integrity = {
      user_a: await readReferentialIntegrity(context, "C1", context.userId),
      user_b: await readReferentialIntegrity(context, "C1", otherUserId),
    };
    evidence("C1", "strict_id_identity_result", { valid_number_and_string_share_text: identityState.rows.filter((row) => ["number-42-note", "string-42-note"].includes(row.id)), mismatches: mismatchOutcomes });
    requireInvariant(mismatchOutcomes.every((item) => item.sqlstate === "23503")
      && identityState.rows.some((row) => row.id === "number-42-note" && row.linked_entity_id === "42" && row.linked_entity_id_is_number === true)
      && identityState.rows.some((row) => row.id === "string-42-note" && row.linked_entity_id === "42" && row.linked_entity_id_is_number === false)
      && !identityState.rows.some((row) => ["wrong-string-flag", "wrong-number-flag"].includes(row.id)),
    "Numeric and string IDs were not matched by the strict (text, is_number) identity", { rows: identityState.rows, mismatches: mismatchOutcomes });
    return { status: "PASS", reason: "Different users with the same target text did not block each other; numeric and string identities remained distinct.", details: { cross_user_blocking_pids: rowB?.blocking_pids ?? [], mismatches: mismatchOutcomes, integrity } };
  } finally {
    await cleanupScenario(context);
  }
});

const referenceRaceCases = Object.freeze([
  "parent-task-insert", "parent-task-update",
  "project-task-insert", "project-task-update",
  "goal-task-insert", "goal-task-update",
  "project-finance-insert", "project-finance-update",
]);

async function runForeignKeyDeleteRace(scenario, variant) {
  let context;
  try {
    context = await openScenario(scenario);
    await addUser(context, scenario);
    const targetId = `${variant}-target`;
    const oldId = `${variant}-old`;
    const targetType = variant.startsWith("parent-task") ? "tasks" : variant.startsWith("goal") ? "goals" : "projects";
    await addEntity(context, scenario, targetType, targetId);
    if (variant.endsWith("update")) {
      await addEntity(context, scenario, targetType, oldId);
      if (variant.startsWith("parent-task")) {
        await addTasks(context, scenario, [{ id: `${variant}-child`, parentId: oldId }]);
      } else if (variant.startsWith("project-task")) {
        await addTasks(context, scenario, [{ id: `${variant}-child`, projectId: oldId }]);
      } else if (variant.startsWith("goal-task")) {
        await addTasks(context, scenario, [{ id: `${variant}-child`, goalId: oldId }]);
      } else {
        await addFinance(context, scenario, `${variant}-row`, oldId);
      }
    }

    let write;
    if (variant === "parent-task-insert") {
      const task = buildTaskInsert(context.userId, [{ id: `${variant}-child`, parentId: targetId }]);
      write = { label: "insert child Task referencing deleted parent", ...task };
    } else if (variant === "parent-task-update") {
      write = {
        label: "update child Task to deleted parent",
        sql: "update public.tasks set parent_task_id = $3, parent_task_id_is_number = false where user_id = $1 and id = $2 and id_is_number = false returning id",
        params: [context.userId, `${variant}-child`, targetId],
      };
    } else if (variant === "project-task-insert") {
      const task = buildTaskInsert(context.userId, [{ id: `${variant}-child`, projectId: targetId }]);
      write = { label: "insert Task referencing deleted Project", ...task };
    } else if (variant === "project-task-update") {
      write = {
        label: "update Task to deleted Project",
        sql: "update public.tasks set project_id = $3, project_id_is_number = false where user_id = $1 and id = $2 and id_is_number = false returning id",
        params: [context.userId, `${variant}-child`, targetId],
      };
    } else if (variant === "goal-task-insert") {
      const task = buildTaskInsert(context.userId, [{ id: `${variant}-child`, goalId: targetId }]);
      write = { label: "insert Task referencing deleted Goal", ...task };
    } else if (variant === "goal-task-update") {
      write = {
        label: "update Task to deleted Goal",
        sql: "update public.tasks set goal_id = $3, goal_id_is_number = false where user_id = $1 and id = $2 and id_is_number = false returning id",
        params: [context.userId, `${variant}-child`, targetId],
      };
    } else if (variant === "project-finance-insert") {
      write = {
        label: "insert Finance referencing deleted Project",
        sql: `insert into public.finance (user_id,id,id_is_number,created_at,updated_at,type,amount_minor,currency,description,occurred_at,project_id,project_id_is_number)
          values ($1,'${variant}-row',false,clock_timestamp(),clock_timestamp(),'expense',1,'VND','race',clock_timestamp(),$2,false)`,
        params: [context.userId, targetId],
      };
    } else {
      write = {
        label: "update Finance to deleted Project",
        sql: "update public.finance set project_id = $3, project_id_is_number = false where user_id = $1 and id = $2 and id_is_number = false returning id",
        params: [context.userId, `${variant}-row`, targetId],
      };
    }

    await beginTransaction(context.transactionA, scenario, "A");
    const deleteSql = `delete from public.${entityTables[targetType]} where user_id = $1 and id = $2 and id_is_number = false returning id`;
    evidence(scenario, "transaction_schedule", {
      subcase: variant,
      step_1: `A deletes ${targetType} target; no child or Finance row references it yet`,
      step_2: `B ${write.label} while A holds DELETE uncommitted`,
      transaction_a_sql: deleteSql,
      transaction_a_application_name: context.transactionA.application_name,
      transaction_a_pid: context.transactionA.processID,
      transaction_b_sql: write.sql,
      transaction_b_application_name: context.transactionB.application_name,
    });
    const deleteResult = await successfulQuery(context.transactionA, scenario, "A", `A deletes ${targetType} target`, deleteSql, [context.userId, targetId]);
    requireEvidence(deleteResult.rowCount === 1, "A did not delete exactly one reference target");
    await beginTransaction(context.transactionB, scenario, "B");
    const attempt = launchQuery(context, context.transactionB, scenario, "B", write.label, write.sql, write.params);
    const blocked = await waitForLockState(
      context,
      scenario,
      `B reference write waits for A ${targetType} DELETE (${variant})`,
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID),
      2500,
    );
    const commitA = await commitTransaction(context, context.transactionA, scenario, "A");
    const outcome = await attempt;
    await finishTransaction(context, context.transactionB, scenario, "B", outcome);
    const targetState = await successfulQuery(context.observer, scenario, "postcondition", "check deleted reference target", `select count(*)::integer as target_count from public.${entityTables[targetType]} where user_id = $1 and id = $2 and id_is_number = false`, [context.userId, targetId]);
    const integrity = await readReferentialIntegrity(context, scenario);
    evidence(scenario, "race_outcomes", {
      subcase: variant,
      target_type: targetType,
      transaction_a_sqlstate: commitA.ok ? null : commitA.error?.code ?? null,
      transaction_b_sqlstate: outcome.ok ? null : outcome.error?.code ?? null,
      blocked_lock_state_observed: Boolean(blocked),
      target_state: targetState.rows[0],
      referential_integrity: integrity,
    });
    requireInvariant(commitA.committed && targetState.rows[0].target_count === 0, "Target DELETE did not remain committed", { target_state: targetState.rows[0] });
    if (!blocked) return { status: "INCONCLUSIVE", reason: "The actual foreign-key wait was not observed through pg_stat_activity/pg_locks/pg_blocking_pids.", details: { sqlstate: outcome.ok ? null : outcome.error?.code } };
    if (!outcome.ok && outcome.error?.code === "40P01") return { status: "FAIL", reason: "Reference write race reproduced SQLSTATE 40P01.", details: { variant, integrity } };
    requireInvariant(!outcome.ok && outcome.error?.code === "23503", "Reference write did not fail with the expected foreign-key SQLSTATE 23503", { variant, sqlstate: outcome.ok ? null : outcome.error?.code });
    return { status: "PASS", reason: "Target DELETE and child/reference write were observed blocking; after DELETE commit the write failed with 23503 and no orphan remained.", details: { variant, sqlstate: outcome.error.code, integrity } };
  } finally {
    await cleanupScenario(context);
  }
}

registerScenario("R1", "Parent Task, Project, Goal, and Finance reference delete races", async () => {
  const results = [];
  for (const variant of referenceRaceCases) {
    results.push(await captureSubcase("R1", variant, () => runForeignKeyDeleteRace("R1", variant)));
  }
  return aggregateSubcases(results, "All parent/Project/Goal/Finance reference races were observed and ended without orphan references.");
});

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
      "B is observed blocked by A before dependency update completes",
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID),
      6000,
    );
    const commitA = await commitTransaction(context, context.transactionA, "B1", "A");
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
    requireInvariant(commitA.committed && outcomeB.ok && actual === expected, "B1 concurrent updates did not both commit their independent dependencies", { expected, actual });
    requireEvidence(blocked, "B1 did not capture the expected blocker relationship.");
    return { status: "PASS", reason: "Observer confirmed B was blocked by A; both updates committed and the independent final rows matched.", details: { final_rows: finalRows.rows } };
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
      "B multi-row UPDATE is observed blocked by A",
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID),
      6000,
    );
    const commitA = await commitTransaction(context, context.transactionA, "B2", "A");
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
    const typedGraph = await readIndependentTypedGraph(context, "B2");
    evidence("B2", "data_integrity_result", { rows: finalRows.rows, graph_is_acyclic: graphCheck.ok, independent_typed_graph_is_acyclic: typedGraph.analysis.acyclic, typed_graph: typedGraph.rows });
    const expectedRows = [
      { id: "left-a", parent_task_id: null },
      { id: "left-b", parent_task_id: "left-a" },
      { id: "right-c", parent_task_id: "right-d" },
      { id: "right-d", parent_task_id: null },
    ];
    requireInvariant(commitA.committed && outcomeB.error?.code === "23514" && graphCheck.ok && typedGraph.analysis.acyclic
      && JSON.stringify(finalRows.rows) === JSON.stringify(expectedRows),
    "B2 did not atomically reject the second multi-row UPDATE that would create cycles", {
      transaction_b_sqlstate: outcomeB.ok ? null : outcomeB.error?.code,
      expected_rows: expectedRows,
      actual_rows: finalRows.rows,
      graph_check_ok: graphCheck.ok,
    });
    requireEvidence(blocked, "B2 did not capture the expected waiter/blocker relationship.");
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
    evidence("B3", "transaction_schedule", { transaction: "A", step: "multi-row INSERT valid gate rows while retaining graph-write coordination until transaction end", sql: gateFixture.sql, params: gateFixture.params });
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
      "B cycle INSERT is observed blocked by A",
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID),
      6000,
    );
    const commitA = await commitTransaction(context, context.transactionA, "B3", "concurrent-A");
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
    const typedGraph = await readIndependentTypedGraph(context, "B3");
    evidence("B3", "data_integrity_result", {
      rows: resultRows.rows,
      cycle_insert_sqlstate: outcomeB.ok ? null : outcomeB.error?.code,
      graph_is_acyclic: graphCheck.ok,
      independent_typed_graph_is_acyclic: typedGraph.analysis.acyclic,
      typed_graph: typedGraph.rows,
    });
    const expectedRows = [
      { id: "gate-child", parent_task_id: "gate-parent" },
      { id: "gate-parent", parent_task_id: null },
    ];
    requireInvariant(commitA.committed && outcomeB.error?.code === "23514" && graphCheck.ok && typedGraph.analysis.acyclic
      && JSON.stringify(resultRows.rows) === JSON.stringify(expectedRows),
    "Concurrent multi-row INSERT did not reject the cycle atomically", {
      blocked_state_observed: Boolean(blocked),
      cycle_insert_sqlstate: outcomeB.ok ? null : outcomeB.error?.code,
      expected_rows: expectedRows,
      actual_rows: resultRows.rows,
      graph_check_ok: graphCheck.ok,
    });
    requireEvidence(blocked, "B3 concurrent INSERT did not capture the expected waiter/blocker relationship.");
    return {
      status: "PASS",
      reason: "Self, two-node, three-node, and concurrent multi-row cycles were rejected with SQLSTATE 23514; no partial rows remained.",
      details: { concurrent_sqlstate: outcomeB.error.code, final_rows: resultRows.rows },
    };
  } finally {
    await cleanupScenario(context);
  }
});

registerScenario("B4", "Overlapping multi-statement dependency graph updates", async () => {
  let context;
  try {
    context = await openScenario("B4");
    await addUser(context, "B4");
    await addTasks(context, "B4", [
      { id: "cycle-a" }, { id: "cycle-b" },
      { id: "independent-a" }, { id: "independent-b" },
      { id: "tail-a" }, { id: "tail-b" },
    ]);

    await beginTransaction(context.transactionA, "B4", "A");
    const firstA = "update public.tasks set parent_task_id = 'cycle-b', parent_task_id_is_number = false where user_id = $1 and id = 'cycle-a' and id_is_number = false returning id";
    evidence("B4", "transaction_schedule", {
      step_1: "A statement 1 sets cycle-a -> cycle-b and retains graph-write coordination until transaction end",
      transaction_a_sql: firstA,
      transaction_a_application_name: context.transactionA.application_name,
      transaction_a_pid: context.transactionA.processID,
    });
    const outcomeA1 = await successfulQuery(context.transactionA, "B4", "A", "A statement 1 updates cycle-a", firstA, [context.userId]);
    requireEvidence(outcomeA1.rowCount === 1, "B4 A statement 1 did not update cycle-a");

    await beginTransaction(context.transactionB, "B4", "B");
    const firstB = "update public.tasks set parent_task_id = 'independent-b', parent_task_id_is_number = false where user_id = $1 and id = 'independent-a' and id_is_number = false returning id";
    evidence("B4", "transaction_schedule", {
      step_2: "B statement 1 starts while A is open and waits on A's graph-write coordination",
      transaction_b_sql: firstB,
      transaction_b_application_name: context.transactionB.application_name,
      transaction_b_pid: context.transactionB.processID,
    });
    const pendingB1 = launchQuery(context, context.transactionB, "B4", "B", "B statement 1 updates independent edge", firstB, [context.userId]);
    const blocked = await waitForLockState(
      context,
      "B4",
      "B statement 1 is observed blocked by A",
      [context.transactionA.application_name, context.transactionB.application_name],
      (snapshot) => isBlockedBy(snapshot, context.transactionB.application_name, context.transactionA.processID),
      2500,
    );

    const secondA = "update public.tasks set parent_task_id = 'tail-b', parent_task_id_is_number = false where user_id = $1 and id = 'tail-a' and id_is_number = false returning id";
    evidence("B4", "transaction_schedule", { step_3: "A statement 2 runs while B statement 1 is proven blocked", transaction_a_sql: secondA });
    const outcomeA2 = await successfulQuery(context.transactionA, "B4", "A", "A statement 2 updates tail edge", secondA, [context.userId]);
    requireEvidence(outcomeA2.rowCount === 1, "B4 A statement 2 did not update tail-a");
    const commitA = await commitTransaction(context, context.transactionA, "B4", "A");
    const outcomeB1 = await pendingB1;
    await successfulQuery(context.transactionB, "B4", "B", "savepoint before cycle-closing statement", "savepoint b4_before_cycle_attempt");
    evidence("B4", "transaction_schedule", { step_4: "After A COMMIT, B statement 1 completes; B statement 2 attempts the reverse edge and must be rejected", transaction_b_sql: "update public.tasks set parent_task_id = 'cycle-a', parent_task_id_is_number = false where user_id = $1 and id = 'cycle-b' and id_is_number = false returning id" });
    const secondB = await queryEvidence(
      context.transactionB,
      "B4",
      "B",
      "B statement 2 attempts cycle-b -> cycle-a",
      "update public.tasks set parent_task_id = 'cycle-a', parent_task_id_is_number = false where user_id = $1 and id = 'cycle-b' and id_is_number = false returning id",
      [context.userId],
    );
    const rollbackCycle = await queryEvidence(context.transactionB, "B4", "B", "rollback rejected second statement to savepoint", "rollback to savepoint b4_before_cycle_attempt");
    const commitB = await commitTransaction(context, context.transactionB, "B4", "B");
    const graphRows = await successfulQuery(context.observer, "B4", "postcondition", "read final dependency graph edges", "select id, parent_task_id from public.tasks where user_id = $1 order by id", [context.userId]);
    const graphCheck = await queryEvidence(context.observer, "B4", "postcondition", "assert dependency graph remains acyclic", "select private.assert_task_graph_acyclic($1::uuid)", [context.userId]);
    const typedGraph = await readIndependentTypedGraph(context, "B4");
    const integrity = await readReferentialIntegrity(context, "B4");
    const expected = [
      { id: "cycle-a", parent_task_id: "cycle-b" },
      { id: "cycle-b", parent_task_id: null },
      { id: "independent-a", parent_task_id: "independent-b" },
      { id: "independent-b", parent_task_id: null },
      { id: "tail-a", parent_task_id: "tail-b" },
      { id: "tail-b", parent_task_id: null },
    ];
    evidence("B4", "data_integrity_result", {
      a_statement_count: 2,
      b_statement_count: 2,
      b_first_statement_sqlstate: outcomeB1.ok ? null : outcomeB1.error?.code ?? null,
      b_second_statement_sqlstate: secondB.ok ? null : secondB.error?.code ?? null,
      rollback_to_savepoint_sqlstate: rollbackCycle.ok ? null : rollbackCycle.error?.code ?? null,
      transaction_b_commit_sqlstate: commitB.ok ? null : commitB.error?.code ?? null,
      lock_wait_observed: Boolean(blocked),
      graph_rows: graphRows.rows,
      graph_is_acyclic: graphCheck.ok,
      independent_typed_graph_is_acyclic: typedGraph.analysis.acyclic,
      typed_graph: typedGraph.rows,
      referential_integrity: integrity,
    });
    requireInvariant(commitA.committed && outcomeB1.ok && outcomeB1.result.rowCount === 1 && rollbackCycle.ok && commitB.committed
      && !secondB.ok && secondB.error?.code === "23514"
      && graphCheck.ok && typedGraph.analysis.acyclic && JSON.stringify(graphRows.rows) === JSON.stringify(expected),
    "B4 did not serialize both multi-statement transactions and reject only the cycle-closing statement", {
      lock_wait_observed: Boolean(blocked),
      b_statement_1_sqlstate: outcomeB1.ok ? null : outcomeB1.error?.code,
      b_statement_2_sqlstate: secondB.ok ? null : secondB.error?.code,
      expected,
      actual: graphRows.rows,
    });
    requireEvidence(blocked, "B4 did not observe B waiting on A through pg_stat_activity, pg_locks, and pg_blocking_pids");
    return { status: "PASS", reason: "Both transactions ran two graph UPDATE statements; B serialized behind A and its cycle-closing statement failed with 23514.", details: { b_statement_2_sqlstate: secondB.error.code, graph_rows: graphRows.rows } };
  } finally {
    await cleanupScenario(context);
  }
});

test("A1–B4 plus expanded concurrency scenario summary", () => {
  const summary = [...reports.entries()].map(([id, result]) => ({ id, status: result.status, reason: result.reason }));
  const inconclusive = summary.filter((item) => item.status === "INCONCLUSIVE");
  const failures = summary.filter((item) => item.status === "FAIL");
  evidence("SUMMARY", "scenario_status_summary", {
    suite: "concurrency",
    terminal: true,
    scenarios: summary,
    scenario_count: summary.length,
    subscenario_count: summary.reduce((total, item) => total + (item.details?.subscenarios?.length ?? 0), 0),
    pass_count: summary.filter((item) => item.status === "PASS").length,
    fail_count: failures.length,
    inconclusive_count: inconclusive.length,
  });
  assert.equal(inconclusive.length, 0, `INCONCLUSIVE scenarios: ${inconclusive.map((item) => item.id).join(", ")}`);
  assert.equal(failures.length, 0, `FAIL scenarios: ${failures.map((item) => item.id).join(", ")}`);
});
