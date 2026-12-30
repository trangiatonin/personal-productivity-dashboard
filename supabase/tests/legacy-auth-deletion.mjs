import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import pg from "pg";
import { validateDatabaseTestTarget, verifyPostgresIdentity } from "./database-safety.mjs";

const { Client } = pg;
const LEGACY_USER = "42000000-0000-4000-8000-000000000001";
const COLLECTIONS = Object.freeze(["projects", "goals", "tasks", "habits", "notes", "finance"]);
const evidencePath = process.env.PPD_EVIDENCE_LOG;

async function emit(event) {
  const line = `${JSON.stringify({ scenario: "LEGACY_AUTH_DELETE", ...event })}\n`;
  if (evidencePath) await appendFile(evidencePath, line, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(line);
}

async function inventory(client, userId) {
  const result = await client.query(`
    select 'auth.users' as relation, count(*)::integer as row_count from auth.users where id = $1::uuid
    union all ${COLLECTIONS.map((table) => `select 'public.${table}', count(*)::integer from public.${table} where user_id = $1::uuid`).join("\n    union all ")}
  `, [userId]);
  return Object.fromEntries(result.rows.map((row) => [row.relation, row.row_count]));
}

async function taskFixture(client, userId) {
  const result = await client.query(`
    select id, id_is_number, parent_task_id, parent_task_id_is_number
    from public.tasks where user_id = $1::uuid and id in ('legacy-auth-parent', '1.0')
    order by id
  `, [userId]);
  return result.rows;
}

async function sameControlState(client, userId, expectedInventory) {
  const actual = await inventory(client, userId);
  const task = await client.query("select id, title from public.tasks where user_id=$1::uuid and id='r24-auth-delete-control'", [userId]);
  return JSON.stringify(actual) === JSON.stringify(expectedInventory)
    && task.rowCount === 1
    && task.rows[0].title === "R2.4 Auth deletion control";
}

async function main() {
  const target = validateDatabaseTestTarget(process.env.SUPABASE_DB_URL);
  assert.equal(target.mode, "native-postgres", "Legacy Auth deletion regression is native scratch-only.");
  const expected = /^ppd_ci_legacy_[a-f0-9]{12}$/;
  assert.match(target.database, expected, "Legacy Auth deletion regression requires the owned legacy scratch database.");

  const connectionString = target.url.toString();
  const observer = new Client({ connectionString, application_name: "ppd-r24-legacy-auth-observer" });
  const deleter = new Client({ connectionString, application_name: "ppd-r24-legacy-auth-deleter" });
  const controlUser = randomUUID();
  let observerConnected = false;
  let deleterConnected = false;
  let controlCreated = false;
  let resultEmitted = false;
  let cleanupStatus = "NOT RUN";
  let controlInventoryAfterCleanup;
  let primaryFailure;
  const cleanupFailures = [];
  const expectedConnections = ["ppd-r24-legacy-auth-observer", "ppd-r24-legacy-auth-deleter"];
  const closedConnections = [];

  try {
    await observer.connect();
    observerConnected = true;
    await deleter.connect();
    deleterConnected = true;
    const identity = await verifyPostgresIdentity(observer, target);
    assert.equal(identity.server_version_num >= 170000 && identity.server_version_num < 180000, true, "Expected PostgreSQL 17.");

    const prereq = await observer.query(`
      select c.convalidated,
        exists(select 1 from auth.users where id=$1::uuid) as auth_user_exists,
        exists(select 1 from public.tasks where user_id=$1::uuid and id='1.0' and id_is_number
          and parent_task_id='legacy-auth-parent' and parent_task_id_is_number=false) as invalid_child_exists,
        exists(select 1 from public.tasks where user_id=$1::uuid and id='legacy-auth-parent' and not id_is_number) as parent_exists
      from pg_constraint c where c.conrelid='public.tasks'::regclass and c.conname='tasks_numeric_id_canonical'
    `, [LEGACY_USER]);
    assert.equal(prereq.rowCount, 1, "Expected tasks_numeric_id_canonical constraint.");
    assert.equal(prereq.rows[0].convalidated, false, "Legacy numeric constraint must remain NOT VALID.");
    assert.equal(prereq.rows[0].auth_user_exists, true, "Legacy fixture Auth user is missing.");
    assert.equal(prereq.rows[0].invalid_child_exists, true, "Legacy invalid numeric child and parent reference are required.");
    assert.equal(prereq.rows[0].parent_exists, true, "Legacy parent Task is required.");

    await observer.query("insert into auth.users(id,aud,role,email,encrypted_password) values ($1::uuid,'authenticated','authenticated',$2,'')", [controlUser, `r24-control-${controlUser}@example.invalid`]);
    controlCreated = true;
    await observer.query(`insert into public.tasks(user_id,id,id_is_number,created_at,updated_at,title,description,status,priority)
      values ($1::uuid,'r24-auth-delete-control',false,now(),now(),'R2.4 Auth deletion control','','todo','low')`, [controlUser]);

    const before = {
      legacy_user: await inventory(observer, LEGACY_USER),
      control_user: await inventory(observer, controlUser),
      legacy_task_fixture: await taskFixture(observer, LEGACY_USER),
    };
    const deletion = {
      statement: { attempted: false, ok: false, sqlstate: null, message: null, command_tag: null },
      commit: { attempted: false, ok: false, sqlstate: null, message: null, command_tag: null },
    };
    let rollbackTag = null;
    await deleter.query("begin");
    try {
      const deleted = await deleter.query("delete from auth.users where id=$1::uuid", [LEGACY_USER]);
      deletion.statement = { attempted: true, ok: true, sqlstate: null, message: null, command_tag: deleted.command };
    } catch (error) {
      deletion.statement = { attempted: true, ok: false, sqlstate: error.code ?? null, message: error.message, command_tag: null };
    }
    if (deletion.statement.ok) {
      try {
        deletion.commit.attempted = true;
        const committed = await deleter.query("commit");
        deletion.commit = { attempted: true, ok: true, sqlstate: null, message: null, command_tag: committed.command };
      } catch (error) {
        deletion.commit = { attempted: true, ok: false, sqlstate: error.code ?? null, message: error.message, command_tag: null };
        try {
          const rolledBack = await deleter.query("rollback");
          rollbackTag = rolledBack.command;
        } catch (rollbackError) {
          deletion.commit.rollback_error = rollbackError.message;
        }
      }
    } else {
      try {
        const rolledBack = await deleter.query("rollback");
        rollbackTag = rolledBack.command;
      } catch (rollbackError) {
        deletion.statement.rollback_error = rollbackError.message;
      }
    }

    const after = {
      legacy_user: await inventory(observer, LEGACY_USER),
      control_user: await inventory(observer, controlUser),
      legacy_task_fixture: await taskFixture(observer, LEGACY_USER),
    };
    const controlUnaffected = await sameControlState(observer, controlUser, before.control_user);
    const targetAtomic = deletion.statement.sqlstate === "23514"
      && JSON.stringify(after.legacy_user) === JSON.stringify(before.legacy_user)
      && JSON.stringify(after.legacy_task_fixture) === JSON.stringify(before.legacy_task_fixture);
    let status = "INCONCLUSIVE";
    if (deletion.statement.sqlstate === "23514" && targetAtomic && controlUnaffected && rollbackTag === "ROLLBACK") status = "CONFIRMED";
    else if (deletion.statement.ok && deletion.commit.ok && deletion.commit.command_tag === "COMMIT"
      && after.legacy_user["auth.users"] === 0 && controlUnaffected) status = "NOT_REPRODUCED";

    await emit({
      event: "legacy_auth_delete_result",
      status,
      database: target.database,
      postgres_major: Math.floor(identity.server_version_num / 10000),
      fixture_prerequisites: "PASS",
      deletion,
      statement_sqlstate: deletion.statement.sqlstate,
      commit_sqlstate: deletion.commit.sqlstate,
      rollback_command_tag: rollbackTag,
      atomicity_verified: targetAtomic,
      other_user_unaffected: controlUnaffected,
      inventory_before: before,
      inventory_after: after,
    });
    resultEmitted = true;

    await observer.query("delete from auth.users where id=$1::uuid", [controlUser]);
    controlInventoryAfterCleanup = await inventory(observer, controlUser);
    const controlClean = Object.values(controlInventoryAfterCleanup).every((count) => count === 0);
    cleanupStatus = controlClean ? "PASS" : "FAIL";
    assert.equal(controlClean, true, "Generated control user or collection rows remain after cleanup.");
    assert.notEqual(status, "INCONCLUSIVE", "Legacy Auth deletion fixture produced an inconclusive result.");
  } catch (error) {
    primaryFailure = error;
    if (!resultEmitted) {
      await emit({ event: "legacy_auth_delete_result", status: "INCONCLUSIVE", error: error.message }).catch(() => {});
      resultEmitted = true;
    }
  } finally {
    if (controlCreated && cleanupStatus !== "PASS" && observerConnected) {
      try {
        await observer.query("delete from auth.users where id=$1::uuid", [controlUser]);
        const remaining = await inventory(observer, controlUser);
        if (Object.values(remaining).some((count) => count !== 0)) throw new Error("Control fixture remained after cleanup attempt.");
        controlInventoryAfterCleanup = remaining;
        cleanupStatus = "PASS";
      } catch (error) {
        cleanupStatus = "FAIL";
        cleanupFailures.push(error);
      }
    }
    if (deleterConnected) {
      try { await deleter.end(); closedConnections.push("ppd-r24-legacy-auth-deleter"); } catch (error) { cleanupFailures.push(error); }
    }
    if (observerConnected) {
      try { await observer.end(); closedConnections.push("ppd-r24-legacy-auth-observer"); } catch (error) { cleanupFailures.push(error); }
    }
    const inventoryClear = controlInventoryAfterCleanup
      && Object.values(controlInventoryAfterCleanup).every((count) => Number(count) === 0);
    const connectionsClosed = expectedConnections.length === closedConnections.length
      && expectedConnections.every((identity) => closedConnections.includes(identity));
    cleanupStatus = inventoryClear && connectionsClosed && cleanupFailures.length === 0 ? "PASS" : "FAIL";
    await emit({
      event: "legacy_auth_delete_cleanup",
      status: cleanupStatus,
      control_user_inventory_after: controlInventoryAfterCleanup ?? null,
      expected_connections: expectedConnections,
      closed_connections: closedConnections,
      connections_closed: connectionsClosed,
      failures: cleanupFailures.map((error) => error.message),
      recovered_after_error: Boolean(primaryFailure),
    }).catch((error) => cleanupFailures.push(error));
    if (cleanupFailures.length) {
      cleanupStatus = "FAIL";
    }
  }
  if (primaryFailure && cleanupFailures.length) throw new AggregateError([primaryFailure, ...cleanupFailures], "Legacy Auth deletion regression and control cleanup failed.");
  if (primaryFailure) throw primaryFailure;
  if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "Legacy Auth deletion regression cleanup failed.");
}

main().catch((error) => {
  process.stderr.write(`FAIL: legacy Auth deletion regression: ${error.stack ?? error.message}\n`);
  process.exitCode = 1;
});
