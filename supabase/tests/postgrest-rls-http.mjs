import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { cleanupRegisteredAuthUsers, createAndRegisterAuthUser, createAuthFixtureRegistry } from "./auth-fixtures.mjs";
import {
  LOCAL_SUPABASE,
  validateDatabaseTestTarget,
  validateLocalSupabaseApiTarget,
  verifyPostgresIdentity,
} from "./database-safety.mjs";

const { Client } = pg;
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const collections = ["projects", "goals", "tasks", "habits", "notes", "finance"];
const counts = new Map();
let httpAssertions = 0;

function verify(condition, label) {
  httpAssertions += 1;
  if (!condition) throw new Error(`HTTP assertion failed: ${label}`);
}

async function responseBody(response, label) {
  const text = await response.text();
  if (!text) return { value: null, text };
  try {
    return { value: JSON.parse(text), text };
  } catch {
    throw new Error(`HTTP response was not JSON: ${label}`);
  }
}

async function apiRequest(baseUrl, apiKey, bearer, path, options = {}) {
  const headers = {
    apikey: apiKey,
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    ...(options.headers ?? {}),
  };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  counts.set(response.status, (counts.get(response.status) ?? 0) + 1);
  return { response, ...(await responseBody(response, options.label ?? path)) };
}

async function waitForHttpStatus(baseUrl, apiKey, bearer, path, options, allowedStatuses) {
  const deadline = Date.now() + 5000;
  let latest;
  do {
    latest = await apiRequest(baseUrl, apiKey, bearer, path, options);
    if (allowedStatuses.includes(latest.response.status)) return latest;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  } while (Date.now() < deadline);
  return latest;
}

function expectStatus(response, status, label) {
  verify(response.status === status, `${label} expected HTTP ${status}, got ${response.status}`);
}

function expectDenied(response, label, statuses = [401, 403, 404]) {
  verify(statuses.includes(response.status), `${label} expected a denied HTTP status, got ${response.status}`);
}

function expectArray(value, length, label) {
  verify(Array.isArray(value) && value.length === length, `${label} expected ${length} row(s)`);
}

async function expectSelectPrivilege(db, role, tableName, expected, label) {
  const { rows } = await db.query(
    "select has_table_privilege($1, format('%I.%I', 'public', $2::text), 'SELECT') as granted",
    [role, tableName],
  );
  verify(rows[0]?.granted === expected, `${label} expected SELECT privilege=${expected}`);
}

function restPath(resource, filters = {}) {
  const params = new URLSearchParams({ select: "id,user_id", ...filters });
  return `/rest/v1/${resource}?${params}`;
}

function identityFilters(userId, id) {
  return { user_id: `eq.${userId}`, id: `eq.${id}`, id_is_number: "eq.false" };
}

function payloadFor(collection, userId, id, privateMarker, now) {
  const common = {
    user_id: userId,
    id,
    id_is_number: false,
    created_at: now,
    updated_at: now,
  };
  switch (collection) {
    case "projects":
      return { ...common, name: `Project ${id}`, description: privateMarker, status: "active" };
    case "goals":
      return { ...common, title: `Goal ${id}`, description: privateMarker, status: "active" };
    case "tasks":
      return { ...common, title: `Task ${id}`, description: privateMarker, status: "todo", priority: "low" };
    case "habits":
      return {
        ...common,
        name: `Habit ${id}`,
        description: privateMarker,
        unit: "count",
        is_archived: false,
        start_date: "2026-01-01",
        schedule: {},
        target: {},
      };
    case "notes":
      return { ...common, title: `Note ${id}`, content: privateMarker, tags: [], is_pinned: false };
    case "finance":
      return {
        ...common,
        type: "expense",
        amount_minor: 100,
        currency: "VND",
        description: privateMarker,
        occurred_at: now,
      };
    default:
      throw new Error("Unknown fixture collection.");
  }
}

async function createUser(baseUrl, serviceKey, anonKey, suffix, label, registry) {
  const email = `${registry.runMarker}-${label}@example.invalid`;
  const password = `${randomBytes(32).toString("base64url")}Aa9!`;
  const createdUser = await createAndRegisterAuthUser({
    registry,
    email,
    create: async () => {
      const created = await apiRequest(baseUrl, serviceKey, serviceKey, "/auth/v1/admin/users", {
        method: "POST",
        body: { email, password, email_confirm: true },
        label: "Auth admin user creation",
      });
      expectStatus(created.response, 200, "Auth admin user creation");
      return created.value?.user ?? created.value;
    },
    reconcile: async ({ email: exactEmail }) => {
      const list = await apiRequest(baseUrl, serviceKey, serviceKey, "/auth/v1/admin/users?page=1&perPage=100", { label: "current-run Auth fixture reconciliation" });
      expectStatus(list.response, 200, "current-run Auth fixture reconciliation");
      const users = Array.isArray(list.value) ? list.value : list.value?.users;
      if (!Array.isArray(users)) throw new Error("Auth fixture reconciliation returned no user inventory.");
      return users.filter((user) => user.email === exactEmail);
    },
    login: async (user) => {
      const login = await apiRequest(baseUrl, anonKey, null, "/auth/v1/token?grant_type=password", {
        method: "POST",
        body: { email, password },
        label: "Auth password login",
      });
      expectStatus(login.response, 200, "Auth password login");
      verify(login.value?.user?.id === user.id, "Auth JWT belongs to its newly created user");
      return login.value;
    },
  });
  verify(typeof createdUser.token === "string", "Auth login returned a JWT");
  return { ...createdUser, email };
}

async function deleteUser(baseUrl, serviceKey, userId) {
  const { response } = await apiRequest(baseUrl, serviceKey, serviceKey, `/auth/v1/admin/users/${userId}`, {
    method: "DELETE",
    label: "Auth admin fixture cleanup",
  });
  if (response.status !== 200 && response.status !== 204) {
    throw new Error(`Auth fixture cleanup expected HTTP 200 or 204, got ${response.status}`);
  }
}

async function usersForRunMarker(baseUrl, serviceKey, marker) {
  const result = await apiRequest(baseUrl, serviceKey, serviceKey, "/auth/v1/admin/users?page=1&perPage=100", { label: "Auth fixture marker inventory" });
  expectStatus(result.response, 200, "Auth fixture marker inventory");
  const users = Array.isArray(result.value) ? result.value : result.value?.users;
  if (!Array.isArray(users)) throw new Error("Auth fixture marker inventory returned no user list.");
  return users.filter((user) => typeof user.email === "string" && user.email.startsWith(`${marker}-`));
}

async function verifyUserAndCollectionsAbsent(baseUrl, serviceKey, db, userId) {
  const auth = await apiRequest(baseUrl, serviceKey, serviceKey, `/auth/v1/admin/users/${userId}`, { label: "verify Auth fixture deletion" });
  const collectionSql = collections.map((table) => `(select count(*)::integer from public.${table} where user_id=$1) as ${table}`).join(",");
  const state = await db.query(`select ${collectionSql}`, [userId]);
  return auth.response.status === 404 && Object.values(state.rows[0]).every((count) => Number(count) === 0);
}

async function fixtureCollectionsAfter(db, userId) {
  const collectionSql = collections.map((table) => `(select count(*)::integer from public.${table} where user_id=$1) as ${table}`).join(",");
  const result = await db.query(`select ${collectionSql}`, [userId]);
  return result.rows[0];
}

async function exerciseCollection({ baseUrl, anonKey, serviceKey, userA, userB, suffix, collection }) {
  const idA = `env063-${suffix}-a`;
  const idB = `env063-${suffix}-b`;
  const privateA = `A_PRIVATE_${suffix}_${collection}`;
  const privateB = `B_PRIVATE_${suffix}_${collection}`;
  const now = new Date().toISOString();
  const rowA = payloadFor(collection, userA.id, idA, privateA, now);
  const rowB = payloadFor(collection, userB.id, idB, privateB, now);
  const businessField = collection === "notes" ? "content" : "description";

  async function serviceRows(filters, label) {
    const result = await apiRequest(baseUrl, serviceKey, serviceKey,
      restPath(collection, { select: "*", ...filters }), { label });
    expectStatus(result.response, 200, label);
    return result.value;
  }

  for (const [owner, row, label] of [[userA, rowA, "User A"], [userB, rowB, "User B"]]) {
    const inserted = await apiRequest(baseUrl, anonKey, owner.token, `/rest/v1/${collection}`, {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: row,
      label: `${label} ${collection} insert`,
    });
    expectStatus(inserted.response, 201, `${label} ${collection} insert`);
    expectArray(inserted.value, 1, `${label} ${collection} insert representation`);
  }

  for (const [owner, id, marker, label] of [
    [userA, idA, privateA, "User A"], [userB, idB, privateB, "User B"],
  ]) {
    const ownGet = await apiRequest(baseUrl, anonKey, owner.token,
      restPath(collection, { select: `id,user_id,${businessField}`, ...identityFilters(owner.id, id) }), {
        label: `${label} ${collection} own select`,
      });
    expectStatus(ownGet.response, 200, `${label} ${collection} own select`);
    expectArray(ownGet.value, 1, `${label} ${collection} own select`);
    verify(ownGet.value[0]?.[businessField] === marker, `${label} ${collection} sees its own business content`);
  }

  const anonymousPaths = [
    `/rest/v1/${collection}?select=id`,
    `/rest/v1/${collection}`,
    restPath(collection, identityFilters(userA.id, idA)),
    restPath(collection, identityFilters(userA.id, idA)),
  ];
  const anonymousOptions = [
    { method: "GET", label: `Anonymous ${collection} select` },
    {
      method: "POST",
      body: payloadFor(collection, userA.id, `env063-${suffix}-anon`, `ANON_${suffix}`, now),
      label: `Anonymous ${collection} insert`,
    },
    {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: { updated_at: new Date(Date.now() + 1000).toISOString() },
      label: `Anonymous ${collection} update`,
    },
    { method: "DELETE", headers: { prefer: "return=representation" }, label: `Anonymous ${collection} delete` },
  ];
  for (let index = 0; index < anonymousPaths.length; index += 1) {
    const result = await apiRequest(baseUrl, anonKey, anonKey, anonymousPaths[index], anonymousOptions[index]);
    expectDenied(result.response, anonymousOptions[index].label, [401, 403]);
  }

  const anonymousInsertState = await apiRequest(baseUrl, serviceKey, serviceKey,
    restPath(collection, { id: `eq.env063-${suffix}-anon` }), {
      label: `service_role verifies anonymous ${collection} insert was rejected`,
    });
  expectStatus(anonymousInsertState.response, 200, `service_role verifies anonymous ${collection} insert was rejected`);
  expectArray(anonymousInsertState.value, 0, `service_role verifies anonymous ${collection} insert was rejected`);

  for (const [actor, target, actorLabel, targetLabel, targetId, targetMarker] of [
    [userA, userB, "User A", "User B", idB, privateB],
    [userB, userA, "User B", "User A", idA, privateA],
  ]) {
    const wrongInsertId = `env063-${suffix}-${actorLabel.toLowerCase()}-wrong-insert`;
    const wrongInsert = await apiRequest(baseUrl, anonKey, actor.token, `/rest/v1/${collection}`, {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: payloadFor(collection, target.id, wrongInsertId, `WRONG_OWNER_${suffix}_${actorLabel}`, now),
      label: `${actorLabel} ${collection} wrong-owner INSERT as ${targetLabel}`,
    });
    expectDenied(wrongInsert.response, `${actorLabel} ${collection} wrong-owner INSERT`, [401, 403]);
    const wrongInsertState = await serviceRows({ id: `eq.${wrongInsertId}` },
      `service_role verifies rejected ${actorLabel} ${collection} INSERT created no row`);
    expectArray(wrongInsertState, 0,
      `service_role verifies rejected ${actorLabel} ${collection} INSERT created no row under any owner`);

    const crossGet = await apiRequest(baseUrl, anonKey, actor.token,
      restPath(collection, identityFilters(target.id, targetId)), {
        label: `${actorLabel} ${collection} cannot SELECT ${targetLabel} row`,
      });
    expectStatus(crossGet.response, 200, `${actorLabel} ${collection} cross-owner SELECT`);
    expectArray(crossGet.value, 0, `${actorLabel} ${collection} cross-owner SELECT`);
    verify(!crossGet.text.includes(targetMarker), `${actorLabel} ${collection} response hides ${targetLabel} content`);

    const crossUpdate = await apiRequest(baseUrl, anonKey, actor.token,
      restPath(collection, { select: `id,user_id,${businessField}`, ...identityFilters(target.id, targetId) }), {
        method: "PATCH",
        headers: { prefer: "return=representation" },
        body: { [businessField]: `CROSS_OWNER_MUTATION_${suffix}_${actorLabel}` },
        label: `${actorLabel} ${collection} cross-owner UPDATE`,
      });
    expectStatus(crossUpdate.response, 200, `${actorLabel} ${collection} cross-owner UPDATE`);
    expectArray(crossUpdate.value, 0, `${actorLabel} ${collection} cross-owner UPDATE affects no rows`);

    const crossDelete = await apiRequest(baseUrl, anonKey, actor.token,
      restPath(collection, identityFilters(target.id, targetId)), {
        method: "DELETE",
        headers: { prefer: "return=representation" },
        label: `${actorLabel} ${collection} cross-owner DELETE`,
      });
    expectStatus(crossDelete.response, 200, `${actorLabel} ${collection} cross-owner DELETE`);
    expectArray(crossDelete.value, 0, `${actorLabel} ${collection} cross-owner DELETE affects no rows`);

    const ownerChange = await apiRequest(baseUrl, anonKey, actor.token,
      restPath(collection, { select: `id,user_id,${businessField}`, ...identityFilters(actor.id, actor === userA ? idA : idB) }), {
        method: "PATCH",
        headers: { prefer: "return=representation" },
        body: { user_id: target.id },
        label: `${actorLabel} ${collection} ownership change to ${targetLabel}`,
      });
    expectDenied(ownerChange.response, `${actorLabel} ${collection} ownership change`, [400, 401, 403, 409]);

    const targetState = await serviceRows({ id: `eq.${targetId}` },
      `service_role verifies ${targetLabel} ${collection} survived ${actorLabel} attacks`);
    const targetRow = targetState.find((row) => row.user_id === target.id);
    verify(Boolean(targetRow), `${actorLabel} ${collection} UPDATE/DELETE/ownership change leave ${targetLabel} row present`);
    verify(targetRow?.[businessField] === targetMarker,
      `${actorLabel} ${collection} attempts leave ${targetLabel} business content unchanged`);

    const actorState = await serviceRows({ id: `eq.${actor === userA ? idA : idB}` },
      `service_role verifies ${actorLabel} ${collection} ownership after rejected change`);
    const actorRow = actorState.find((row) => row.id === (actor === userA ? idA : idB));
    verify(actorRow?.user_id === actor.id, `${actorLabel} ${collection} remains the owner after rejected ownership change`);
    verify(actorRow?.[businessField] === (actor === userA ? privateA : privateB),
      `${actorLabel} ${collection} business content survives rejected ownership change`);
  }

  const serviceQuery = await apiRequest(baseUrl, serviceKey, serviceKey,
    restPath(collection, { id: `in.(${idA},${idB})` }), {
      label: `service_role ${collection} cross-user select`,
    });
  expectStatus(serviceQuery.response, 200, `service_role ${collection} cross-user select`);
  expectArray(serviceQuery.value, 2, `service_role ${collection} cross-user select`);
  verify(new Set(serviceQuery.value.map((row) => row.user_id)).size === 2,
    `service_role ${collection} sees both fixture owners`);

  for (const [owner, id, label] of [
    [userA, idA, "User A"], [userB, idB, "User B"],
  ]) {
    const updatedContent = `OWN_UPDATED_${suffix}_${label}_${collection}`;
    const ownUpdate = await apiRequest(baseUrl, anonKey, owner.token,
      restPath(collection, { select: `id,user_id,${businessField}`, ...identityFilters(owner.id, id) }), {
        method: "PATCH",
        headers: { prefer: "return=representation" },
        body: { [businessField]: updatedContent },
        label: `${label} ${collection} own business-content UPDATE`,
      });
    expectStatus(ownUpdate.response, 200, `${label} ${collection} own update`);
    expectArray(ownUpdate.value, 1, `${label} ${collection} own update`);
    verify(ownUpdate.value[0]?.[businessField] === updatedContent,
      `${label} ${collection} own update changes business content`);

    const stored = await serviceRows({ id: `eq.${id}` },
      `service_role verifies ${label} ${collection} business-content update`);
    verify(stored.find((row) => row.user_id === owner.id)?.[businessField] === updatedContent,
      `${label} ${collection} business-content update is persisted`);

    // Keep B's project until the referential-integrity checks exercise cross-owner links.
    if (collection === "projects" && owner === userB) continue;

    const ownDelete = await apiRequest(baseUrl, anonKey, owner.token,
      restPath(collection, identityFilters(owner.id, id)), {
        method: "DELETE",
        headers: { prefer: "return=representation" },
        label: `${label} ${collection} own delete`,
      });
    expectStatus(ownDelete.response, 200, `${label} ${collection} own delete`);
    expectArray(ownDelete.value, 1, `${label} ${collection} own delete`);
    const afterDelete = await serviceRows({ id: `eq.${id}` },
      `service_role verifies ${label} ${collection} own delete`);
    expectArray(afterDelete, 0, `service_role verifies ${label} ${collection} own delete removed the row`);
  }

  return { idA, idB };
}

function assertNoUserBData(text, userB, marker, label) {
  verify(!text.includes(userB.id), `${label} does not reveal User B ID`);
  verify(!text.includes(userB.email), `${label} does not reveal User B email`);
  verify(!text.includes(marker), `${label} does not reveal User B fixture content`);
}

async function main() {
  const baseUrl = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const databaseUrl = process.env.SUPABASE_DB_URL;
  if (!baseUrl || !anonKey || !serviceKey || !databaseUrl) {
    throw new Error("Local Supabase API keys and database URL must be supplied by the isolated test runner.");
  }

  const config = await readFile(resolve(repoRoot, "supabase/config.jsonc"), "utf8");
  if (!/"auto_expose_new_tables"\s*:\s*false\b/.test(config)) {
    throw new Error("The approved new-table policy requires auto_expose_new_tables=false.");
  }
  const apiTarget = validateLocalSupabaseApiTarget(baseUrl);
  const databaseTarget = validateDatabaseTestTarget(databaseUrl);
  if (apiTarget.port !== LOCAL_SUPABASE.apiPort) throw new Error("HTTP tests did not resolve to the approved local API port.");

  const db = new Client({ connectionString: databaseUrl, application_name: "ppd-env063-postgrest-http" });
  const suffix = randomUUID().replaceAll("-", "");
  const users = createAuthFixtureRegistry(`env063-${suffix}`);
  let fixtureTableCreated = false;
  let fixtureTableDropped = false;
  const cleanupErrors = [];
  let userCleanup = { deleted: [], failures: [] };
  let executionError;
  const tableName = `env063_policy_${suffix.slice(0, 16)}`;
  const privateTableMarkerA = `NEW_TABLE_A_${suffix}`;
  const privateTableMarkerB = `NEW_TABLE_B_${suffix}`;

  try {
    await db.connect();
    await verifyPostgresIdentity(db, databaseTarget);
    const priorMarkerUsers = await usersForRunMarker(baseUrl, serviceKey, users.runMarker);
    verify(priorMarkerUsers.length === 0, "unique Auth run marker has no prior users");
    console.log(`AUTH FIXTURE INVENTORY BEFORE: marker=${users.runMarker} matching_users=${priorMarkerUsers.length}`);
    const userA = await createUser(baseUrl, serviceKey, anonKey, suffix, "a", users);
    const userB = await createUser(baseUrl, serviceKey, anonKey, suffix, "b", users);
    verify(userA.token !== userB.token, "two independent Auth users receive distinct JWTs");

    const fixtureIds = new Map();
    for (const collection of collections) {
      fixtureIds.set(collection, await exerciseCollection({
        baseUrl, anonKey, serviceKey, userA, userB, suffix, collection,
      }));
    }

    const ids = fixtureIds.get("projects");
    const invalidTask = {
      ...payloadFor("tasks", userA.id, `env063-${suffix}-missing-project`, `REF_${suffix}`, new Date().toISOString()),
      project_id: `env063-${suffix}-absent-project`,
      project_id_is_number: false,
    };
    const missingReference = await apiRequest(baseUrl, anonKey, userA.token, "/rest/v1/tasks", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: invalidTask,
      label: "Task insert with a missing project reference",
    });
    expectStatus(missingReference.response, 409, "Task insert with a missing project reference");
    verify(missingReference.value?.code === "23503", "Missing task reference returns SQLSTATE 23503 over HTTP");
    assertNoUserBData(missingReference.text, userB, `B_PRIVATE_${suffix}_projects`, "Missing-reference error");

    const crossOwnerTask = {
      ...payloadFor("tasks", userA.id, `env063-${suffix}-cross-project`, `REF_${suffix}`, new Date().toISOString()),
      project_id: ids.idB,
      project_id_is_number: false,
    };
    const otherOwnersReference = await apiRequest(baseUrl, anonKey, userA.token, "/rest/v1/tasks", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: crossOwnerTask,
      label: "Task insert referencing another user's project",
    });
    expectStatus(otherOwnersReference.response, 409, "Task insert referencing another user's project");
    verify(otherOwnersReference.value?.code === "23503", "Cross-user task reference returns SQLSTATE 23503 over HTTP");
    assertNoUserBData(otherOwnersReference.text, userB, `B_PRIVATE_${suffix}_projects`, "Cross-user-reference error");

    const crossOwnerNote = {
      ...payloadFor("notes", userA.id, `env063-${suffix}-cross-note`, `REF_${suffix}`, new Date().toISOString()),
      linked_entity_type: "projects",
      linked_entity_id: ids.idB,
      linked_entity_id_is_number: false,
    };
    const otherOwnersNoteReference = await apiRequest(baseUrl, anonKey, userA.token, "/rest/v1/notes", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: crossOwnerNote,
      label: "Note insert referencing another user's project",
    });
    expectStatus(otherOwnersNoteReference.response, 409, "Note insert referencing another user's project");
    verify(otherOwnersNoteReference.value?.code === "23503", "Cross-user note link returns SQLSTATE 23503 over HTTP");
    assertNoUserBData(otherOwnersNoteReference.text, userB, `B_PRIVATE_${suffix}_projects`, "Cross-user-note error");

    const referenceProjectId = `env063-${suffix}-linked-project`;
    const referenceProject = payloadFor("projects", userA.id, referenceProjectId, `A_REF_${suffix}`, new Date().toISOString());
    const insertedProject = await apiRequest(baseUrl, anonKey, userA.token, "/rest/v1/projects", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: referenceProject,
      label: "Reference project fixture insert",
    });
    expectStatus(insertedProject.response, 201, "Reference project fixture insert");
    expectArray(insertedProject.value, 1, "Reference project fixture insert");
    const referenceNote = {
      ...payloadFor("notes", userA.id, `env063-${suffix}-linked-note`, `A_NOTE_${suffix}`, new Date().toISOString()),
      linked_entity_type: "projects",
      linked_entity_id: referenceProjectId,
      linked_entity_id_is_number: false,
    };
    const insertedNote = await apiRequest(baseUrl, anonKey, userA.token, "/rest/v1/notes", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: referenceNote,
      label: "Reference note fixture insert",
    });
    expectStatus(insertedNote.response, 201, "Reference note fixture insert");
    const blockedDelete = await apiRequest(baseUrl, anonKey, userA.token,
      restPath("projects", identityFilters(userA.id, referenceProjectId)), {
        method: "DELETE",
        headers: { prefer: "return=representation" },
        label: "Delete project referenced by a note",
      });
    expectStatus(blockedDelete.response, 409, "Delete project referenced by a note");
    verify(blockedDelete.value?.code === "23503", "Referenced-project delete returns SQLSTATE 23503 over HTTP");
    assertNoUserBData(blockedDelete.text, userB, `B_PRIVATE_${suffix}_projects`, "Referential-integrity delete error");

    for (const functionName of ["is_canonical_js_number_id", "assert_task_graph_acyclic"]) {
      const privateRpc = await apiRequest(baseUrl, anonKey, userA.token,
        `/rest/v1/rpc/${functionName}`, {
          method: "POST",
          headers: { "accept-profile": "private", "content-profile": "private" },
          body: functionName === "assert_task_graph_acyclic" ? { target_user: userA.id } : { value: "123" },
          label: `Private helper RPC ${functionName}`,
        });
      expectDenied(privateRpc.response, `Private helper RPC ${functionName}`, [401, 403, 404, 406]);
    }

    const bProjectDelete = await apiRequest(baseUrl, anonKey, userB.token,
      restPath("projects", identityFilters(userB.id, ids.idB)), {
        method: "DELETE",
        headers: { prefer: "return=representation" },
        label: "User B projects own delete",
      });
    expectStatus(bProjectDelete.response, 200, "User B projects own delete");
    expectArray(bProjectDelete.value, 1, "User B projects own delete");

    const newTable = `public."${tableName}"`;
    await db.query(`create table ${newTable} (id text primary key, user_id uuid not null, marker text not null)`);
    fixtureTableCreated = true;
    await db.query(`revoke all on ${newTable} from public, anon, authenticated, service_role`);
    for (const role of ["anon", "authenticated", "service_role"]) {
      await expectSelectPrivilege(db, role, tableName, false, `New table pre-GRANT ${role} database ACL`);
    }
    await db.query(`insert into ${newTable} (id, user_id, marker) values ($1, $2, $3), ($4, $5, $6)`, [
      "a", userA.id, privateTableMarkerA, "b", userB.id, privateTableMarkerB,
    ]);
    await db.query("notify pgrst, 'reload schema'");

    const newTableGet = `/rest/v1/${tableName}?select=id,user_id,marker`;
    for (const [label, apiKey, bearer] of [
      ["anon", anonKey, anonKey],
      ["authenticated", anonKey, userA.token],
      ["service_role", serviceKey, serviceKey],
    ]) {
      const ungranted = await apiRequest(baseUrl, apiKey, bearer, newTableGet, {
        label: `New public table before explicit grant (${label})`,
      });
      verify([401, 403, 404].includes(ungranted.response.status),
        `New public table pre-GRANT HTTP request for ${label} is inaccessible`);
      console.log(`NEW TABLE PRE-GRANT HTTP: role=${label} status=${ungranted.response.status}${ungranted.response.status === 404 ? " (schema-cache or unexposed; not counted as ACL proof)" : " (route resolved and denied)"}`);
    }

    await db.query(`alter table ${newTable} enable row level security`);
    await db.query(`grant select on ${newTable} to authenticated`);
    await db.query(`create policy env063_select_own on ${newTable} for select to authenticated using (user_id = (select auth.uid()))`);
    await expectSelectPrivilege(db, "authenticated", tableName, true, "New table post-GRANT authenticated database ACL");
    await expectSelectPrivilege(db, "anon", tableName, false, "New table post-GRANT anon database ACL");
    await expectSelectPrivilege(db, "service_role", tableName, false, "New table post-GRANT service_role database ACL");
    await db.query("notify pgrst, 'reload schema'");

    let schemaCacheConfirmed = false;
    for (const [owner, expectedId, otherId, otherMarker] of [
      [userA, "a", "b", privateTableMarkerB],
      [userB, "b", "a", privateTableMarkerA],
    ]) {
      const own = await waitForHttpStatus(baseUrl, anonKey, owner.token,
        `/rest/v1/${tableName}?select=id,user_id,marker&user_id=eq.${owner.id}`, {
          label: "New-table explicitly granted owner select",
        }, [200]);
      expectStatus(own.response, 200, "New-table explicitly granted owner select");
      if (!schemaCacheConfirmed) {
        schemaCacheConfirmed = true;
        console.log("NEW TABLE SCHEMA CACHE: confirmed after GRANT and reload notification by authenticated owner HTTP 200.");
      }
      expectArray(own.value, 1, "New-table explicitly granted owner select");
      verify(own.value[0]?.id === expectedId, "New-table RLS returns the requesting user's row");
      verify(!own.text.includes(otherMarker), "New-table RLS hides the other user's row");

      const other = await apiRequest(baseUrl, anonKey, owner.token,
        `/rest/v1/${tableName}?select=id,user_id,marker&user_id=eq.${owner.id === userA.id ? userB.id : userA.id}`, {
          label: "New-table explicitly granted cross-user select",
        });
      expectStatus(other.response, 200, "New-table explicitly granted cross-user select");
      expectArray(other.value, 0, "New-table explicitly granted cross-user select");
      verify(!other.text.includes(otherMarker), "New-table cross-user response contains no other-owner marker");
      verify(otherId === (expectedId === "a" ? "b" : "a"), "New-table fixture identities remain independent");
    }

    const newTableAnonymous = await apiRequest(baseUrl, anonKey, anonKey, newTableGet, {
      label: "New table remains unavailable to anon after authenticated grant",
    });
    expectDenied(newTableAnonymous.response, "New table remains unavailable to anon after authenticated grant");
    const newTableService = await apiRequest(baseUrl, serviceKey, serviceKey, newTableGet, {
      label: "New table remains unavailable to service_role without explicit grant",
    });
    expectDenied(newTableService.response, "New table remains unavailable to service_role without explicit grant");

    verify(schemaCacheConfirmed, "New-table HTTP checks run only after schema cache is confirmed by an owner query");
    console.log("RLS ISOLATION MATRIX: both users' SELECT, UPDATE, DELETE, wrong-owner INSERT, ownership change, and business-content postconditions passed on all six collections.");
    console.log("ROLE BOUNDARIES: anon CRUD denied on all six; authenticated JWTs are user-scoped; service_role reads both fixture owners on all six.");
    console.log("REFERENTIAL INTEGRITY: missing and cross-user task/note references plus linked-project deletion return HTTP 409 / SQLSTATE 23503 with no User B ID, email, or private marker.");
    console.log("PRIVATE FUNCTIONS: two private helpers are unavailable through PostgREST RPC.");
    console.log("NEW TABLE POLICY: auto_expose_new_tables=false; database ACLs verified before/after GRANT; schema cache confirmed after GRANT; authenticated reads only own row under RLS.");
  } catch (error) {
    executionError = error;
  } finally {
    if (fixtureTableCreated) {
      try {
        await db.query(`drop table if exists public."${tableName}"`);
        fixtureTableDropped = true;
      } catch (error) {
        cleanupErrors.push(error);
        console.error(`CLEANUP ERROR: could not remove this run's fixture table (${error.message}).`);
      }
    }
    userCleanup = await cleanupRegisteredAuthUsers(users, (id) => deleteUser(baseUrl, serviceKey, id),
      (id) => verifyUserAndCollectionsAbsent(baseUrl, serviceKey, db, id));
    for (const failure of userCleanup.failures) {
      cleanupErrors.push(failure.error);
      console.error(`CLEANUP ERROR: Auth fixture user ${failure.id} was not deleted (${failure.error.message}).`);
    }
    let markerUsersAfter = [];
    let collectionRowsAfter = {};
    try {
      markerUsersAfter = await usersForRunMarker(baseUrl, serviceKey, users.runMarker);
      for (const user of users.users) collectionRowsAfter[user.id] = await fixtureCollectionsAfter(db, user.id);
      if (markerUsersAfter.length || userCleanup.remaining.length || Object.values(collectionRowsAfter).some((countsForUser) => Object.values(countsForUser).some((count) => Number(count) !== 0))) {
        cleanupErrors.push(new Error("Current-run Auth or collection rows remained after verified cleanup."));
      }
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (fixtureTableCreated) {
      try {
        const inventory = await db.query("select to_regclass($1) as table_name", [`public.${tableName}`]);
        if (inventory.rows[0].table_name !== null) cleanupErrors.push(new Error("Current-run temporary PostgREST fixture table remains."));
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      await db.end();
    } catch (error) {
      cleanupErrors.push(error);
    }
    const statusSummary = [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([status, count]) => `${status}=${count}`).join(" ");
    console.log(`HTTP ASSERTIONS: ${httpAssertions}`);
    console.log(`HTTP STATUS CODES: ${statusSummary || "none"}`);
    console.log(`AUTH FIXTURE INVENTORY AFTER: marker=${users.runMarker} marker_users=${markerUsersAfter.length} rows=${JSON.stringify(collectionRowsAfter)}`);
    console.log(`CLEANUP: created_auth_users=${users.users.length} deleted_auth_users=${userCleanup.deleted.length} remaining_auth_users=${userCleanup.remaining.length} failed_auth_user_deletions=${userCleanup.failures.length} fixture_table=${fixtureTableCreated ? (fixtureTableDropped ? "dropped" : "not-dropped") : "not-created"}`);
    console.log(`HTTP INTEGRATION RESULT: ${executionError || cleanupErrors.length ? "FAIL" : "PASS"}`);
  }

  if (cleanupErrors.length && executionError) {
    throw new AggregateError([executionError, ...cleanupErrors], "HTTP test execution and fixture cleanup failed.");
  }
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "HTTP fixture cleanup failed.");
  if (executionError) throw executionError;
}

main().catch((error) => {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
});
