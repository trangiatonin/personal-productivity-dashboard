import assert from "node:assert/strict";
import test from "node:test";
import { cleanupRegisteredAuthUsers, createAndRegisterAuthUser, createAuthFixtureRegistry, inventoryThenClose, markAuthFixtureDeleted, paginateAuthAdminUsers } from "./auth-fixtures.mjs";

test("Auth admin pagination visits all pages and rejects malformed or duplicate inventory", async () => {
  const requested = [];
  const users = await paginateAuthAdminUsers(async (page, perPage) => {
    requested.push([page, perPage]);
    return page === 1
      ? { users: Array.from({ length: 2 }, (_, index) => ({ id: `page-one-${index}` })) }
      : { users: [{ id: "page-two" }] };
  }, { pageSize: 2, maxPages: 3 });
  assert.deepEqual(requested, [[1, 2], [2, 2]]);
  assert.equal(users.length, 3);
  await assert.rejects(paginateAuthAdminUsers(async () => ({ users: "truncated" })), /malformed/);
  await assert.rejects(paginateAuthAdminUsers(async (page) => page === 1
    ? [{ id: "duplicate" }, { id: "other" }]
    : [{ id: "duplicate" }], { pageSize: 2 }), /repeated user ID/);
  await assert.rejects(paginateAuthAdminUsers(async () => Array.from({ length: 2 }, (_, index) => ({ id: `user-${index}` })), { pageSize: 2, maxPages: 1 }), /safety limit/);
});

test("final Auth inventory failure still closes the DB and keeps both cleanup failures", async () => {
  let closed = false;
  const inventoryFailure = new Error("injected final inventory failure");
  const closeFailure = new Error("injected connection close failure");
  await assert.rejects(inventoryThenClose({
    inventory: async () => { throw inventoryFailure; },
    close: async () => { closed = true; throw closeFailure; },
  }), (error) => {
    assert.equal(error instanceof AggregateError, true);
    assert.deepEqual(error.errors, [inventoryFailure, closeFailure]);
    return true;
  });
  assert.equal(closed, true);
});

test("Auth creation is registered before a failing login and can be cleaned up", async () => {
  const registry = [];
  await assert.rejects(createAndRegisterAuthUser({
    registry,
    create: async () => ({ id: "fixture-created-by-this-test" }),
    login: async () => { throw new Error("injected login failure"); },
  }), /injected login failure/);
  assert.deepEqual(registry, ["fixture-created-by-this-test"]);

  const deleted = [];
  const result = await cleanupRegisteredAuthUsers(registry, async (id) => deleted.push(id));
  assert.deepEqual(deleted, ["fixture-created-by-this-test"]);
  assert.deepEqual(result.deleted, ["fixture-created-by-this-test"]);
  assert.deepEqual(result.failures, []);
});

test("Auth cleanup is limited to this invocation's registry and reports failures", async () => {
  const currentRunRegistry = ["current-run-user-a", "current-run-user-b"];
  const deleted = [];
  const result = await cleanupRegisteredAuthUsers(currentRunRegistry, async (id) => {
    if (id === "current-run-user-b") throw new Error("injected delete failure");
    deleted.push(id);
  });

  assert.deepEqual(deleted, ["current-run-user-a"]);
  assert.deepEqual(result.deleted, ["current-run-user-a"]);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].id, "current-run-user-b");
  assert.match(result.failures[0].error.message, /injected delete failure/);
});

test("a run marker scopes fixture inventory and cleanup verification is mandatory when supplied", async () => {
  const registry = createAuthFixtureRegistry("ppd-r24-run-unique-001");
  await createAndRegisterAuthUser({
    registry,
    email: `${registry.runMarker}-a@example.invalid`,
    create: async () => ({ id: "run-user-a", email: `${registry.runMarker}-a@example.invalid` }),
    login: async () => ({ access_token: "fixture-token" }),
  });
  assert.equal(registry.users[0].email.startsWith(registry.runMarker), true);
  const result = await cleanupRegisteredAuthUsers(
    registry,
    async (id) => assert.equal(id, "run-user-a"),
    async () => true,
  );
  assert.deepEqual(result.deleted, ["run-user-a"]);
  assert.deepEqual(result.remaining, []);
  assert.equal(registry.users[0].status, "verified_deleted");
});

test("ambiguous create response reconciles only exact current-run identity before cleanup", async () => {
  const registry = createAuthFixtureRegistry("ppd-r24-run-reconcile-002");
  const email = `${registry.runMarker}-lost-response@example.invalid`;
  await assert.rejects(createAndRegisterAuthUser({
    registry,
    email,
    create: async () => { throw new Error("injected response lost after server commit"); },
    reconcile: async ({ email: requested, runMarker }) => {
      assert.equal(requested, email);
      assert.equal(runMarker, registry.runMarker);
      return [{ id: "reconciled-user", email }];
    },
    login: async () => ({ access_token: "unused" }),
  }), /response lost/);
  assert.deepEqual(registry.users.map((item) => item.id), ["reconciled-user"]);
  const cleaned = [];
  const cleanup = await cleanupRegisteredAuthUsers(registry, async (id) => cleaned.push(id), async () => true);
  assert.deepEqual(cleaned, ["reconciled-user"]);
  assert.deepEqual(cleanup.failures, []);
});

test("a rejected cleanup verification remains a harness failure and keeps the fixture registered", async () => {
  const registry = createAuthFixtureRegistry("ppd-r24-run-cleanup-003");
  registry.users.push({ id: "stuck-user", email: `${registry.runMarker}-stuck@example.invalid`, status: "registered" });
  const result = await cleanupRegisteredAuthUsers(registry, async () => {}, async () => false);
  assert.equal(result.failures.length, 1);
  assert.equal(result.remaining.includes("stuck-user"), true);
  assert.equal(registry.users[0].status, "registered");
});

test("a registry cannot silently accept an identity from another run marker", async () => {
  const registry = createAuthFixtureRegistry("ppd-r24-run-scoped-004");
  await assert.rejects(createAndRegisterAuthUser({
    registry,
    email: "foreign@example.invalid",
    create: async () => ({ id: "foreign-user", email: "foreign@example.invalid" }),
    login: async () => ({ access_token: "unused" }),
  }), /outside this test run marker/);
  assert.equal(markAuthFixtureDeleted(registry, "foreign-user"), false);
});

test("cleanup refuses a registry identity whose email is not an exact current-run identity", async () => {
  const registry = createAuthFixtureRegistry("ppd-r24-run-exact-005");
  registry.users.push({ id: "foreign-user", email: `x-${registry.runMarker}-foreign@example.invalid`, status: "registered" });
  let deleted = false;
  const result = await cleanupRegisteredAuthUsers(registry, async () => { deleted = true; });
  assert.equal(deleted, false);
  assert.equal(result.failures.length, 1);
  assert.equal(result.remaining.includes("foreign-user"), true);
});
