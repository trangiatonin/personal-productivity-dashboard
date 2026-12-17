import assert from "node:assert/strict";
import test from "node:test";
import { classifyResult, localEvidence, nativeEvidence, parseHttpEvidence, parsePgTapEvidence, parseScenarioEvidence } from "./evidence.mjs";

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
  assert.equal(scenarios.scenarios.A1, "PASS");
  assert.equal(scenarios.scenarios.A2, "INCONCLUSIVE");
  assert.equal(scenarios.classification, "INCONCLUSIVE");

  const report = localEvidence({ commit: "abc", runtime: { log: "", evidence: "" }, tests: "failure" });
  assert.match(report, /HTTP isolation\/new-table coverage: INCONCLUSIVE \(coverage summary not emitted by runtime\)/);
  assert.doesNotMatch(report, /bidirectional six-collection RLS and new-table policy checks passed/);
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
