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
  parseNodeTestReporterSummary,
  parsePgTapEvidence,
  parseScenarioEvidence,
  scenarioCleanupEvidenceComplete,
  evaluateRequiredEvidenceManifest,
  verifyContextCleanupMapping,
  verifiedConcurrencyBaselineExit,
  verifiedLocalBaselineExit,
  verifyScenarioReporterAgreement,
} from "./evidence.mjs";
import { NOTE_LINK_CASES } from "./note-link-contracts.mjs";

const scenarioIds = ["A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3", "B4", "C1", "R1"];
const jsonl = (events) => `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
const reporterSummary = ({ tests, pass, fail, format = "node" }) => {
  const prefix = format === "tap" ? "# " : "ℹ ";
  return `${prefix}tests ${tests}\n${prefix}pass ${pass}\n${prefix}fail ${fail}\n${prefix}cancelled 0\n${prefix}skipped 0\n${prefix}todo 0\n`;
};

function completeConcurrencyEvidence(statuses = {}, { deadlock = false } = {}) {
  const events = [];
  for (const scenario of scenarioIds) {
    const contextId = `ctx-${scenario}`;
    const expectedConnections = [`${scenario}-observer`, `${scenario}-a`, `${scenario}-b`];
    events.push({ scenario, event: "context_open", context_id: contextId, expected_connections: expectedConnections });
    events.push({ scenario, event: "connection_identity", context_id: contextId });
    events.push({ scenario, event: "cleanup_complete", context_id: contextId, status: "PASS", inventory_verified: true, inventory_clear: true,
      remaining_fixture_rows: { auth_users: 0, tasks: 0, habits: 0, goals: 0, notes: 0, finance: 0, projects: 0 },
      expected_connections: expectedConnections, closed_connections: [...expectedConnections], connections_closed: true, failures: [] });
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
  const winnerEvents = ["A1", "A2"].map((scenario) => {
    const hasDeadlock = deadlock && statuses[scenario] === "FAIL";
    const target = { linked_entity_type: "tasks", id: "delete-target", id_is_number: false };
    const original = { linked_entity_type: "tasks", linked_entity_id: "old-target", linked_entity_id_is_number: false };
    const code = hasDeadlock ? "40P01" : "23503";
    return {
      scenario, event: "race_outcomes", target_identity: target,
      transaction_a_sqlstate: null, transaction_b_sqlstate: code,
      transaction_a_statement: { ok: true, sqlstate: null, command_tag: "DELETE", row_count: 1 },
      transaction_b_statement: { ok: false, sqlstate: code, command_tag: null, row_count: null },
      transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "ROLLBACK",
      transaction_a_committed: true, transaction_b_committed: false,
      transaction_a_end_sqlstate: null, transaction_b_end_sqlstate: null,
      schedule_observation: "blocked", schedule_classification: "observed_blocking", blocked_lock_state_observed: true,
      ...(scenario === "A2" ? { original_link: original, original_link_preserved: true } : {}),
      final_state: scenario === "A2"
        ? { dangling_note_count: 0, target_count: 0, note_count: 1, note_state: original }
        : { dangling_note_count: 0, target_count: 0, note_count: 0, note_state: null },
    };
  });
  events.push(...winnerEvents);
  events.push({ scenario: "SUMMARY", event: "scenario_status_summary", suite: "concurrency", terminal: true, scenarios: scenarioIds.map((id) => ({ id, status: statuses[id] ?? "PASS" })) });
  return jsonl(events);
}

function nullMatrixEvent({ acceptedInvalidCount = 0, scope = "public.notes" } = {}) {
  let remainingAcceptedInvalid = acceptedInvalidCount;
  const results = ["INSERT", "UPDATE"].flatMap((operation) => NOTE_LINK_CASES.map((noteCase) => {
    const acceptedInvalid = !noteCase.valid && remainingAcceptedInvalid > 0;
    if (acceptedInvalid) remainingAcceptedInvalid -= 1;
    return {
      operation,
      case: noteCase.name,
      expected: noteCase.valid ? "accepted" : "rejected",
      actual: noteCase.valid || acceptedInvalid ? "accepted" : "rejected",
      linked_entity_type: noteCase.type,
      linked_entity_id: noteCase.id,
      linked_entity_id_is_number: noteCase.flag,
      postcondition: true,
    };
  }));
  const invalidCases = results.filter((item) => item.expected === "rejected" && item.actual === "accepted");
  return { event: "baseline_null_matrix_result", coverage_scope: scope, expected_case_count: 18, observed_case_count: 18,
    accepted_invalid_count: invalidCases.length,
    invalid_cases_accepted: invalidCases.map((item) => `${item.operation}: ${item.case}`),
    postconditions_verified: true, results };
}

function addContextCleanupRecords(evidence, total) {
  const events = evidence.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  for (let index = events.filter((item) => item.event === "context_open").length; index < total; index += 1) {
    const contextId = `extra-context-${index}`;
    const connections = [`extra-${index}-observer`, `extra-${index}-a`, `extra-${index}-b`];
    events.push({ scenario: "A3", event: "context_open", context_id: contextId, expected_connections: connections });
    events.push({ scenario: "A3", event: "cleanup_complete", context_id: contextId, status: "PASS", inventory_verified: true, inventory_clear: true,
      remaining_fixture_rows: { auth_users: 0, tasks: 0, habits: 0, goals: 0, notes: 0, finance: 0, projects: 0 },
      expected_connections: connections, closed_connections: [...connections], connections_closed: true, failures: [] });
  }
  return jsonl(events);
}

function prototypeAssertions(count, suite = "architecture-poc-postgrest") {
  const events = Array.from({ length: count }, (_, index) => ({ event: "assertion", suite, assertion_id: `assertion-${index + 1}`,
    label: `assertion ${index + 1}`, status: "PASS", assertion_status: "PASS" }));
  return events;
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
  const collections = { tasks: 0, habits: 0, goals: 0, notes: 0, finance: 0, projects: 0 };
  const inventory = `HTTP FIXTURE INVENTORY AFTER: ${JSON.stringify({ suite: "postgrest-rls-http", marker: "http-tests", marker_users: 0, rows: { userA: collections, userB: collections } })}`;
  const goodHttp = `HTTP ASSERTIONS: 5\nHTTP STATUS CODES: 200=1 409=1\n${coverage}\n${inventory}\nCLEANUP: created_auth_users=2 deleted_auth_users=2 remaining_auth_users=0 failed_auth_user_deletions=0 fixture_table=dropped\nHTTP INTEGRATION RESULT: PASS\n`;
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
  const collections = { tasks: 0, habits: 0, goals: 0, notes: 0, finance: 0, projects: 0 };
  const good = `AUTH DELETION FIXTURE INVENTORY AFTER: ${JSON.stringify({ suite: "auth-deletion", deleted_ids: ["a"], remaining_ids: [], cleanup_failures: [], auth_marker_count: 0, inventory: { auth_users: 0, collections } })}\n`;
  assert.equal(parseAuthFixtureEvidence(good, "success").status, "PASS");
  assert.equal(parseAuthFixtureEvidence("AUTH DELETION FIXTURE INVENTORY AFTER: verification failed\n", "failure").complete, false);
  assert.equal(parseAuthFixtureEvidence(good.replace("\"remaining_ids\":[]", "\"remaining_ids\":[\"a\"]"), "success").status, "FAIL");
});

test("Node.js spec and TAP reporter summaries agree with structured runtime outcomes", () => {
  const node = reporterSummary({ tests: 12, pass: 9, fail: 3 });
  const tap = reporterSummary({ tests: 12, pass: 9, fail: 3, format: "tap" });
  assert.equal(parseNodeTestReporterSummary(node).format, "node-spec");
  assert.equal(parseNodeTestReporterSummary(tap).format, "tap");
  const baseline = parseScenarioEvidence(completeConcurrencyEvidence({ A1: "FAIL", A2: "FAIL" }, { deadlock: true }), "failure");
  assert.equal(verifyScenarioReporterAgreement(node, baseline).complete, true);
  assert.equal(verifyScenarioReporterAgreement(tap, baseline).complete, true);
  assert.equal(verifyScenarioReporterAgreement(reporterSummary({ tests: 12, pass: 8, fail: 4 }), baseline).complete, false);
  assert.equal(parseNodeTestReporterSummary("ℹ tests 12\nℹ pass 9\nℹ fail 3\nℹ fail 3\n").complete, false);
});

test("pg_prove summary can certify the suite without invented per-assertion lines", () => {
  const summaryOnly = "Files=1, Tests=101, 0 wallclock secs\nResult: PASS\n";
  const parsed = parsePgTapEvidence(summaryOnly, "failure", 0);
  assert.equal(parsed.result, "PASS");
  assert.equal(parsed.assertions, "101");
  assert.equal(parsed.passed, 101);
  assert.equal(parsed.evidenceLevel, "pg_prove_suite_summary_only");
  assert.equal(parsePgTapEvidence(summaryOnly, "failure", 1).result, "FAIL");
  assert.equal(parsePgTapEvidence(`${summaryOnly}Result: FAIL\n`, "success", 0).result, "FAIL");
});

test("runtime baseline scope marks native-only findings NOT APPLICABLE in Supabase", () => {
  const concurrency = completeConcurrencyEvidence();
  const matrix = jsonl([nullMatrixEvent()]);
  const supabase = classifyBaselineInvariants({ runtime: "supabase", concurrency, httpPoc: matrix, stepOutcome: "success" });
  assert.equal(supabase.status, "PASS");
  assert.equal(supabase.findings.find((item) => item.id === "DB-01/CF-03").status, "NOT APPLICABLE");
  assert.equal(supabase.findings.find((item) => item.id === "CF-04").status, "NOT APPLICABLE");
  const nativeMissing = classifyBaselineInvariants({ runtime: "native", concurrency, httpPoc: matrix, stepOutcome: "success" });
  assert.equal(nativeMissing.findings.find((item) => item.id === "DB-01/CF-03").status, "INCONCLUSIVE");
  assert.equal(nativeMissing.findings.find((item) => item.id === "CF-04").status, "INCONCLUSIVE");
});

test("prototype assertion verdict is separate from HTTP status and summary inventory", () => {
  const good = jsonl([
    { event: "assertion", assertion_id: "request", assertion_status: "PASS", status: 201, response_status: 201, label: "request" },
    { event: "summary", suite: "architecture-poc-postgrest", terminal: true, status: "PASS", candidate_prototype_status: "PASS", assertions: 1, fail_count: 0 },
  ]);
  assert.equal(classifyPrototypeCorrectness(good, "success", "architecture-poc-postgrest").status, "PASS");
  const failed = jsonl([
    { event: "assertion", assertion_id: "request", assertion_status: "FAIL", status: 200, response_status: 200, label: "request" },
    { event: "summary", suite: "architecture-poc-postgrest", terminal: true, status: "FAIL", candidate_prototype_status: "FAIL", assertions: 1, fail_count: 1 },
  ]);
  assert.equal(classifyPrototypeCorrectness(failed, "failure", "architecture-poc-postgrest").status, "FAIL");
  const wrongCount = good.replace("\"assertions\":1", "\"assertions\":2");
  assert.equal(classifyPrototypeCorrectness(wrongCount, "success", "architecture-poc-postgrest").status, "INCONCLUSIVE");
  const duplicateIdentity = jsonl([
    { event: "assertion", assertion_id: "same", assertion_status: "PASS", label: "first" },
    { event: "assertion", assertion_id: "same", assertion_status: "PASS", label: "second" },
    { event: "summary", suite: "architecture-poc-postgrest", terminal: true, status: "PASS", candidate_prototype_status: "PASS", assertions: 2, fail_count: 0 },
  ]);
  assert.equal(classifyPrototypeCorrectness(duplicateIdentity, "success", "architecture-poc-postgrest").status, "INCONCLUSIVE");
  const missingVerdict = jsonl([
    { event: "assertion", assertion_id: "missing", status: 200 },
    { event: "summary", suite: "architecture-poc-postgrest", terminal: true, status: "PASS", candidate_prototype_status: "PASS", assertions: 1, fail_count: 0 },
  ]);
  assert.equal(classifyPrototypeCorrectness(missingVerdict, "success", "architecture-poc-postgrest").status, "INCONCLUSIVE");
});

test("baseline FAIL stays separate from a passing candidate prototype", () => {
  const concurrency = jsonl([
    { scenario: "A1", event: "race_outcomes", transaction_a_sqlstate: "40P01", transaction_b_commit_command_tag: "COMMIT", schedule_observation: "blocked", final_state: { dangling_note_count: 0 } },
    { scenario: "A2", event: "race_outcomes", transaction_a_commit_command_tag: "COMMIT", transaction_b_sqlstate: "40P01", schedule_observation: "blocked", final_state: { dangling_note_count: 0 } },
    { scenario: "SUMMARY", event: "scenario_status_summary", scenarios: scenarioIds.map((id) => ({ id, status: ["A1", "A2"].includes(id) ? "FAIL" : "PASS" })) },
    { scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_result", status: "CONFIRMED", deletion: { statement: { attempted: true, ok: false, sqlstate: "23514", command_tag: null }, commit: { attempted: false, ok: false, sqlstate: null, command_tag: null } }, rollback_command_tag: "ROLLBACK", atomicity_verified: true, other_user_unaffected: true },
    { scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_cleanup", status: "PASS", control_user_inventory_after: { "auth.users": 0, "public.tasks": 0, "public.habits": 0, "public.goals": 0, "public.notes": 0, "public.finance": 0, "public.projects": 0 } },
  ]);
  const nativePoc = jsonl([
    { poc: "POC-03", event: "race_result", isolation: "REPEATABLE READ", graph_has_cycle: true, transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "COMMIT", final_typed_graph: [{ id: "a", parent_task_id: "b" }, { id: "b", parent_task_id: "a" }], graph_oracle: { acyclic: false, cycles: [["a", "b"]] } },
    { event: "assertion", assertion_id: "prototype candidate contract", assertion_status: "PASS", status: "PASS", description: "prototype candidate contract" },
    { event: "summary", suite: "architecture-poc-native", terminal: true, status: "PASS", candidate_prototype_status: "PASS", assertions: 1, assertion_fail_count: 0 },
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
  const successfulJobs = { native: "success", supabase: "success" };
  assert.equal(classifyGlobalDatabaseQualityGate({ manifests: { native, supabase }, runtimeGates: { native: "PASS", supabase: "PASS" }, jobConclusions: successfulJobs }), "PASS");

  const missingNative = evaluateRequiredEvidenceManifest("native", { native_invariants: "PASS" });
  assert.deepEqual(missingNative.missing, ["rr_cycle", "legacy_auth_deletion"]);
  assert.equal(classifyGlobalDatabaseQualityGate({ manifests: { native: missingNative, supabase }, runtimeGates: { native: "PASS", supabase: "PASS" }, jobConclusions: successfulJobs }), "FAIL");

  const missingHttp = evaluateRequiredEvidenceManifest("supabase", { auth: "PASS", local_invariants: "PASS" });
  assert.deepEqual(missingHttp.missing, ["http_rls"]);
  assert.equal(classifyGlobalDatabaseQualityGate({ manifests: { native, supabase: missingHttp }, runtimeGates: { native: "PASS", supabase: "PASS" }, jobConclusions: successfulJobs }), "FAIL");
  assert.equal(classifyGlobalDatabaseQualityGate({ manifests: { native, supabase }, runtimeGates: { native: "PASS", supabase: "PASS" }, jobConclusions: { native: "failure", supabase: "success" } }), "FAIL");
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

test("cleanup rejects incoherent inventory, duplicate identities, missing contexts, and inconsistent connections", () => {
  const base = JSON.parse(`[${completeConcurrencyEvidence().trim().split(/\r?\n/).join(",")}]`);
  const corruptions = [
    (events) => { events.find((item) => item.event === "cleanup_complete").inventory_clear = false; },
    (events) => { events.find((item) => item.event === "cleanup_complete").remaining_fixture_rows.tasks = 1; },
    (events) => { events.find((item) => item.event === "cleanup_complete").remaining_fixture_rows.projects = undefined; },
    (events) => { events.find((item) => item.event === "cleanup_complete").closed_connections = []; },
    (events) => { events.find((item) => item.event === "cleanup_complete").closed_connections[0] = "other-connection"; },
    (events) => { events.find((item) => item.event === "cleanup_complete").closed_connections.push("A1-observer"); },
    (events) => { events.find((item) => item.event === "cleanup_complete").connections_closed = false; },
    (events) => { events.find((item) => item.event === "cleanup_complete").failures = ["fixture delete failed"]; },
    (events) => { events.find((item) => item.event === "cleanup_complete").scenario = "A2"; },
    (events) => { events.find((item) => item.event === "context_open").expected_connections.push("A1-a"); },
  ];
  for (const corrupt of corruptions) {
    const events = structuredClone(base);
    corrupt(events);
    assert.equal(verifyContextCleanupMapping(events).complete, false);
  }
  const duplicateMasksMissing = structuredClone(base);
  const missingId = duplicateMasksMissing.find((item) => item.event === "context_open" && item.scenario === "A2").context_id;
  duplicateMasksMissing.splice(duplicateMasksMissing.findIndex((item) => item.event === "cleanup_complete" && item.context_id === missingId), 1);
  duplicateMasksMissing.push(structuredClone(base.find((item) => item.event === "cleanup_complete" && item.scenario === "A1")));
  assert.equal(verifyContextCleanupMapping(duplicateMasksMissing).complete, false);
});

test("A2 accepts either verified transaction winner and rejects wrong or incomplete persisted state", () => {
  const events = JSON.parse(`[${completeConcurrencyEvidence().trim().split(/\r?\n/).join(",")}]`);
  const a2 = events.find((item) => item.scenario === "A2" && item.event === "race_outcomes");
  a2.transaction_a_sqlstate = "23503";
  a2.transaction_a_statement = { ok: false, sqlstate: "23503", command_tag: null, row_count: null };
  a2.transaction_a_commit_command_tag = "ROLLBACK";
  a2.transaction_a_committed = false;
  a2.transaction_a_end_sqlstate = "23503";
  a2.transaction_b_sqlstate = null;
  a2.transaction_b_statement = { ok: true, sqlstate: null, command_tag: "UPDATE", row_count: 1 };
  a2.transaction_b_commit_command_tag = "COMMIT";
  a2.transaction_b_committed = true;
  a2.transaction_b_end_sqlstate = null;
  a2.original_link_preserved = false;
  a2.final_state = { target_count: 1, note_count: 1, dangling_note_count: 0,
    note_state: { linked_entity_type: "tasks", linked_entity_id: "delete-target", linked_entity_id_is_number: false } };
  const noteWins = classifyBaselineInvariants({ runtime: "supabase", concurrency: jsonl(events), stepOutcome: "success" });
  assert.equal(noteWins.findings.find((item) => item.id === "DB-03/CF-02 A2").status, "PASS");

  a2.final_state.note_state.linked_entity_id = "wrong-target";
  const badState = classifyBaselineInvariants({ runtime: "supabase", concurrency: jsonl(events), stepOutcome: "success" });
  assert.equal(badState.findings.find((item) => item.id === "DB-03/CF-02 A2").status, "INCONCLUSIVE");

  a2.final_state.note_state.linked_entity_id = "delete-target";
  a2.transaction_b_commit_command_tag = "ROLLBACK";
  a2.transaction_b_committed = false;
  const statementOnly = classifyBaselineInvariants({ runtime: "supabase", concurrency: jsonl(events), stepOutcome: "success" });
  assert.equal(statementOnly.findings.find((item) => item.id === "DB-03/CF-02 A2").status, "INCONCLUSIVE");
});

test("known baseline failures can produce reliable harness PASS while the final database gate remains FAIL", () => {
  const concurrency = completeConcurrencyEvidence({ A1: "FAIL", A2: "FAIL" }, { deadlock: true }).trim().split(/\r?\n/);
  concurrency.push(JSON.stringify({ scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_result", status: "CONFIRMED", deletion: { statement: { attempted: true, ok: false, sqlstate: "23514", command_tag: null }, commit: { attempted: false, ok: false, sqlstate: null, command_tag: null } }, rollback_command_tag: "ROLLBACK", atomicity_verified: true, other_user_unaffected: true }));
  concurrency.push(JSON.stringify({ scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_cleanup", status: "PASS", control_user_inventory_after: { "auth.users": 0, "public.tasks": 0, "public.habits": 0, "public.goals": 0, "public.notes": 0, "public.finance": 0, "public.projects": 0 } }));
  const concurrencyEvidence = `${concurrency.join("\n")}\n`;
  const nativePoc = jsonl([
    { poc: "POC-01", event: "baseline_null_matrix_result", coverage_scope: "public.notes", expected_case_count: 18, observed_case_count: 18, accepted_invalid_count: 1, postconditions_verified: true, results: Array.from({ length: 18 }, (_, index) => ({ operation: index < 9 ? "INSERT" : "UPDATE", postcondition: true, linked_entity_id_is_number: false, actual: "rejected" })) },
    { poc: "POC-03", event: "race_result", isolation: "REPEATABLE READ", graph_has_cycle: true, transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "COMMIT", final_typed_graph: [{ id: "a" }, { id: "b" }], graph_oracle: { acyclic: false } },
    { event: "assertion", assertion_id: "prototype contract", assertion_status: "PASS", status: "PASS", label: "prototype contract" },
    { event: "summary", suite: "architecture-poc-native", terminal: true, overall_status: "FAIL", baseline_invariant_status: "FAIL", baseline_findings: [{ id: "DB-01/CF-03", status: "FAIL", actual: "Committed cycle." }, { id: "DB-02/CF-01", status: "FAIL", actual: "Malformed links were accepted." }], candidate_prototype_status: "PASS", harness_execution_status: "PASS", scratch_cleanup_status: "PASS", runtime_complete: true, assertion_count: 1, assertion_pass_count: 1, assertion_fail_count: 0 },
  ]);
  const report = nativeEvidence({
    commit: "abc",
    runtime: { log: `PASS: 101 native PostgreSQL assertions\n${reporterSummary({ tests: 12, pass: 9, fail: 3 })}`, evidence: concurrencyEvidence, pocEvidence: nativePoc, exitCode: 1, remaining: "0" },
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
  const current = reporterSummary({ tests: 12, pass: 9, fail: 3 });
  assert.equal(verifiedConcurrencyBaselineExit({ evidence, log: current, exitCode: 1, runtimeOutcome: "failure" }), true);
  assert.equal(verifiedConcurrencyBaselineExit({ evidence, log: current, exitCode: 2, runtimeOutcome: "failure" }), false);
  assert.equal(verifiedConcurrencyBaselineExit({ evidence, log: reporterSummary({ tests: 12, pass: 8, fail: 4 }), exitCode: 1, runtimeOutcome: "failure" }), false);
  assert.equal(verifiedConcurrencyBaselineExit({ evidence: evidence.slice(0, -2), log: current, exitCode: 1, runtimeOutcome: "failure" }), false);
  const oneBaselineResolved = completeConcurrencyEvidence({ A1: "PASS", A2: "FAIL" }, { deadlock: true });
  assert.equal(verifiedConcurrencyBaselineExit({ evidence: oneBaselineResolved, log: reporterSummary({ tests: 12, pass: 10, fail: 2, format: "tap" }), exitCode: 1, runtimeOutcome: "failure" }), true);
});

test("local expected exit requires successful pgTAP/HTTP/Auth and an explicit PostgREST baseline cause", () => {
  const concurrencyEvidence = completeConcurrencyEvidence({ A1: "FAIL", A2: "FAIL" }, { deadlock: true });
  const httpPoc = jsonl([
    { event: "baseline_finding", id: "DB-02/CF-01", status: "FAIL", actual: "Malformed Note links were accepted." },
    { event: "assertion", assertion_id: "prototype contract", assertion_status: "PASS", status: "PASS" },
    { event: "summary", suite: "architecture-poc-postgrest", terminal: true, status: "FAIL", baseline_invariant_status: "FAIL", baseline_findings: [{ id: "DB-02/CF-01", status: "FAIL", actual: "Malformed Note links were accepted." }], candidate_prototype_status: "PASS", harness_execution_status: "PASS", cleanup_status: "PASS", runtime_complete: true, assertions: 1, fail_count: 0 },
  ]);
  const coverage = ["RLS ISOLATION MATRIX: verified", "ROLE BOUNDARIES: verified", "NEW TABLE POLICY: verified", "REFERENTIAL INTEGRITY: verified", "PRIVATE FUNCTIONS: verified"].join("\n");
  const collections = { tasks: 0, habits: 0, goals: 0, notes: 0, finance: 0, projects: 0 };
  const log = `${reporterSummary({ tests: 13, pass: 10, fail: 3 })}Files=1, Tests=101\nResult: PASS\nHTTP ASSERTIONS: 489\nHTTP STATUS CODES: 200=155 201=14 400=12 401=25 403=13 404=6 406=2 409=4\n${coverage}\nHTTP FIXTURE INVENTORY AFTER: ${JSON.stringify({ suite: "postgrest-rls-http", marker: "http-tests", marker_users: 0, rows: { a: collections, b: collections } })}\nCLEANUP: created_auth_users=2 deleted_auth_users=2 remaining_auth_users=0 failed_auth_user_deletions=0 fixture_table=dropped\nHTTP INTEGRATION RESULT: PASS\nAUTH DELETION FIXTURE INVENTORY AFTER: ${JSON.stringify({ suite: "auth-deletion", deleted_ids: ["auth-user"], remaining_ids: [], cleanup_failures: [], auth_marker_count: 0, inventory: { auth_users: 0, collections } })}\nPOSTGREST POC EXIT CODE: 1\nLOCAL DATABASE SUITE EXIT CODES: {\"pgTap\":0,\"authAndConcurrency\":1,\"postgrestRlsHttp\":0,\"architecturePoc\":1}\n`;
  assert.equal(verifiedLocalBaselineExit({ log, concurrencyEvidence, httpPoc, testExitCode: 1, httpPocOutcome: "failure", httpPocExitCode: 1, tests: "failure" }), true);
  assert.equal(verifiedLocalBaselineExit({ log: log.replace("\"postgrestRlsHttp\":0", "\"postgrestRlsHttp\":1"), concurrencyEvidence, httpPoc, testExitCode: 1, httpPocOutcome: "failure", httpPocExitCode: 1, tests: "failure" }), false);
});

function syntheticGlobalGate(options = {}) {
  const nativeConcurrency = addContextCleanupRecords(completeConcurrencyEvidence(), 42);
  const nativeRuntimeEvents = JSON.parse(`[${nativeConcurrency.trim().split(/\r?\n/).join(",")}]`);
  options.mutateNativeConcurrency?.(nativeRuntimeEvents);
  nativeRuntimeEvents.push({ scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_result", status: "NOT_REPRODUCED",
    deletion: { statement: { attempted: true, ok: true, command_tag: "DELETE" }, commit: { attempted: true, ok: true, command_tag: "COMMIT" } }, other_user_unaffected: true });
  nativeRuntimeEvents.push({ scenario: "LEGACY_AUTH_DELETE", event: "legacy_auth_delete_cleanup", status: "PASS",
    control_user_inventory_after: { "auth.users": 0, "public.tasks": 0, "public.habits": 0, "public.goals": 0, "public.notes": 0, "public.finance": 0, "public.projects": 0 },
    expected_connections: ["legacy-observer", "legacy-deleter"], closed_connections: ["legacy-observer", "legacy-deleter"], connections_closed: true, failures: [] });
  const nativePocEvents = [
    { poc: "POC-01", ...nullMatrixEvent() },
    { poc: "POC-03", event: "race_result", isolation: "REPEATABLE READ", graph_has_cycle: false,
      transaction_a_commit_command_tag: "COMMIT", transaction_b_commit_command_tag: "ROLLBACK",
      final_typed_graph: [{ user_id: "synthetic-user", id: "a", id_is_number: false, parent_task_id: null, parent_task_id_is_number: null }],
      graph_oracle: { acyclic: true, cycles: [], invalidRows: [], danglingParents: [], typedGraphValid: true, typedNodeCount: 1 } },
    ...prototypeAssertions(80, "architecture-poc-native"),
    { event: "summary", suite: "architecture-poc-native", terminal: true, overall_status: "PASS", baseline_invariant_status: "PASS",
      candidate_prototype_status: "PASS", harness_execution_status: "PASS", database_quality_gate: "PASS", baseline_findings: [],
      assertion_count: 80, assertion_pass_count: 80, assertion_fail_count: 0, pass_count: 80, fail_count: 0,
      scratch_cleanup_status: "PASS", runtime_complete: true },
  ];
  options.mutateNativePoc?.(nativePocEvents);
  const nativeRemaining = options.omitNativeRemaining ? {} : { remaining: options.nativeRemaining ?? "0" };
  const nativeReport = nativeEvidence({
    commit: "synthetic-all-pass", runtime: { log: `PASS: 101 native PostgreSQL assertions\n${reporterSummary({ tests: 12, pass: 12, fail: 0 })}`,
      evidence: jsonl(nativeRuntimeEvents), pocEvidence: jsonl(nativePocEvents), exitCode: 0, ...nativeRemaining },
    stepOutcome: "success", failureInjection: "success", cleanup: "success", architecturePocOutcome: "success", architecturePocExitCode: 0,
  });

  const localConcurrency = addContextCleanupRecords(completeConcurrencyEvidence(), 42);
  const zeroCollectionsA = { tasks: 0, habits: 0, goals: 0, notes: 0, finance: 0, projects: 0 };
  const zeroCollectionsB = { ...zeroCollectionsA };
  const httpLog = [
    "Files=1, Tests=101, 0 wallclock secs",
    "Result: PASS",
    "HTTP ASSERTIONS: 489",
    "HTTP STATUS CODES: 200=155 201=14 400=12 401=25 403=13 404=6 406=2 409=4",
    "RLS ISOLATION MATRIX: verified all six collections",
    "ROLE BOUNDARIES: verified",
    "NEW TABLE POLICY: verified",
    "REFERENTIAL INTEGRITY: verified",
    "PRIVATE FUNCTIONS: verified",
    `HTTP FIXTURE INVENTORY AFTER: ${JSON.stringify({ suite: "postgrest-rls-http", marker: "synthetic-http", marker_users: 0, rows: { userA: zeroCollectionsA, userB: zeroCollectionsB } })}`,
    "CLEANUP: created_auth_users=2 deleted_auth_users=2 remaining_auth_users=0 failed_auth_user_deletions=0 fixture_table=dropped",
    "HTTP INTEGRATION RESULT: PASS",
    `AUTH DELETION FIXTURE INVENTORY AFTER: ${JSON.stringify({ suite: "auth-deletion", deleted_ids: ["synthetic-auth"], remaining_ids: [],
      cleanup_failures: [], auth_marker_count: 0, inventory: { auth_users: 0, collections: { ...zeroCollectionsA } } })}`,
    "LOCAL DATABASE SUITE EXIT CODES: {\"pgTap\":0,\"authAndConcurrency\":0,\"postgrestRlsHttp\":0,\"architecturePoc\":0}",
  ].join("\n") + `\n${reporterSummary({ tests: 13, pass: 13, fail: 0 })}`;
  const httpPocEvents = [
    { poc: "POC-05", ...nullMatrixEvent() },
    ...prototypeAssertions(31),
    { event: "summary", suite: "architecture-poc-postgrest", terminal: true, status: "PASS", baseline_invariant_status: "PASS",
      candidate_prototype_status: "PASS", harness_execution_status: "PASS", database_quality_gate: "PASS", baseline_findings: [],
      assertions: 31, assertion_count: 31, assertion_pass_count: 31, assertion_fail_count: 0, fail_count: 0,
      cleanup_status: "PASS", runtime_complete: true },
  ];
  const localReport = localEvidence({
    commit: "synthetic-all-pass", runtime: { log: httpLog, evidence: localConcurrency },
    config: "success", start: "success", migrations: "success", tests: "success", stop: "success", testExitCode: 0,
    httpPoc: jsonl(httpPocEvents), httpPocOutcome: "success", httpPocExitCode: 0,
  });

  const requiredStatus = (report, expression) => report.match(expression)?.[1] ?? "NOT OBSERVED";
  const nativeManifest = { status: requiredStatus(nativeReport, /^- Native runtime required-evidence manifest: (PASS|FAIL)/m) };
  const supabaseManifest = { status: requiredStatus(localReport, /^- Supabase runtime required-evidence manifest: (PASS|FAIL)/m) };
  const nativeGate = requiredStatus(nativeReport, /^- Database Quality Gate: (PASS|FAIL|NOT RUN)/m);
  const supabaseGate = requiredStatus(localReport, /^- Database Quality Gate: (PASS|FAIL|NOT RUN)/m);
  const gate = classifyGlobalDatabaseQualityGate({ manifests: { native: nativeManifest, supabase: supabaseManifest },
    runtimeGates: { native: nativeGate, supabase: supabaseGate }, jobConclusions: { native: "success", supabase: "success" } });
  return { nativeReport, localReport, gate };
}

test("synthetic raw evidence passes native, Supabase, manifests, runtime gates, and the production global gate", () => {
  const { nativeReport, localReport, gate } = syntheticGlobalGate();
  assert.match(nativeReport, /Baseline Invariant Status: PASS/);
  assert.match(nativeReport, /Candidate\/Prototype Correctness Status: PASS/);
  assert.match(nativeReport, /Harness Execution Status: PASS/);
  assert.match(nativeReport, /Native runtime required-evidence manifest: PASS/);
  assert.match(nativeReport, /Database Quality Gate: PASS/);
  assert.match(localReport, /Baseline Invariant Status: PASS/);
  assert.match(localReport, /Candidate\/Prototype Correctness Status: PASS/);
  assert.match(localReport, /Harness Execution Status: PASS/);
  assert.match(localReport, /Supabase runtime required-evidence manifest: PASS/);
  assert.match(localReport, /Database Quality Gate: PASS/);
  assert.equal(gate, "PASS");
});

test("B02 scratch inventory count one cannot produce global PASS", () => {
  const result = syntheticGlobalGate({ nativeRemaining: "1" });
  assert.notEqual(result.nativeReport.match(/^- Harness Execution Status: (\S+)/m)?.[1], "PASS");
  assert.equal(result.gate, "FAIL");
});

test("B02 missing scratch inventory cannot produce global PASS", () => {
  const result = syntheticGlobalGate({ omitNativeRemaining: true });
  assert.notEqual(result.nativeReport.match(/^- Harness Execution Status: (\S+)/m)?.[1], "PASS");
  assert.equal(result.gate, "FAIL");
});

test("B02 RR graph oracle cycle contradicting graph_has_cycle cannot produce global PASS", () => {
  const result = syntheticGlobalGate({ mutateNativePoc(events) {
    const race = events.find((item) => item.poc === "POC-03");
    race.graph_has_cycle = false;
    race.transaction_a_commit_command_tag = "COMMIT";
    race.transaction_b_commit_command_tag = "COMMIT";
    race.final_typed_graph = [
      { user_id: "synthetic-user", id: "a", id_is_number: false, parent_task_id: "b", parent_task_id_is_number: false },
      { user_id: "synthetic-user", id: "b", id_is_number: false, parent_task_id: "a", parent_task_id_is_number: false },
    ];
    race.graph_oracle = { acyclic: false, cycles: [[{ user_id: "synthetic-user", id: "a", id_is_number: false }, { user_id: "synthetic-user", id: "b", id_is_number: false }]], invalidRows: [], danglingParents: [], typedGraphValid: false };
  } });
  assert.match(result.nativeReport, /DB-01\/CF-03: (?:INCONCLUSIVE|FAIL)/);
  assert.equal(result.gate, "FAIL");
});

test("B02 failed A3 subscenario contradicting parent PASS cannot produce global PASS", () => {
  const result = syntheticGlobalGate({ mutateNativeConcurrency(events) {
    events.find((item) => item.scenario === "A3" && item.event === "subscenario_result").status = "FAIL";
  } });
  assert.notEqual(result.nativeReport.match(/^- Harness Execution Status: (\S+)/m)?.[1], "PASS");
  assert.equal(result.gate, "FAIL");
});

test("B02 duplicate and accepted invalid NULL matrix cases with stale count cannot produce global PASS", () => {
  const result = syntheticGlobalGate({ mutateNativePoc(events) {
    const matrix = events.find((item) => item.poc === "POC-01");
    matrix.results[1].case = matrix.results[0].case;
    matrix.results[1].actual = "accepted";
    matrix.accepted_invalid_count = 0;
    matrix.invalid_cases_accepted = [];
  } });
  assert.match(result.nativeReport, /DB-02\/CF-01: (?:INCONCLUSIVE|FAIL)/);
  assert.equal(result.gate, "FAIL");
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
