import assert from "node:assert/strict";
import test from "node:test";
import { analyzeTaskGraph, isTaskGraphAcyclic } from "./task-graph-oracle.mjs";

function task(user, id, numeric = false, parent = null, parentNumeric = null) {
  return { user_id: user, id, id_is_number: numeric, parent_task_id: parent, parent_task_id_is_number: parentNumeric };
}

test("numeric ID 1 and string ID \"1\" are separate typed graph nodes", () => {
  const result = analyzeTaskGraph([task("u", "1", true, "1", false), task("u", "1", false)]);
  assert.equal(result.typedNodeCount, 2);
  assert.equal(result.acyclic, true);
});

test("same task identity text belongs to independent user graphs", () => {
  const result = analyzeTaskGraph([task("u1", "same"), task("u2", "same")]);
  assert.equal(result.typedNodeCount, 2);
  assert.equal(result.acyclic, true);
  assert.equal(result.typedGraphValid, true);
});

test("two-node and three-node cycles are found using typed parent identities", () => {
  assert.equal(isTaskGraphAcyclic([task("u", "a", false, "b", false), task("u", "b", false, "a", false)]), false);
  const three = analyzeTaskGraph([
    task("u", "a", false, "b", false), task("u", "b", false, "c", false), task("u", "c", false, "a", false),
  ]);
  assert.equal(three.acyclic, false);
  assert.equal(three.cycles[0].length, 3);
});

test("a valid multi-node parent chain is acyclic", () => {
  assert.equal(isTaskGraphAcyclic([
    task("u", "leaf", false, "middle", false), task("u", "middle", false, "root", false), task("u", "root"),
  ]), true);
});

test("oracle catches a cycle introduced by a multi-row UPDATE", () => {
  const before = [task("u", "a"), task("u", "b"), task("u", "c")];
  const afterMultiRowUpdate = [task("u", "a", false, "b", false), task("u", "b", false, "a", false), task("u", "c")];
  assert.equal(isTaskGraphAcyclic(before), true);
  assert.equal(isTaskGraphAcyclic(afterMultiRowUpdate), false);
});

test("parent pair inconsistency is not accepted as an acyclic graph", () => {
  assert.equal(isTaskGraphAcyclic([task("u", "a", false, "b", null)]), false);
});

test("typed graph oracle reports a dangling parent with its complete typed identity", () => {
  const result = analyzeTaskGraph([task("u", "child", false, "missing", true)]);
  assert.equal(result.acyclic, true);
  assert.equal(result.typedGraphValid, false);
  assert.deepEqual(result.danglingParents, [{
    user_id: "u",
    id: "child",
    id_is_number: false,
    parent_task_id: "missing",
    parent_task_id_is_number: true,
  }]);
});
