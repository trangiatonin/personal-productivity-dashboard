import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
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

async function createUser(baseUrl, serviceKey, anonKey, suffix, label) {
  const email = `env063-${suffix}-${label}@example.invalid`;
  const password = `${randomBytes(32).toString("base64url")}Aa9!`;
  const created = await apiRequest(baseUrl, serviceKey, serviceKey, "/auth/v1/admin/users", {
    method: "POST",
    body: { email, password, email_confirm: true },
    label: "Auth admin user creation",
  });
  expectStatus(created.response, 200, "Auth admin user creation");
  const user = created.value?.user ?? created.value;
  verify(typeof user?.id === "string", "Auth API returned a created user ID");

  const login = await apiRequest(baseUrl, anonKey, null, "/auth/v1/token?grant_type=password", {
    method: "POST",
    body: { email, password },
    label: "Auth password login",
  });
  expectStatus(login.response, 200, "Auth password login");
  verify(typeof login.value?.access_token === "string", "Auth login returned a JWT");
  verify(login.value?.user?.id === user.id, "Auth JWT belongs to its newly created user");
  return { id: user.id, email, token: login.value.access_token };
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

async function exerciseCollection({ baseUrl, anonKey, serviceKey, userA, userB, suffix, collection }) {
  const idA = `env063-${suffix}-a`;
  const idB = `env063-${suffix}-b`;
  const idWrongInsert = `env063-${suffix}-wrong-insert`;
  const privateA = `A_PRIVATE_${suffix}_${collection}`;
  const privateB = `B_PRIVATE_${suffix}_${collection}`;
  const now = new Date().toISOString();
  const rowA = payloadFor(collection, userA.id, idA, privateA, now);
  const rowB = payloadFor(collection, userB.id, idB, privateB, now);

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

  const ownGet = await apiRequest(baseUrl, anonKey, userA.token, restPath(collection, identityFilters(userA.id, idA)), {
    label: `User A ${collection} own select`,
  });
  expectStatus(ownGet.response, 200, `User A ${collection} own select`);
  expectArray(ownGet.value, 1, `User A ${collection} own select`);

  const otherGet = await apiRequest(baseUrl, anonKey, userA.token, restPath(collection, identityFilters(userB.id, idB)), {
    label: `User A ${collection} cross-user select`,
  });
  expectStatus(otherGet.response, 200, `User A ${collection} cross-user select`);
  expectArray(otherGet.value, 0, `User A ${collection} cross-user select`);
  verify(!otherGet.text.includes(privateB), `User A ${collection} response hides User B data`);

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

  const wrongOwnerInsert = await apiRequest(baseUrl, anonKey, userA.token, `/rest/v1/${collection}`, {
    method: "POST",
    headers: { prefer: "return=representation" },
    body: payloadFor(collection, userB.id, idWrongInsert, `WRONG_OWNER_${suffix}`, now),
    label: `User A ${collection} wrong-owner insert`,
  });
  expectDenied(wrongOwnerInsert.response, `User A ${collection} wrong-owner insert`, [401, 403]);

  const otherUpdate = await apiRequest(baseUrl, anonKey, userA.token,
    restPath(collection, identityFilters(userB.id, idB)), {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: { updated_at: new Date(Date.now() + 2000).toISOString() },
      label: `User A ${collection} cross-user update`,
    });
  expectStatus(otherUpdate.response, 200, `User A ${collection} cross-user update`);
  expectArray(otherUpdate.value, 0, `User A ${collection} cross-user update`);

  const otherDelete = await apiRequest(baseUrl, anonKey, userA.token,
    restPath(collection, identityFilters(userB.id, idB)), {
      method: "DELETE",
      headers: { prefer: "return=representation" },
      label: `User A ${collection} cross-user delete`,
    });
  expectStatus(otherDelete.response, 200, `User A ${collection} cross-user delete`);
  expectArray(otherDelete.value, 0, `User A ${collection} cross-user delete`);

  const ownerChange = await apiRequest(baseUrl, anonKey, userA.token,
    restPath(collection, identityFilters(userA.id, idA)), {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: { user_id: userB.id },
      label: `User A ${collection} wrong-owner update`,
    });
  expectDenied(ownerChange.response, `User A ${collection} wrong-owner update`, [400, 401, 403, 409]);

  const serviceQuery = await apiRequest(baseUrl, serviceKey, serviceKey,
    restPath(collection, { id: `in.(${idA},${idB})` }), {
      label: `service_role ${collection} cross-user select`,
    });
  expectStatus(serviceQuery.response, 200, `service_role ${collection} cross-user select`);
  expectArray(serviceQuery.value, 2, `service_role ${collection} cross-user select`);
  verify(new Set(serviceQuery.value.map((row) => row.user_id)).size === 2,
    `service_role ${collection} sees both fixture owners`);

  const bOwnGet = await apiRequest(baseUrl, anonKey, userB.token, restPath(collection, {
    select: "*",
    ...identityFilters(userB.id, idB),
  }), {
    label: `User B ${collection} own select after isolation attempts`,
  });
  expectStatus(bOwnGet.response, 200, `User B ${collection} own select after isolation attempts`);
  expectArray(bOwnGet.value, 1, `User B ${collection} own select after isolation attempts`);
  verify(bOwnGet.text.includes(privateB), `User B ${collection} retains its private fixture`);
  verify(new Date(bOwnGet.value[0]?.updated_at).getTime() === new Date(now).getTime(),
    `User A ${collection} update attempt leaves User B unchanged`);

  const aAfterOwnerChange = await apiRequest(baseUrl, anonKey, userA.token,
    restPath(collection, identityFilters(userA.id, idA)), {
      label: `User A ${collection} remains owner after rejected update`,
    });
  expectStatus(aAfterOwnerChange.response, 200, `User A ${collection} remains owner after rejected update`);
  expectArray(aAfterOwnerChange.value, 1, `User A ${collection} remains owner after rejected update`);

  const bAfterOwnerChange = await apiRequest(baseUrl, anonKey, userB.token,
    restPath(collection, identityFilters(userB.id, idA)), {
      label: `User B ${collection} does not gain ownership after rejected update`,
    });
  expectStatus(bAfterOwnerChange.response, 200, `User B ${collection} does not gain ownership after rejected update`);
  expectArray(bAfterOwnerChange.value, 0, `User B ${collection} does not gain ownership after rejected update`);

  const ownUpdate = await apiRequest(baseUrl, anonKey, userA.token,
    restPath(collection, identityFilters(userA.id, idA)), {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: { updated_at: new Date(Date.now() + 3000).toISOString() },
      label: `User A ${collection} own update`,
    });
  expectStatus(ownUpdate.response, 200, `User A ${collection} own update`);
  expectArray(ownUpdate.value, 1, `User A ${collection} own update`);

  const ownDelete = await apiRequest(baseUrl, anonKey, userA.token,
    restPath(collection, identityFilters(userA.id, idA)), {
      method: "DELETE",
      headers: { prefer: "return=representation" },
      label: `User A ${collection} own delete`,
    });
  expectStatus(ownDelete.response, 200, `User A ${collection} own delete`);
  expectArray(ownDelete.value, 1, `User A ${collection} own delete`);

  const bOwnUpdate = await apiRequest(baseUrl, anonKey, userB.token,
    restPath(collection, identityFilters(userB.id, idB)), {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: { updated_at: new Date(Date.now() + 4000).toISOString() },
      label: `User B ${collection} own update`,
    });
  expectStatus(bOwnUpdate.response, 200, `User B ${collection} own update`);
  expectArray(bOwnUpdate.value, 1, `User B ${collection} own update`);

  if (collection !== "projects") {
    const bOwnDelete = await apiRequest(baseUrl, anonKey, userB.token,
      restPath(collection, identityFilters(userB.id, idB)), {
        method: "DELETE",
        headers: { prefer: "return=representation" },
        label: `User B ${collection} own delete`,
      });
    expectStatus(bOwnDelete.response, 200, `User B ${collection} own delete`);
    expectArray(bOwnDelete.value, 1, `User B ${collection} own delete`);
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
  const users = [];
  let fixtureTableCreated = false;
  let fixtureTableDropped = false;
  let cleanupError;
  let executionError;
  const tableName = `env063_policy_${suffix.slice(0, 16)}`;
  const privateTableMarkerA = `NEW_TABLE_A_${suffix}`;
  const privateTableMarkerB = `NEW_TABLE_B_${suffix}`;

  try {
    await db.connect();
    await verifyPostgresIdentity(db, databaseTarget);
    const userA = await createUser(baseUrl, serviceKey, anonKey, suffix, "a");
    users.push(userA);
    const userB = await createUser(baseUrl, serviceKey, anonKey, suffix, "b");
    users.push(userB);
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
    await db.query(`insert into ${newTable} (id, user_id, marker) values ($1, $2, $3), ($4, $5, $6)`, [
      "a", userA.id, privateTableMarkerA, "b", userB.id, privateTableMarkerB,
    ]);
    await db.query("notify pgrst, 'reload schema'");

    const newTableGet = `/rest/v1/${tableName}?select=id,user_id,marker`;
    const anonBeforeGrant = await waitForHttpStatus(baseUrl, anonKey, anonKey, newTableGet, {
      label: "New public table before explicit grant (anon)",
    }, [401, 403, 404]);
    expectDenied(anonBeforeGrant.response, "New public table before explicit grant (anon)", [401, 403, 404]);
    for (const [label, apiKey, bearer] of [
      ["authenticated", anonKey, userA.token],
      ["service_role", serviceKey, serviceKey],
    ]) {
      const ungranted = await apiRequest(baseUrl, apiKey, bearer, newTableGet, {
        label: `New public table before explicit grant (${label})`,
      });
      expectDenied(ungranted.response, `New public table before explicit grant (${label})`, [401, 403, 404]);
    }

    await db.query(`alter table ${newTable} enable row level security`);
    await db.query(`grant select on ${newTable} to authenticated`);
    await db.query(`create policy env063_select_own on ${newTable} for select to authenticated using (user_id = (select auth.uid()))`);
    await db.query("notify pgrst, 'reload schema'");

    for (const [owner, expectedId, otherId, otherMarker] of [
      [userA, "a", "b", privateTableMarkerB],
      [userB, "b", "a", privateTableMarkerA],
    ]) {
      const own = await waitForHttpStatus(baseUrl, anonKey, owner.token,
        `/rest/v1/${tableName}?select=id,user_id,marker&user_id=eq.${owner.id}`, {
          label: "New-table explicitly granted owner select",
        }, [200]);
      expectStatus(own.response, 200, "New-table explicitly granted owner select");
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

    console.log("RLS ISOLATION MATRIX: A/B own CRUD=allowed on all six; A↔B SELECT=empty; cross-owner UPDATE/DELETE=0 rows; wrong-owner INSERT/ownership change=denied.");
    console.log("ROLE BOUNDARIES: anon CRUD denied on all six; authenticated JWTs are user-scoped; service_role reads both fixture owners on all six.");
    console.log("REFERENTIAL INTEGRITY: missing and cross-user task/note references plus linked-project deletion return HTTP 409 / SQLSTATE 23503 with no User B ID, email, or private marker.");
    console.log("PRIVATE FUNCTIONS: two private helpers are unavailable through PostgREST RPC.");
    console.log("NEW TABLE POLICY: auto_expose_new_tables=false; no API role can read before explicit GRANT; authenticated reads only own row after GRANT plus RLS.");
  } catch (error) {
    executionError = error;
  } finally {
    if (fixtureTableCreated) {
      try {
        await db.query(`drop table if exists public."${tableName}"`);
        fixtureTableDropped = true;
      } catch {
        cleanupError = new Error("Could not remove the uniquely named HTTP-test fixture table.");
      }
    }
    for (const user of [...users].reverse()) {
      try {
        await deleteUser(baseUrl, serviceKey, user.id);
      } catch {
        cleanupError ??= new Error("Could not delete an Auth user created by the HTTP test.");
      }
    }
    await db.end().catch(() => {});
    const statusSummary = [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([status, count]) => `${status}=${count}`).join(" ");
    console.log(`HTTP ASSERTIONS: ${httpAssertions}`);
    console.log(`HTTP STATUS CODES: ${statusSummary || "none"}`);
    console.log(`CLEANUP: created_auth_users=${users.length} deleted_auth_users=${cleanupError ? "incomplete" : users.length} fixture_table=${fixtureTableCreated ? (fixtureTableDropped ? "dropped" : "not-dropped") : "not-created"}`);
    console.log(`HTTP INTEGRATION RESULT: ${executionError || cleanupError ? "FAIL" : "PASS"}`);
  }

  if (cleanupError) throw cleanupError;
  if (executionError) throw executionError;
}

main().catch((error) => {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
});
