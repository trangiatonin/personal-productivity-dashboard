import assert from "node:assert/strict";
import test from "node:test";
import { cleanupRegisteredAuthUsers, createAndRegisterAuthUser } from "./auth-fixtures.mjs";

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
