export const PER_USER_GUARD_CONTRACTS = Object.freeze([
  { id: "same_user_contention", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "cross_user_independence", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "repeatable_read_stale_snapshot_after_commit", prerequisite: "R4 version-changing guard candidate exists" },
  { id: "read_committed_retryable_contention", prerequisite: "R4 version-changing guard candidate exists" },
  { id: "serializable_graph_writes", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "opposite_order_multi_row_update", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "content_update_then_graph_update", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "explicit_row_locks_then_graph_update", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "multi_statement_transactions", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "auth_delete_then_graph_write", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "graph_write_then_auth_delete", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "missing_guard_fails_closed", prerequisite: "R4 guard row lifecycle exists" },
  { id: "guard_version_rollback_and_lifecycle", prerequisite: "R4 version-changing guard candidate exists" },
  { id: "authenticated_service_role_multi_owner", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "upsert_graph_change_paths", prerequisite: "R4 per-user graph guard candidate exists" },
  { id: "independent_user_graph_no_scan_or_block", prerequisite: "R4 per-user graph guard candidate exists" },
]);

export const PER_USER_GUARD_SPECIAL_CASES = Object.freeze([
  {
    id: "guard_held_nowait",
    expectation: "Candidate returns a fail-fast result while the same user's guard is held; advisory-lock waits are not required.",
  },
  {
    id: "guard_committed_stale_repeatable_read_snapshot",
    expectation: "A transaction whose REPEATABLE READ snapshot predates a committed guard version change is rejected after the guard is no longer contended.",
  },
]);
