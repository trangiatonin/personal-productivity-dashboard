import assert from "node:assert/strict";
import test from "node:test";
import { withScratchDatabases } from "./native-postgres-runner-core.mjs";

test("migration failure stops execution and drops only databases created by this run", async () => {
  const existing = new Set();
  const created = [];
  const dropped = [];
  const steps = [];
  await assert.rejects(withScratchDatabases({
    names: ["ppd_ci_fresh_0123456789ab", "ppd_ci_legacy_0123456789ab"],
    exists: async (name) => existing.has(name),
    create: async (name) => { existing.add(name); created.push(name); },
    run: async ([fresh]) => {
      steps.push("migration 00000");
      steps.push("migration 00001");
      throw new Error(`psql failed against ${fresh}`);
    },
    drop: async (name) => { existing.delete(name); dropped.push(name); },
  }), /psql failed/);
  assert.deepEqual(steps, ["migration 00000", "migration 00001"]);
  assert.deepEqual(dropped, created.toReversed());
  assert.equal(existing.size, 0);
});

test("pre-existing database is rejected and never dropped", async () => {
  const existing = new Set(["ppd_ci_fresh_0123456789ab"]);
  const dropped = [];
  await assert.rejects(withScratchDatabases({
    names: ["ppd_ci_fresh_0123456789ab"],
    exists: async (name) => existing.has(name),
    create: async () => assert.fail("must not create an existing database"),
    run: async () => assert.fail("must not run migrations"),
    drop: async (name) => dropped.push(name),
  }), /Refusing to reuse pre-existing database/);
  assert.deepEqual(dropped, []);
  assert.equal(existing.size, 1);
});

test("pre-existing second database preserves it and cleans the first scratch database", async () => {
  const existing = new Set(["ppd_ci_legacy_0123456789ab"]);
  const dropped = [];
  await assert.rejects(withScratchDatabases({
    names: ["ppd_ci_fresh_0123456789ab", "ppd_ci_legacy_0123456789ab"],
    exists: async (name) => existing.has(name),
    create: async (name) => existing.add(name),
    run: async () => assert.fail("must not run migrations"),
    drop: async (name) => { existing.delete(name); dropped.push(name); },
  }), /Refusing to reuse pre-existing database/);
  assert.deepEqual(dropped, ["ppd_ci_fresh_0123456789ab"]);
  assert.deepEqual([...existing], ["ppd_ci_legacy_0123456789ab"]);
});
