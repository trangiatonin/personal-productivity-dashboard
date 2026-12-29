const SQLSTATE_SERIALIZATION = "40001";
const SQLSTATE_DEADLOCK = "40P01";
const SQLSTATE_CANCELLED = "57014";

export function classifyStatementOutcome(outcome) {
  if (!outcome || typeof outcome !== "object") {
    return { status: "CONNECTION FAILURE", sqlstate: null, commandTag: null };
  }
  if (!outcome.ok) {
    const errorCode = outcome.error?.code ?? null;
    const candidateSqlstate = outcome.sqlstate ?? (typeof errorCode === "string" && /^[0-9A-Z]{5}$/.test(errorCode) ? errorCode : null);
    const sqlstate = candidateSqlstate;
    if (!sqlstate) return { status: "CONNECTION FAILURE", sqlstate: null, errorCode, commandTag: null };
    const status = sqlstate === SQLSTATE_SERIALIZATION
      ? "SERIALIZATION FAILURE"
      : sqlstate === SQLSTATE_DEADLOCK
        ? "DEADLOCK"
        : sqlstate === SQLSTATE_CANCELLED
          ? "TIMEOUT OR CANCELLATION"
          : sqlstate
            ? "STATEMENT REJECTED"
            : "CONNECTION FAILURE";
    return { status, sqlstate, commandTag: null };
  }
  return {
    status: "STATEMENT SUCCEEDED",
    sqlstate: null,
    commandTag: outcome.result?.command ?? outcome.commandTag ?? null,
  };
}

export function classifyTransactionEnd(outcome, expected = "COMMIT") {
  const expectedTag = String(expected).toUpperCase();
  const statement = classifyStatementOutcome(outcome);
  const commandTag = statement.commandTag?.toUpperCase() ?? null;
  if (statement.status !== "STATEMENT SUCCEEDED") {
    return { ...statement, committed: false, expectedTag };
  }
  if (expectedTag === "COMMIT" && commandTag === "COMMIT") {
    return { status: "COMMITTED", committed: true, commandTag, sqlstate: null, expectedTag };
  }
  if (expectedTag === "COMMIT" && commandTag === "ROLLBACK") {
    return { status: "ABORTED BEFORE COMMIT", committed: false, commandTag, sqlstate: null, expectedTag };
  }
  if (expectedTag === "ROLLBACK" && commandTag === "ROLLBACK") {
    return { status: "ROLLED BACK", committed: false, commandTag, sqlstate: null, expectedTag };
  }
  return {
    status: "UNEXPECTED COMMAND TAG",
    committed: false,
    commandTag,
    sqlstate: null,
    expectedTag,
  };
}

export function didCommit(outcome) {
  return classifyTransactionEnd(outcome, "COMMIT").committed;
}
