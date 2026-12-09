import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import pg from "pg";

const { Client } = pg;
const connectionString = process.env.SUPABASE_DB_URL;

function client(applicationName) {
  return new Client({ connectionString, application_name: applicationName });
}

async function waitUntilBlocked(observer, applicationName) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await observer.query(
      "select wait_event_type from pg_stat_activity where application_name = $1",
      [applicationName],
    );
    if (rows[0]?.wait_event_type === "Lock") return;
    await delay(20);
  }
  throw new Error(`Transaction ${applicationName} did not block on a database lock`);
}

test("database triggers serialize concurrent task cycles and note deletes", { timeout: 30000 }, async () => {
  assert.ok(connectionString, "Set SUPABASE_DB_URL from the local Supabase CLI environment output");

  const userId = randomUUID();
  const admin = client("ppd-451-concurrency-observer");
  const first = client("ppd-451-first-transaction");
  const cycleWaiter = client("ppd-451-cycle-waiter");
  const noteWriter = client("ppd-451-note-writer");
  const deleteWaiter = client("ppd-451-note-delete-waiter");
  const all = [admin, first, cycleWaiter, noteWriter, deleteWaiter];

  await Promise.all(all.map((connection) => connection.connect()));
  try {
    const canonicalNumbers = [
      0, -0, 1, -1, 0.1, 1e-6, 1e-7, 1e20, 1e21,
      Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1,
      Number.MAX_VALUE, Number.MIN_VALUE, 2.2250738585072014e-308,
      0.30000000000000004,
    ].map((value) => (Object.is(value, -0) ? "0" : value.toString()));
    const { rows: badCanonicalNumbers } = await admin.query(
      "select value from unnest($1::text[]) as input(value) where not private.is_canonical_js_number_id(value)",
      [canonicalNumbers],
    );
    assert.deepEqual(badCanonicalNumbers, [], "canonical JavaScript number spellings are accepted at numeric boundaries");

    await admin.query(
      "insert into auth.users (id, aud, role, email, encrypted_password) values ($1, 'authenticated', 'authenticated', $2, '')",
      [userId, `${userId}@example.invalid`],
    );
    await admin.query(
      "insert into public.tasks (user_id, id, id_is_number, created_at, updated_at, title, description, status, priority) values ($1, 'cycle-left', false, now(), now(), 'Left', '', 'todo', 'low'), ($1, 'cycle-right', false, now(), now(), 'Right', '', 'todo', 'low'), ($1, 'race-target', false, now(), now(), 'Race target', '', 'todo', 'low')",
      [userId],
    );

    await first.query("begin");
    await first.query(
      "update public.tasks set parent_task_id = 'cycle-right', parent_task_id_is_number = false where user_id = $1 and id = 'cycle-left'",
      [userId],
    );
    await cycleWaiter.query("begin");
    const cycleAttempt = cycleWaiter.query(
      "update public.tasks set parent_task_id = 'cycle-left', parent_task_id_is_number = false where user_id = $1 and id = 'cycle-right'",
      [userId],
    );
    await waitUntilBlocked(admin, "ppd-451-cycle-waiter");
    await first.query("commit");
    await assert.rejects(cycleAttempt, (error) => error.code === "23514");
    await cycleWaiter.query("rollback");

    const { rows: cycleRows } = await admin.query(
      "select count(*)::integer as count from public.tasks where user_id = $1 and ((id = 'cycle-left' and parent_task_id = 'cycle-right') or (id = 'cycle-right' and parent_task_id = 'cycle-left'))",
      [userId],
    );
    assert.equal(cycleRows[0].count, 1, "exactly one edge remains after the competing cycle is rejected");

    await noteWriter.query("begin");
    await noteWriter.query(
      "insert into public.notes (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number) values ($1, 'race-note', false, now(), now(), '', '', '[]', false, 'tasks', 'race-target', false)",
      [userId],
    );
    await deleteWaiter.query("begin");
    const deleteAttempt = deleteWaiter.query(
      "delete from public.tasks where user_id = $1 and id = 'race-target'",
      [userId],
    );
    await waitUntilBlocked(admin, "ppd-451-note-delete-waiter");
    await noteWriter.query("commit");
    await assert.rejects(deleteAttempt, (error) => error.code === "23503");
    await deleteWaiter.query("rollback");

    const { rows: targetRows } = await admin.query(
      "select count(*)::integer as count from public.tasks where user_id = $1 and id = 'race-target'",
      [userId],
    );
    const { rows: noteRows } = await admin.query(
      "select count(*)::integer as count from public.notes where user_id = $1 and id = 'race-note'",
      [userId],
    );
    assert.equal(targetRows[0].count, 1, "the concurrently referenced target remains");
    assert.equal(noteRows[0].count, 1, "the committed note keeps its target");
  } finally {
    for (const connection of [first, cycleWaiter, noteWriter, deleteWaiter]) {
      try {
        await connection.query("rollback");
      } catch {
        // The transaction may already be committed or rolled back.
      }
    }
    await admin.query("delete from auth.users where id = $1", [userId]).catch(() => {});
    await Promise.all(all.map((connection) => connection.end().catch(() => {})));
  }
});
