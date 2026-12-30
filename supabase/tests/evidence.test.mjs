import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyBaselineInvariants,
  classifyDatabaseQualityGate,
  classifyHarnessExecution,
  classifyGlobalDatabaseQualityGate,
  classifyPrototypeCorrectness,
  classifyResult,
  localEvidence,
  nativeEvidence,
  parseAuthFixtureEvidence,
  parseConcurrencyDetails,
  parseSuiteTerminalSummary,
  parseHttpEvidence,
  parseLocalSuiteExitCodes,
  parseJsonlEvidence,
  parsePgTapEvidence,
  parseScenarioEvidence,
  scenarioCleanupEvidenceComplete,
  evaluateRequiredEvidenceManifest,
  verifyContextCleanupMapping,
  verifiedConcurrencyBaselineExit,
  verifiedLocalBaselineExit,
} from "./evidence.mjs";

const scenarioIds = ["A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3", "B4", "C1", "R1"];
const jsonl = (events) => `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;

function completeConcurrencyEvidence(statuses = {}, { deadlock = false } = {}) {
  const events = [];
  for (const scenario of scenarioIds) {
    const contextId = `ctx-${scenario}`;
    events.push({ scenario, event: "context_open", context_id: contextId });
    events.push({ scenario, event: "connection_identity", context_id: contextId });
    events.push({ scenario, event: "cleanup_complete", context_id: contextId, status: "PASS", inventory_verified: true, connections_closed: true });
    events.push({ scenario, event: "scenario_result", status: statuses[scenario] ?? "PASS" });
  }
  const subcases = {
    A3: ["insert tasks", "update tasks", "insert goals", "update goals", "insert projects", "update projects"],
    A4: ["read committed insert tasks", "read committed update tasks", "read committed insert goals", "read committed update goals", "read committed insert projects", "read committed update projects", "repeatable read insert tasks", "repeatable read update tasks", "repeatable read insert goals", "repeatable read update goals", "repeatable read insert projects", "repeatable read update projects", "serializable insert tasks", "serializable update tasks", "serializable insert goals", "serializable update goals", "serializable insert projects", "serializable update projects"],
    A5: ["note-insert", "task-insert", "task-update"],
    R1: ["parent-task-insert", "parent-task-update", "project-task-insert", "project-task-update", "goal-task-insert", "goal-task-update", "project-finance-insert", "project-finance-update"],
  };
  for (const [scenario, cases] of Object.entries(subcases)) {
    for (const subcase of cases) events.push({ scenario, event: "subscenario_result", subcase, status: "PASS" });
  }
  events.push({ scenario: "A1", event: "race_outcomes", transaction_a_sqlstate: deadlock ? "40P01" : null, transaction_b_sqlstate: null, transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "ROLLBACK", schedule_observation: "blocked", final_state: { dangling_note_count: 0 } });
  events.push({ scenario: "A2", event: "race_outcomes", transaction_a_sqlstate: null, transaction_b_sqlstate: deadlock ? "40P01" : null, transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "ROLLBACK", schedule_observation: "blocked", original_link: { linked_entity_type: "tasks", linked_entity_id: "old-target", linked_entity_id_is_number: false }, original_link_preserved: true, final_state: { dangling_note_count: 0, target_count: 0, note_count: 1, note_state: { linked_entity_type: "tasks", linked_entity_id: "old-target", linked_entity_id_is_number: false } } });
  events.push({ scenario: "SUMMARY", event: "scenario_status_summary", suite: "concurrency", terminal: true, scenarios: scenarioIds.map((id) => ({ id, status: statuses[id] ?? "PASS" })) });
  return jsonl(events);
}

test("missing runtime logs never become PASS or a zero assertion count", () => {
  assert.equal(classifyResult("success", null), "INCONCLUSIVE");
  const http = parseHttpEvidence("", "success");
  assert.equal(http.assertions, "NOT OBSERVED");
  assert.equal(http.result, "INCONCLUSIVE");
  const pgTap = parsePgTapEvidence("", "success");
  assert.equal(pgTap.assertions, "NOT OBSERVED");
  assert.equal(pgTap.result, "INCONCLUSIVE");
  const scenarios = parseScenarioEvidence("", "success");
  assert.equal(scenarios.scenarios.A1, "INCONCLUSIVE");
  assert.equal(scenarios.classification, "INCONCLUSIVE");
});

test("a mid-suite failure remains FAIL and partial matrix evidence remains inconclusive", () => {
  const partial = [
    "ok 1 - first assertion",
    "not ok 2 - second assertion",
    "Files=1, Tests=2",
    "Result: FAIL",
  ].join("\n");
  const pgTap = parsePgTapEvidence(partial, "failure");
  assert.equal(pgTap.assertions, "2");
  assert.equal(pgTap.failed, 1);
  assert.equal(pgTap.result, "FAIL");

  const scenarios = parseScenarioEvidence(JSON.stringify({
    scenario: "SUMMARY", event: "scenario_status_summary", scenarios: [{ id: "A1", status: "PASS" }],
  }), "failure");
  assert.equal(scenarios.scenarios.A1, "INCONCLUSIVE");
  assert.equal(scenarios.scenarios.A2, "INCONCLUSIVE");
  assert.equal(scenarios.classification, "INCONCLUSIVE");

  const report = localEvidence({ commit: "abc", runtime: { log: "", evidence: "" }, tests: "failure" });
  assert.match(report, /HTTP isolation\/new-table coverage: INCONCLUSIVE \(coverage summary not emitted by runtime\)/);
  assert.doesNotMatch(report, /bidirectional six-collection RLS and new-table policy checks passed/);
});

test("JSONL parsing marks malformed lines and missing final newline incomplete", () => {
  const parsed = parseJsonlEvidence('{"event":"start"}\nnull\n{broken');
  assert.deepEqual(parsed.malformedLines, [2, 3]);
  assert.equal(parsed.finalLineTerminated, false);
  assert.equal(parsed.complete, false);
});

test("suite terminal summaries require one matching suite identity and reject truncation", () => {
  const native = jsonl([
    { event: "summary", suite: "POC-03", terminal: true, status: "FAIL" },
    { event: "summary", suite: "architecture-poc-native", terminal: true, overall_status: "FAIL" },
  ]);
  assert.equal(parseSuiteTerminalSummary(native, "architecture-poc-native").complete, true);
  assert.equal(parseSuiteTerminalSummary(`${native}{broken`, "architecture-poc-native").complete, false);
  assert.equal(parseSuiteTerminalSummary(jsonl([
    { event: "summary", suite: "architecture-poc-native", terminal: true },
    { event: "summary", suite: "architecture-poc-native", terminal: true },
  ]), "architecture-poc-native").complete, false);
  assert.equal(parseSuiteTerminalSummary(jsonl([{ event: "summary", suite: "architecture-poc-http", terminal: true }]), "architecture-poc-native").complete, false);
});

test("scenario summary requires the full runtime and subscenario inventory with no contradictions", () => {
  const valid = completeConcurrencyEvidence();
  assert.equal(parseScenarioEvidence(valid, "success").summaryComplete, true);
  const withoutSubcase = valid.replace('{"scenario":"A4","event":"subscenario_result","subcase":"serializable update tasks","status":"PASS"}\n', "");
  assert.equal(parseScenarioEvidence(withoutSubcase, "success").summaryComplete, false);
  const contradictory = valid.replace('{"scenario":"A1","event":"scenario_result","status":"PASS"}', '{"scenario":"A1","event":"scenario_result","status":"FAIL"}');
  assert.equal(parseScenarioEvidence(contradictory, "success").summaryComplete, false);
});

test("HTTP and pgTAP parsers reject duplicate, truncated, and contradictory terminal evidence", () => {
  const coverage = [
    "RLS ISOLATION MATRIX: verified",
    "ROLE BOUNDARIES: verified",
    "NEW TABLE POLICY: verified",
    "REFERENTIAL INTEGRITY: verified",
    "PRIVATE FUNCTIONS: verified",
  ].join("\n");
  const goodHttp = `HTTP ASSERTIONS: 5\nHTTP STATUS CODES: 200=1 409=1\n${coverage}\nCLEANUP: created_auth_users=2 deleted_auth_users=2 remaining_auth_users=0 failed_auth_user_deletions=0 fixture_table=dropped\nHTTP INTEGRATION RESULT: PASS\n`;
  assert.equal(parseHttpEvidence(goodHttp, "success").result, "PASS");
  assert.equal(parseHttpEvidence(`${goodHttp}HTTP INTEGRATION RESULT: PASS\n`, "success").result, "INCONCLUSIVE");
  assert.equal(parseHttpEvidence(goodHttp.replace("remaining_auth_users=0", "remaining_auth_users=1"), "success").result, "FAIL");

  const goodPgTap = "ok 1 - one\nFiles=1, Tests=1\nResult: PASS\n";
  assert.equal(parsePgTapEvidence(goodPgTap, "success").result, "PASS");
  assert.equal(parsePgTapEvidence(goodPgTap.replace("Tests=1", "Tests=2"), "success").result, "INCONCLUSIVE");
  assert.equal(parsePgTapEvidence(`${goodPgTap}Result: PASS\n`, "success").result, "INCONCLUSIVE");
});

test("local suite exit inventory must agree with the actual runtime exit code", () => {
  const allPass = "LOCAL DATABASE SUITE EXIT CODES: {\"pgTap\":0,\"authAndConcurrency\":0,\"postgrestRlsHttp\":0,\"architecturePoc\":0}\n";
  assert.equal(parseLocalSuiteExitCodes(allPass, 0).consistent, true);
  assert.equal(parseLocalSuiteExitCodes(allPass.replace("\"pgTap\":0", "\"pgTap\":1"), 0).consistent, false);
  assert.equal(parseLocalSuiteExitCodes(`${allPass}${allPass}`, 0).complete, false);
  assert.equal(parseLocalSuiteExitCodes("", 0).complete, false);
});

test("Auth final inventory is required and must verify zero current-run residue", () => {
  const good = "AUTH FIXTURE INVENTORY AFTER: {\"deleted_ids\":[\"a\"],\"remaining_ids\":[],\"cleanup_failures\":[],\"auth_marker_count\":0,\"inventory\":{\"auth_users\":0,\"collections\":{\"tasks\":0,\"notes\":0}}}\n";
  assert.equal(parseAuthFixtureEvidence(good, "success").status, "PASS");
  assert.equal(parseAuthFixtureEvidence("AUTH FIXTURE INVENTORY AFTER: verification failed\n", "failure").complete, false);
  assert.equal(parseAuthFixtureEvidence(good.replace("\"remaining_ids\":[]", "\"remaining_ids\":[\"a\"]"), "success").status, "FAIL");
});

test("baseline FAIL stays separate from a passing candidate prototype", () => {
  const concurrency = jsonl([
    { scenario: "A1", event: "race_outcomes", transaction_a_sqlstate: "40P01", transaction_b_commit_command_tag: "COMMIT", schedule_observation: "blocked", final_state: { dangling_note_count: 0 } },
    { scenario: "A2", event: "race_outcomes", transaction_a_commit_command_tag: "COMMIT", transaction_b_sqlstate: "40P01", schedule_observation: "blocked", final_state: { dangling_note_count: 0 } },
    { scenario: "SUMMARY", event: "scenario_status_summary", scenarios: scenarioIds.map((id) => ({ id, status: ["A1", "A2"].includes(id) ? "FAIL" : "PASS" })) },
    { scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_result", status: "CONFIRMED", deletion: { statement: { attempted: true, ok: false, sqlstate: "23514", command_tag: null }, commit: { attempted: false, ok: false, sqlstate: null, command_tag: null } }, rollback_command_tag: "ROLLBACK", atomicity_verified: true, other_user_unaffected: true },
  ]);
  const nativePoc = jsonl([
    { poc: "POC-03", event: "race_result", isolation: "REPEATABLE READ", graph_has_cycle: true, transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "COMMIT", final_typed_graph: [{ id: "a", parent_task_id: "b" }, { id: "b", parent_task_id: "a" }], graph_oracle: { acyclic: false, cycles: [["a", "b"]] } },
    { event: "assertion", status: "PASS", description: "prototype candidate contract" },
    { event: "summary", suite: "architecture-poc-native", terminal: true, status: "PASS", candidate_prototype_status: "PASS" },
  ]);
  const httpPoc = jsonl([{ event: "baseline_null_matrix_result", accepted_invalid_count: 1 }]);
  const baseline = classifyBaselineInvariants({ concurrency, nativePoc, httpPoc, stepOutcome: "failure" });
  const prototype = classifyPrototypeCorrectness(nativePoc, "success", "architecture-poc-native");
  assert.equal(baseline.status, "FAIL");
  assert.equal(baseline.findings.find((item) => item.id === "DB-02/CF-01").status, "FAIL");
  assert.equal(baseline.findings.find((item) => item.id === "DB-01/CF-03").status, "FAIL");
  assert.equal(baseline.findings.find((item) => item.id.includes("CF-04")).status, "FAIL");
  assert.equal(prototype.status, "PASS");
  assert.equal(classifyDatabaseQualityGate({ baseline: baseline.status, prototype: prototype.status, harness: "PASS" }), "FAIL");
});

test("global required runtime manifest passes only when native and Supabase evidence each pass", () => {
  const native = evaluateRequiredEvidenceManifest("native", { native_invariants: "PASS", rr_cycle: "PASS", legacy_auth_deletion: "PASS" });
  const supabase = evaluateRequiredEvidenceManifest("supabase", { http_rls: "PASS", auth: "PASS", local_invariants: "PASS" });
  assert.equal(classifyGlobalDatabaseQualityGate({ manifests: { native, supabase }, runtimeGates: { native: "PASS", supabase: "PASS" }, baseline: "PASS", prototype: "PASS", harness: "PASS", runtimeExitCodes: [0, 0] }), "PASS");

  const missingNative = evaluateRequiredEvidenceManifest("native", { native_invariants: "PASS" });
  assert.deepEqual(missingNative.missing, ["rr_cycle", "legacy_auth_deletion"]);
  assert.equal(classifyGlobalDatabaseQualityGate({ manifests: { native: missingNative, supabase }, runtimeGates: { native: "PASS", supabase: "PASS" }, baseline: "PASS", prototype: "PASS", harness: "PASS" }), "FAIL");

  const missingHttp = evaluateRequiredEvidenceManifest("supabase", { auth: "PASS", local_invariants: "PASS" });
  assert.deepEqual(missingHttp.missing, ["http_rls"]);
  assert.equal(classifyGlobalDatabaseQualityGate({ manifests: { native, supabase: missingHttp }, runtimeGates: { native: "PASS", supabase: "PASS" }, baseline: "PASS", prototype: "PASS", harness: "PASS" }), "FAIL");
  assert.equal(classifyGlobalDatabaseQualityGate({ manifests: { native, supabase }, runtimeGates: { native: "PASS", supabase: "PASS" }, baseline: "FAIL", prototype: "PASS", harness: "PASS" }), "FAIL");
});

test("prior POC baseline finding events remain classifiable without rewriting archived evidence", () => {
  const baseline = classifyBaselineInvariants({
    nativePoc: jsonl([{ event: "baseline_finding", id: "DB-01/CF-03", status: "FAIL", actual: "Both transactions committed and the graph contains a cycle." }]),
    httpPoc: jsonl([{ event: "baseline_null_match_simple_bypass", classification: "FAIL", status: 201 }]),
    stepOutcome: "failure",
  });
  assert.equal(baseline.findings.find((item) => item.id === "DB-01/CF-03").status, "FAIL");
  assert.equal(baseline.findings.find((item) => item.id === "DB-02/CF-01").status, "FAIL");
});

test("runtime interruption, incomplete evidence, and cleanup failure cannot pass the harness", () => {
  assert.equal(classifyHarnessExecution({ runtimeOutcome: "failure", runtimeExitCode: 1, summaryComplete: false, evidenceComplete: false }), "INCONCLUSIVE");
  assert.equal(classifyHarnessExecution({ runtimeOutcome: "success", runtimeExitCode: 0, summaryComplete: true, evidenceComplete: true, cleanupStatuses: ["FAIL"] }), "FAIL");
  assert.equal(classifyDatabaseQualityGate({ baseline: "PASS", prototype: "PASS", harness: "PASS", runtimeExitCodes: [1] }), "FAIL");
  assert.equal(classifyHarnessExecution({ runtimeOutcome: "failure", runtimeExitCode: 1, summaryComplete: true, evidenceComplete: true }), "FAIL");
  assert.equal(classifyHarnessExecution({ runtimeOutcome: "failure", runtimeExitCode: 2, summaryComplete: true, evidenceComplete: true, verifiedExpectedFailure: true }), "FAIL");

  const malformedScenario = parseScenarioEvidence('{"scenario":"SUMMARY","event":"scenario_status_summary","scenarios":[]}', "success");
  assert.equal(malformedScenario.summaryComplete, false);
  assert.equal(malformedScenario.classification, "INCONCLUSIVE");
});

test("scenario cleanup maps each context identity 1:1 and detects duplicate masking, missing, and unexpected cleanup", () => {
  const events = completeConcurrencyEvidence();
  assert.equal(scenarioCleanupEvidenceComplete(JSON.parse(`[${events.trim().split(/\r?\n/).join(",")}]`), "failure"), true);
  const parsed = JSON.parse(`[${events.trim().split(/\r?\n/).join(",")}]`);
  const a3Contexts = parsed.filter((item) => item.scenario === "A3" && item.event === "context_open");
  assert.equal(a3Contexts.length, 1);
  const duplicateHidesMissing = [
    { scenario: "A3", event: "context_open", context_id: "a" },
    { scenario: "A3", event: "context_open", context_id: "b" },
    { scenario: "A3", event: "cleanup_complete", context_id: "a", status: "PASS", inventory_verified: true, connections_closed: true },
    { scenario: "A3", event: "cleanup_complete", context_id: "a", status: "PASS", inventory_verified: true, connections_closed: true },
  ];
  assert.equal(verifyContextCleanupMapping(duplicateHidesMissing, ["A3"]).complete, false);
  assert.equal(verifyContextCleanupMapping([...duplicateHidesMissing, { scenario: "A3", event: "cleanup_complete", context_id: "unexpected", status: "PASS", inventory_verified: true, connections_closed: true }], ["A3"]).complete, false);
  assert.equal(verifyContextCleanupMapping([
    { scenario: "A3", event: "context_open", context_id: "a" },
    { scenario: "A3", event: "cleanup_complete", context_id: "a", status: "PASS", inventory_verified: false, connections_closed: true },
  ], ["A3"]).complete, false);
  assert.equal(scenarioCleanupEvidenceComplete([], "skipped"), true);
});

test("known baseline failures can produce reliable harness PASS while the final database gate remains FAIL", () => {
  const concurrency = completeConcurrencyEvidence({ A1: "FAIL", A2: "FAIL" }, { deadlock: true }).trim().split(/\r?\n/);
  concurrency.push(JSON.stringify({ scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_result", status: "CONFIRMED", deletion: { statement: { attempted: true, ok: false, sqlstate: "23514", command_tag: null }, commit: { attempted: false, ok: false, sqlstate: null, command_tag: null } }, rollback_command_tag: "ROLLBACK", atomicity_verified: true, other_user_unaffected: true }));
  concurrency.push(JSON.stringify({ scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_cleanup", status: "PASS" }));
  const concurrencyEvidence = `${concurrency.join("\n")}\n`;
  const nativePoc = jsonl([
    { poc: "POC-01", event: "baseline_null_matrix_result", coverage_scope: "public.notes", expected_case_count: 18, observed_case_count: 18, accepted_invalid_count: 1, postconditions_verified: true, results: Array.from({ length: 18 }, (_, index) => ({ operation: index < 9 ? "INSERT" : "UPDATE", postcondition: true, linked_entity_id_is_number: false, actual: "rejected" })) },
    { poc: "POC-03", event: "race_result", isolation: "REPEATABLE READ", graph_has_cycle: true, transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "COMMIT", final_typed_graph: [{ id: "a" }, { id: "b" }], graph_oracle: { acyclic: false } },
    { event: "assertion", status: "PASS", label: "prototype contract" },
    { event: "summary", suite: "architecture-poc-native", terminal: true, overall_status: "FAIL", baseline_invariant_status: "FAIL", baseline_findings: [{ id: "DB-01/CF-03", status: "FAIL" }], candidate_prototype_status: "PASS", harness_execution_status: "PASS", scratch_cleanup_status: "PASS", runtime_complete: true },
  ]);
  const report = nativeEvidence({
    commit: "abc",
    runtime: { log: "# fail 3\n", evidence: concurrencyEvidence, pocEvidence: nativePoc, exitCode: 1, remaining: "0" },
    stepOutcome: "failure",
    failureInjection: "success",
    cleanup: "success",
    architecturePocOutcome: "failure",
    architecturePocExitCode: 1,
  });
  assert.match(report, /Harness Execution Status: PASS/);
  assert.match(report, /Database Quality Gate: FAIL/);
  assert.match(report, /Runtime suite exit code\(s\): 1, 1/);
  assert.match(report, /DB-01\/CF-03: FAIL/);
  assert.match(report, /DB-02\/CF-01: FAIL/);
  assert.match(report, /DB-03\/CF-02 A1: FAIL/);
  assert.match(report, /DB-03\/CF-02 A2: FAIL/);
});

test("verified expected baseline exit requires the explicit A1/A2 SQLSTATE evidence", () => {
  const evidence = completeConcurrencyEvidence({ A1: "FAIL", A2: "FAIL" }, { deadlock: true });
  assert.equal(verifiedConcurrencyBaselineExit({ evidence, log: "# fail 3\n", exitCode: 1, runtimeOutcome: "failure" }), true);
  assert.equal(verifiedConcurrencyBaselineExit({ evidence, log: "# fail 3\n", exitCode: 2, runtimeOutcome: "failure" }), false);
  assert.equal(verifiedConcurrencyBaselineExit({ evidence, log: "# fail 4\n", exitCode: 1, runtimeOutcome: "failure" }), false);
  assert.equal(verifiedConcurrencyBaselineExit({ evidence: evidence.slice(0, -2), log: "# fail 3\n", exitCode: 1, runtimeOutcome: "failure" }), false);
});

test("local expected exit requires successful pgTAP/HTTP/Auth and an explicit PostgREST baseline cause", () => {
  const concurrencyEvidence = completeConcurrencyEvidence({ A1: "FAIL", A2: "FAIL" }, { deadlock: true });
  const httpPoc = jsonl([
    { event: "baseline_finding", id: "DB-02/CF-01", status: "FAIL" },
    { event: "assertion", status: "PASS" },
    { event: "summary", suite: "architecture-poc-postgrest", terminal: true, status: "FAIL", baseline_invariant_status: "FAIL", baseline_findings: [{ id: "DB-02/CF-01", status: "FAIL" }], candidate_prototype_status: "PASS", harness_execution_status: "PASS", cleanup_status: "PASS", runtime_complete: true },
  ]);
  const log = "# fail 3\nPOSTGREST POC EXIT CODE: 1\nLOCAL DATABASE SUITE EXIT CODES: {\"pgTap\":0,\"authAndConcurrency\":1,\"postgrestRlsHttp\":0,\"architecturePoc\":1}\n";
  assert.equal(verifiedLocalBaselineExit({ log, concurrencyEvidence, httpPoc, testExitCode: 1, httpPocOutcome: "failure", httpPocExitCode: 1, tests: "failure" }), true);
  assert.equal(verifiedLocalBaselineExit({ log: log.replace("\"postgrestRlsHttp\":0", "\"postgrestRlsHttp\":1"), concurrencyEvidence, httpPoc, testExitCode: 1, httpPocOutcome: "failure", httpPocExitCode: 1, tests: "failure" }), false);
});

test("skipped suites are NOT RUN and native evidence does not claim unobserved assertions", () => {
  const http = parseHttpEvidence("", "skipped");
  assert.equal(http.result, "NOT RUN");
  const report = nativeEvidence({
    commit: "abc", runtime: { log: "", evidence: "" }, stepOutcome: "skipped",
  });
  assert.match(report, /assertions reported by runtime: NOT OBSERVED \(NOT RUN\)/);
  assert.match(report, /A1: NOT RUN/);
  assert.match(report, /A1\/A2 classification: NOT RUN/);
});

test("expanded concurrency evidence preserves subscenario results and observed SQLSTATEs", () => {
  const evidence = [
    JSON.stringify({ scenario: "A4", event: "subscenario_result", subcase: "serializable update tasks", status: "PASS" }),
    JSON.stringify({ scenario: "A4", event: "race_outcomes", subcase: "serializable update tasks", transaction_a_sqlstate: null, transaction_b_sqlstate: "40001" }),
    JSON.stringify({ scenario: "R1", event: "subscenario_result", subcase: "project-finance-insert", status: "PASS" }),
    JSON.stringify({ scenario: "R1", event: "race_outcomes", subcase: "project-finance-insert", transaction_b_sqlstate: "23503" }),
    JSON.stringify({ scenario: "C1", event: "strict_id_identity_result", mismatches: [{ sqlstate: "23503" }] }),
  ].join("\n");
  const parsed = parseConcurrencyDetails(evidence);
  assert.deepEqual(parsed.subscenarios, ["A4 serializable update tasks: PASS", "R1 project-finance-insert: PASS"]);
  assert.ok(parsed.sqlstates.some((line) => line.includes("A4 serializable update tasks transaction_b_sqlstate=40001")));
  assert.ok(parsed.sqlstates.some((line) => line.includes("R1 project-finance-insert transaction_b_sqlstate=23503")));
  assert.ok(parsed.sqlstates.some((line) => line.includes("C1 mismatches.0.sqlstate=23503")));
});
