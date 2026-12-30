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
import {
  cleanupRegisteredAuthUsers,
  createAndRegisterAuthUser,
  createAuthFixtureRegistry,
  inventoryThenClose,
  markAuthFixtureDeleted,
  paginateAuthAdminUsers,
} from "./auth-fixtures.mjs";

const { Client } = pg;
const COLLECTIONS = Object.freeze(["tasks", "habits", "goals", "notes", "finance", "projects"]);

async function adminUsersByEmail(baseUrl, serviceKey, email) {
  const users = await paginateAuthAdminUsers(async (page, perPage) => {
    const url = new URL("/auth/v1/admin/users", baseUrl);
    url.searchParams.set("page", String(page));
    url.searchParams.set("perPage", String(perPage));
    const response = await fetch(url, {
      headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Auth fixture reconciliation returned HTTP ${response.status}.`);
    const payload = await response.json();
    return Array.isArray(payload) ? payload : payload;
  });
  return users.filter((user) => user.email === email);
}

async function adminUsersByRunMarker(baseUrl, serviceKey, runMarker) {
  const users = await paginateAuthAdminUsers(async (page, perPage) => {
    const url = new URL("/auth/v1/admin/users", baseUrl);
    url.searchParams.set("page", String(page));
    url.searchParams.set("perPage", String(perPage));
    const response = await fetch(url, {
      headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Auth run-marker inventory returned HTTP ${response.status}.`);
    const payload = await response.json();
    return payload;
  });
  return users.filter((user) => typeof user.email === "string" && user.email.startsWith(`${runMarker}-`));
}

async function createRegisteredUser(baseUrl, anonKey, serviceKey, registry, label) {
  const email = `${registry.runMarker}-${label}@example.invalid`;
  const password = `${randomUUID()}-Aa9!`;
  return createAndRegisterAuthUser({
    registry,
    email,
    create: async () => {
      const response = await fetch(`${baseUrl}/auth/v1/admin/users`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          authorization: `Bearer ${serviceKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email, password, email_confirm: true }),
        signal: AbortSignal.timeout(5000),
      });
      const body = await response.text();
      let user;
      try { user = JSON.parse(body); } catch { throw new Error(`Auth user create response could not be parsed (HTTP ${response.status}).`); }
      if (response.status !== 200 || typeof user.id !== "string") {
        throw new Error(`Auth user create did not return an identified user (HTTP ${response.status}).`);
      }
      return { id: user.id, email: user.email ?? email };
    },
    reconcile: ({ email: exactEmail }) => adminUsersByEmail(baseUrl, serviceKey, exactEmail),
    login: async () => {
      const response = await fetch(`${baseUrl}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: { apikey: anonKey, "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(5000),
      });
      const result = await response.json();
      if (response.status !== 200) throw new Error(`Auth fixture login returned HTTP ${response.status}.`);
      return result;
    },
  });
}

async function deleteUser(baseUrl, serviceKey, userId) {
  const response = await fetch(`${baseUrl}/auth/v1/admin/users/${userId}`, {
    method: "DELETE",
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
    signal: AbortSignal.timeout(5000),
  });
  if (response.status !== 200 && response.status !== 204 && response.status !== 404) {
    throw new Error(`Auth cleanup returned HTTP ${response.status}.`);
  }
}

async function fixtureInventory(db, userIds) {
  if (!userIds.length) return { auth_users: 0, collections: Object.fromEntries(COLLECTIONS.map((table) => [table, 0])) };
  const counts = {};
  const params = [userIds];
  const collectionSql = COLLECTIONS.map((table) => `(select count(*)::integer from public.${table} where user_id=any($1::uuid[])) as ${table}`).join(",");
  const result = await db.query(`select (select count(*)::integer from auth.users where id=any($1::uuid[])) as auth_users,${collectionSql}`, params);
  for (const table of COLLECTIONS) counts[table] = result.rows[0][table];
  return { auth_users: result.rows[0].auth_users, collections: counts };
}

async function authUserIsAbsent(baseUrl, serviceKey, userId) {
  const response = await fetch(`${baseUrl}/auth/v1/admin/users/${userId}`, {
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
    signal: AbortSignal.timeout(5000),
  });
  return response.status === 404;
}

test("Supabase Auth deletion removes only selected user's six collections and verifies current-run cleanup", { timeout: 60000 }, async (t) => {
  const baseUrl = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const connectionString = process.env.SUPABASE_DB_URL;
  assert.ok(baseUrl && anonKey && serviceKey && connectionString, "Set local Supabase URL, keys, and database URL from the local test runner");

  const apiTarget = validateLocalSupabaseApiTarget(baseUrl);
  const databaseTarget = validateDatabaseTestTarget(connectionString);
  assert.equal(apiTarget.port, LOCAL_SUPABASE.apiPort, "Auth API must use the configured local Supabase port");

  const registry = createAuthFixtureRegistry(`ppd-r24-${randomUUID()}`);
  const db = new Client({ connectionString, application_name: "ppd-r24-auth-deletion-test" });
  let userA;
  let userB;
  let primaryFailure;
  let cleanupResult;
  try {
    await db.connect();
    const identity = await verifyPostgresIdentity(db, databaseTarget);
    t.diagnostic(`Auth fixture run marker ${registry.runMarker}; verified local PostgreSQL ${identity.server_version_num}.`);
    const initialUsers = await adminUsersByRunMarker(baseUrl, serviceKey, registry.runMarker);
    const initial = await fixtureInventory(db, initialUsers.map((user) => user.id));
    assert.equal(initialUsers.length, 0, "The unique run marker has no pre-existing Auth users");
    console.log(`AUTH FIXTURE INVENTORY BEFORE: ${JSON.stringify({ marker: registry.runMarker, user_ids: initialUsers.map((user) => user.id), inventory: initial })}`);

    userA = await createRegisteredUser(baseUrl, anonKey, serviceKey, registry, "owner-a");
    userB = await createRegisteredUser(baseUrl, anonKey, serviceKey, registry, "owner-b");
    for (const [fixture, suffix] of [[userA, "a"], [userB, "b"]]) {
      const projectId = `${registry.runMarker}-project-${suffix}`;
      const goalId = `${registry.runMarker}-goal-${suffix}`;
      const taskId = `${registry.runMarker}-task-${suffix}`;
      await db.query(
        "insert into public.projects (user_id,id,id_is_number,created_at,updated_at,name,description,status) values ($1,$2,false,now(),now(),'Project','', 'active')",
        [fixture.id, projectId],
      );
      await db.query(
        "insert into public.goals (user_id,id,id_is_number,created_at,updated_at,title,description,status) values ($1,$2,false,now(),now(),'Goal','','active')",
        [fixture.id, goalId],
      );
      await db.query(
        "insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority,project_id,project_id_is_number,goal_id,goal_id_is_number) values ($1,$2,false,now(),now(),'Task','','todo','low',$3,false,$4,false)",
        [fixture.id, taskId, projectId, goalId],
      );
      await db.query(
        "insert into public.habits (user_id,id,id_is_number,created_at,updated_at,name,description,unit,is_archived,start_date,schedule,target) values ($1,$2,false,now(),now(),'Habit','','',false,current_date,'{}'::jsonb,'{}'::jsonb)",
        [fixture.id, `${registry.runMarker}-habit-${suffix}`],
      );
      await db.query(
        "insert into public.finance (user_id,id,id_is_number,created_at,updated_at,type,amount_minor,currency,description,occurred_at,project_id,project_id_is_number) values ($1,$2,false,now(),now(),'expense',1,'VND','',now(),$3,false)",
        [fixture.id, `${registry.runMarker}-finance-${suffix}`, projectId],
      );
      await db.query(
        "insert into public.notes (user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned,linked_entity_type,linked_entity_id,linked_entity_id_is_number) values ($1,$2,false,now(),now(),'','','[]'::jsonb,false,'tasks',$3,false)",
        [fixture.id, `${registry.runMarker}-note-${suffix}`, taskId],
      );
    }
    const beforeDeletion = await fixtureInventory(db, [userA.id, userB.id]);
    assert.deepEqual(beforeDeletion, {
      auth_users: 2,
      collections: { tasks: 2, habits: 2, goals: 2, notes: 2, finance: 2, projects: 2 },
    });
    console.log(`AUTH FIXTURE INVENTORY READY: ${JSON.stringify({ marker: registry.runMarker, user_ids: [userA.id, userB.id], before: beforeDeletion })}`);

    await deleteUser(baseUrl, serviceKey, userA.id);
    const userAAbsent = await authUserIsAbsent(baseUrl, serviceKey, userA.id);
    const afterDeleteA = await fixtureInventory(db, [userA.id, userB.id]);
    assert.equal(userAAbsent, true, "Auth user A was deleted through the local Auth API");
    assert.deepEqual(afterDeleteA, {
      auth_users: 1,
      collections: { tasks: 1, habits: 1, goals: 1, notes: 1, finance: 1, projects: 1 },
    });
    assert.equal(markAuthFixtureDeleted(registry, userA.id), true);
    t.diagnostic(`Auth deletion removed User A's six collections and preserved User B's rows: ${JSON.stringify(afterDeleteA)}.`);
  } catch (error) {
    primaryFailure = error;
  } finally {
    cleanupResult = { deleted: [], failures: [], remaining: registry.users.filter((fixture) => fixture.status !== "verified_deleted").map((fixture) => fixture.id) };
    try {
      cleanupResult = await cleanupRegisteredAuthUsers(
        registry,
        (id) => deleteUser(baseUrl, serviceKey, id),
        async (id) => {
          const apiAbsent = await authUserIsAbsent(baseUrl, serviceKey, id);
          const remaining = await fixtureInventory(db, [id]);
          return apiAbsent && remaining.auth_users === 0 && Object.values(remaining.collections).every((count) => Number(count) === 0);
        },
      );
    } catch (error) {
      cleanupResult.failures.push({ id: "auth-cleanup", error });
    }
    try {
      const { afterCleanup, authAfterCleanup } = await inventoryThenClose({
        inventory: async () => ({
          afterCleanup: await fixtureInventory(db, registry.users.map((fixture) => fixture.id)),
          authAfterCleanup: await adminUsersByRunMarker(baseUrl, serviceKey, registry.runMarker),
        }),
        close: () => db.end(),
      });
      if (authAfterCleanup.length || afterCleanup.auth_users || Object.values(afterCleanup.collections).some((count) => Number(count) !== 0)) {
        cleanupResult.failures.push({ id: "run-marker-inventory", error: new Error("Current-run Auth or collection fixtures remain after cleanup.") });
      }
      console.log(`AUTH DELETION FIXTURE INVENTORY AFTER: ${JSON.stringify({ suite: "auth-deletion", marker: registry.runMarker, deleted_ids: cleanupResult.deleted, remaining_ids: cleanupResult.remaining, inventory: afterCleanup, auth_marker_count: authAfterCleanup.length, cleanup_failures: cleanupResult.failures.map(({ id }) => id) })}`);
    } catch (error) {
      cleanupResult.failures.push({ id: "run-marker-inventory", error });
      console.error(`AUTH DELETION FIXTURE INVENTORY AFTER: verification failed (${error.message})`);
    }
  }
  if (cleanupResult.failures.length) {
    const cleanupError = new AggregateError(cleanupResult.failures.map((item) => item.error), "Auth fixture cleanup failed or inventory could not be verified.");
    if (primaryFailure) throw new AggregateError([primaryFailure, cleanupError], "Auth deletion assertions and fixture cleanup both failed.");
    throw cleanupError;
  }
  if (primaryFailure) throw primaryFailure;
});
