import assert from "node:assert/strict";
import test from "node:test";
import { PER_USER_GUARD_CONTRACTS, PER_USER_GUARD_SPECIAL_CASES } from "./per-user-guard-contracts.mjs";

test("future per-user guard contracts remain explicit and not applicable before R4", () => {
  assert.equal(new Set(PER_USER_GUARD_CONTRACTS.map((item) => item.id)).size, PER_USER_GUARD_CONTRACTS.length);
  assert.ok(PER_USER_GUARD_CONTRACTS.every((item) => [
    "R4 per-user graph guard candidate exists",
    "R4 guard row lifecycle exists",
    "R4 version-changing guard candidate exists",
  ].includes(item.prerequisite)));
  assert.equal(PER_USER_GUARD_SPECIAL_CASES.length, 2);
  assert.match(PER_USER_GUARD_SPECIAL_CASES[0].expectation, /fail-fast/);
  assert.match(PER_USER_GUARD_SPECIAL_CASES[1].expectation, /REPEATABLE READ/);
});
