import assert from "node:assert/strict";
import test from "node:test";
import { NOTE_LINK_CASES, NOTE_NULL_MATRIX, NOTE_NUMERIC_FLAG_TRUE, SUPPORTED_NOTE_LINK_TYPES } from "./note-link-contracts.mjs";

test("Note link contract enumerates all eight NULL combinations and treats false as present", () => {
  assert.equal(NOTE_NULL_MATRIX.length, 8);
  assert.equal(NOTE_NULL_MATRIX.filter((item) => item.valid).length, 2);
  assert.equal(NOTE_NULL_MATRIX.find((item) => item.type === "tasks" && item.flag === false && item.id === "target").valid, true);
  assert.deepEqual(SUPPORTED_NOTE_LINK_TYPES, ["tasks", "goals", "projects"]);
  assert.equal(NOTE_NUMERIC_FLAG_TRUE.valid, true);
  assert.equal(NOTE_NUMERIC_FLAG_TRUE.flag, true);
  assert.equal(NOTE_LINK_CASES.length, 9);
});
