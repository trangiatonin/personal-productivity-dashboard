import assert from "node:assert/strict";
import test from "node:test";
import { PER_USER_GUARD_CONTRACTS, PER_USER_GUARD_CONTRACT_COVERAGE, PER_USER_GUARD_SPECIAL_CASES, R4_ORACLE_REQUIREMENTS } from "./per-user-guard-contracts.mjs";

test("future per-user guard contracts remain explicit and not applicable before R4", () => {
  assert.equal(new Set(PER_USER_GUARD_CONTRACTS.map((item) => item.id)).size, PER_USER_GUARD_CONTRACTS.length);
  assert.ok(PER_USER_GUARD_CONTRACTS.every((item) => [
    "R4 per-user graph guard candidate exists",
    "R4 guard row lifecycle exists",
    "R4 version-changing guard candidate exists",
  ].includes(item.prerequisite)));
  assert.equal(PER_USER_GUARD_SPECIAL_CASES.length, 2);
  assert.equal(PER_USER_GUARD_CONTRACT_COVERAGE.coverage_kind, "metadata");
  assert.equal(PER_USER_GUARD_CONTRACT_COVERAGE.executable, false);
  assert.ok(PER_USER_GUARD_SPECIAL_CASES.every((item) => item.coverage_kind === "metadata" && item.executable === false));
  assert.match(PER_USER_GUARD_SPECIAL_CASES[0].expectation, /fail-fast/);
  assert.match(PER_USER_GUARD_SPECIAL_CASES[1].expectation, /REPEATABLE READ/);
  assert.deepEqual(R4_ORACLE_REQUIREMENTS.map((item) => item.id), ["typed_graph_oracle", "dangling_parent_detection", "cross_user_independence", "guard_held_nowait", "guard_committed_stale_repeatable_read_snapshot"]);
});
