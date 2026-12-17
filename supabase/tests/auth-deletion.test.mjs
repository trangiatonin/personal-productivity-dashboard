import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import {
  LOCAL_SUPABASE,
  validateDatabaseTestTarget,
  validateLocalSupabaseApiTarget,
  verifyPostgresIdentity,
} from "./database-safety.mjs";

const { Client } = pg;

async function createUser(baseUrl, serviceKey, email) {
  const response = await fetch(`${baseUrl}/auth/v1/admin/users`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      authorization: `Bearer ${serviceKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password: `${randomUUID()}-Aa9!`, email_confirm: true }),
  });
  const result = await response.json();
  assert.equal(response.status, 200, `Auth user creation returned HTTP ${response.status}`);
  return result.id;
}

async function deleteUser(baseUrl, serviceKey, userId) {
  const response = await fetch(`${baseUrl}/auth/v1/admin/users/${userId}`, {
    method: "DELETE",
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
  });
  assert.ok(response.ok, `Auth user deletion returned HTTP ${response.status}`);
}

test("Supabase Auth admin deletion removes only the selected user's six collections", { timeout: 30000 }, async () => {
  const baseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const connectionString = process.env.SUPABASE_DB_URL;
  assert.ok(baseUrl && serviceKey && connectionString, "Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and SUPABASE_DB_URL from local Supabase CLI output");

  const apiTarget = validateLocalSupabaseApiTarget(baseUrl);
  const databaseTarget = validateDatabaseTestTarget(connectionString);
  assert.equal(apiTarget.port, LOCAL_SUPABASE.apiPort, "Auth API must use the configured local Supabase port");

  const suffix = randomUUID();
  const db = new Client({ connectionString, application_name: "ppd-451-auth-deletion-test" });
  await db.connect();
  let userA;
  let userB;

  try {
    await verifyPostgresIdentity(db, databaseTarget);
    userA = await createUser(baseUrl, serviceKey, `${suffix}-a@example.invalid`);
    userB = await createUser(baseUrl, serviceKey, `${suffix}-b@example.invalid`);
    for (const [userId, suffixLetter] of [[userA, "a"], [userB, "b"]]) {
      const projectId = `project-${suffixLetter}`;
      const goalId = `goal-${suffixLetter}`;
      const taskId = `task-${suffixLetter}`;
      await db.query(
        "insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values ($1, $2, false, now(), now(), 'Project', '', 'active')",
        [userId, projectId],
      );
      await db.query(
        "insert into public.goals (user_id, id, id_is_number, created_at, updated_at, title, description, status) values ($1, $2, false, now(), now(), 'Goal', '', 'active')",
        [userId, goalId],
      );
      await db.query(
        "insert into public.tasks (user_id, id, id_is_number, created_at, updated_at, title, description, status, priority, project_id, project_id_is_number, goal_id, goal_id_is_number) values ($1, $2, false, now(), now(), 'Task', '', 'todo', 'low', $3, false, $4, false)",
        [userId, taskId, projectId, goalId],
      );
      await db.query(
        "insert into public.habits (user_id, id, id_is_number, created_at, updated_at, name, description, unit, is_archived, start_date, schedule, target) values ($1, $2, false, now(), now(), 'Habit', '', '', false, current_date, '{}'::jsonb, '{}'::jsonb)",
        [userId, `habit-${suffixLetter}`],
      );
      await db.query(
        "insert into public.finance (user_id, id, id_is_number, created_at, updated_at, type, amount_minor, currency, description, occurred_at, project_id, project_id_is_number) values ($1, $2, false, now(), now(), 'expense', 1, 'VND', '', now(), $3, false)",
        [userId, `finance-${suffixLetter}`, projectId],
      );
      await db.query(
        "insert into public.notes (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number) values ($1, $2, false, now(), now(), '', '', '[]'::jsonb, false, 'tasks', $3, false)",
        [userId, `note-${suffixLetter}`, taskId],
      );
    }

    await deleteUser(baseUrl, serviceKey, userA);

    for (const table of ["tasks", "habits", "goals", "notes", "finance", "projects"]) {
      const { rows } = await db.query(`select count(*)::integer as count from public.${table} where user_id = $1`, [userA]);
      assert.equal(rows[0].count, 0, `Auth deletion removed User A ${table}`);
      const { rows: otherRows } = await db.query(`select count(*)::integer as count from public.${table} where user_id = $1`, [userB]);
      assert.equal(otherRows[0].count, 1, `Auth deletion preserved User B ${table}`);
    }
    const { rows } = await db.query("select count(*)::integer as count from auth.users where id = $1", [userA]);
    assert.equal(rows[0].count, 0, "Auth user row was deleted");
  } finally {
    if (userA) await deleteUser(baseUrl, serviceKey, userA).catch(() => {});
    if (userB) await deleteUser(baseUrl, serviceKey, userB).catch(() => {});
    await db.end();
  }
});
