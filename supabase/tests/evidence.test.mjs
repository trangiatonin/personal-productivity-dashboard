import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyBaselineInvariants,
  classifyDatabaseQualityGate,
  classifyHarnessExecution,
  classifyPrototypeCorrectness,
  classifyResult,
  localEvidence,
  nativeEvidence,
  parseConcurrencyDetails,
  parseHttpEvidence,
  parseJsonlEvidence,
  parsePgTapEvidence,
  parseScenarioEvidence,
  scenarioCleanupEvidenceComplete,
} from "./evidence.mjs";

const scenarioIds = ["A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3", "B4", "C1", "R1"];
const jsonl = (events) => `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;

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

test("baseline FAIL stays separate from a passing candidate prototype", () => {
  const concurrency = jsonl([
    { scenario: "A1", event: "race_outcomes", transaction_a_sqlstate: "40P01", transaction_b_commit_command_tag: "COMMIT", schedule_observation: "blocked", final_state: { dangling_note_count: 0 } },
    { scenario: "A2", event: "race_outcomes", transaction_a_commit_command_tag: "COMMIT", transaction_b_sqlstate: "40P01", schedule_observation: "blocked", final_state: { dangling_note_count: 0 } },
    { scenario: "SUMMARY", event: "scenario_status_summary", scenarios: scenarioIds.map((id) => ({ id, status: ["A1", "A2"].includes(id) ? "FAIL" : "PASS" })) },
    { scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_result", status: "CONFIRMED", deletion: { sqlstate: "23514" }, atomicity_verified: true, other_user_unaffected: true },
  ]);
  const nativePoc = jsonl([
    { poc: "POC-03", event: "race_result", isolation: "REPEATABLE READ", graph_has_cycle: true, transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "COMMIT", final_typed_graph: [{ id: "a", parent_task_id: "b" }, { id: "b", parent_task_id: "a" }], graph_oracle: { acyclic: false, cycles: [["a", "b"]] } },
    { event: "assertion", status: "PASS", description: "prototype candidate contract" },
    { event: "summary", status: "PASS", candidate_prototype_status: "PASS" },
  ]);
  const httpPoc = jsonl([{ event: "baseline_null_matrix_result", accepted_invalid_count: 1 }]);
  const baseline = classifyBaselineInvariants({ concurrency, nativePoc, httpPoc, stepOutcome: "failure" });
  const prototype = classifyPrototypeCorrectness(nativePoc, "success");
  assert.equal(baseline.status, "FAIL");
  assert.equal(baseline.findings.find((item) => item.id === "DB-02/CF-01").status, "FAIL");
  assert.equal(baseline.findings.find((item) => item.id === "DB-01/CF-03").status, "FAIL");
  assert.equal(baseline.findings.find((item) => item.id.includes("CF-04")).status, "FAIL");
  assert.equal(prototype.status, "PASS");
  assert.equal(classifyDatabaseQualityGate({ baseline: baseline.status, prototype: prototype.status, harness: "PASS" }), "FAIL");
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

  const malformedScenario = parseScenarioEvidence('{"scenario":"SUMMARY","event":"scenario_status_summary","scenarios":[]}', "success");
  assert.equal(malformedScenario.summaryComplete, false);
  assert.equal(malformedScenario.classification, "INCONCLUSIVE");
});

test("scenario cleanup evidence accounts for every opened subscenario connection", () => {
  const events = scenarioIds.flatMap((scenario) => [
    { scenario, event: "connection_identity" },
    { scenario, event: "cleanup_complete", status: "PASS" },
  ]);
  events.push(
    { scenario: "A3", event: "connection_identity" },
    { scenario: "A3", event: "cleanup_complete", status: "PASS" },
    { scenario: "A3", event: "connection_identity" },
    { scenario: "A3", event: "cleanup_complete", status: "PASS" },
  );
  assert.equal(scenarioCleanupEvidenceComplete(events, "failure"), true);
  assert.equal(scenarioCleanupEvidenceComplete(events.slice(0, -1), "failure"), false);
  assert.equal(scenarioCleanupEvidenceComplete(events.map((item, index) => index === 3 ? { ...item, status: "FAIL" } : item), "failure"), false);
  assert.equal(scenarioCleanupEvidenceComplete([], "skipped"), true);
});

test("known baseline failures can produce reliable harness PASS while the final database gate remains FAIL", () => {
  const concurrency = jsonl([
    { scenario: "A1", event: "race_outcomes", transaction_a_sqlstate: "40P01", transaction_b_commit_command_tag: "COMMIT", schedule_observation: "blocked", final_state: { dangling_note_count: 0 } },
    { scenario: "A2", event: "race_outcomes", transaction_a_commit_command_tag: "COMMIT", transaction_b_sqlstate: "40P01", schedule_observation: "blocked", final_state: { dangling_note_count: 0 } },
    ...scenarioIds.map((scenario) => ({ scenario, event: "cleanup_complete", status: "PASS" })),
    { scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_result", status: "CONFIRMED", deletion: { sqlstate: "23514" }, atomicity_verified: true, other_user_unaffected: true },
    { scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_cleanup", status: "PASS" },
    { scenario: "SUMMARY", event: "scenario_status_summary", scenarios: scenarioIds.map((id) => ({ id, status: ["A1", "A2"].includes(id) ? "FAIL" : "PASS" })) },
  ]);
  const nativePoc = jsonl([
    { poc: "POC-01", event: "baseline_null_matrix_result", expected_case_count: 16, observed_case_count: 16, accepted_invalid_count: 1, postconditions_verified: true },
    { poc: "POC-03", event: "race_result", isolation: "REPEATABLE READ", graph_has_cycle: true, transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "COMMIT", final_typed_graph: [{ id: "a" }, { id: "b" }], graph_oracle: { acyclic: false } },
    { event: "assertion", status: "PASS", label: "prototype contract" },
    { event: "summary", candidate_prototype_status: "PASS", harness_execution_status: "PASS", scratch_cleanup_status: "PASS" },
  ]);
  const report = nativeEvidence({
    commit: "abc",
    runtime: { log: "", evidence: concurrency, pocEvidence: nativePoc, exitCode: 1, remaining: "0" },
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
