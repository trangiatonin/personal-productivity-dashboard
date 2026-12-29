import assert from "node:assert/strict";
import test from "node:test";
import { classifyStatementOutcome, classifyTransactionEnd, didCommit } from "./transaction-outcome.mjs";

test("statement success is distinct from rejected statements and transaction end", () => {
  assert.equal(classifyStatementOutcome({ ok: true, result: { command: "UPDATE", rowCount: 1 } }).status, "STATEMENT SUCCEEDED");
  assert.deepEqual(classifyStatementOutcome({ ok: false, error: { code: "23514" } }), {
    status: "STATEMENT REJECTED", sqlstate: "23514", commandTag: null,
  });
});

test("COMMIT only counts as committed when PostgreSQL returns the COMMIT command tag", () => {
  const committed = { ok: true, result: { command: "COMMIT" } };
  const aborted = { ok: true, result: { command: "ROLLBACK" } };
  assert.equal(classifyTransactionEnd(committed).status, "COMMITTED");
  assert.equal(didCommit(committed), true);
  assert.equal(classifyTransactionEnd(aborted).status, "ABORTED BEFORE COMMIT");
  assert.equal(didCommit(aborted), false);
});

test("COMMIT SQLSTATE, rollback, timeout, and connection failures stay distinct", () => {
  assert.equal(classifyTransactionEnd({ ok: false, error: { code: "40001" } }).status, "SERIALIZATION FAILURE");
  assert.equal(classifyTransactionEnd({ ok: false, error: { code: "40P01" } }).status, "DEADLOCK");
  assert.equal(classifyTransactionEnd({ ok: false, error: { code: "57014" } }).status, "TIMEOUT OR CANCELLATION");
  assert.equal(classifyTransactionEnd({ ok: false, error: { code: "ECONNRESET" } }).status, "CONNECTION FAILURE");
  assert.equal(classifyTransactionEnd({ ok: true, result: { command: "ROLLBACK" } }, "ROLLBACK").status, "ROLLED BACK");
});

test("unexpected command tags and statement-level outcomes cannot be mistaken for commit", () => {
  assert.equal(classifyTransactionEnd({ ok: true, result: { command: "UPDATE" } }).status, "UNEXPECTED COMMAND TAG");
  assert.equal(didCommit({ ok: false, error: { code: "23514" } }), false);
});
