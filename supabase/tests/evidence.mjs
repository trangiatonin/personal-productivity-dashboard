const RESULT = Object.freeze({ PASS: "PASS", FAIL: "FAIL", NOT_RUN: "NOT RUN", INCONCLUSIVE: "INCONCLUSIVE" });
const SCENARIO_IDS = Object.freeze(["A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3", "B4", "C1", "R1"]);
const BASELINE_FINDING_IDS = Object.freeze(["DB-02/CF-01", "DB-01/CF-03", "DB-03/CF-02 A1", "DB-03/CF-02 A2"]);

export function classifyResult(stepOutcome, observedResult) {
  if (!stepOutcome || stepOutcome === "skipped") return RESULT.NOT_RUN;
  if (observedResult === RESULT.FAIL) return RESULT.FAIL;
  if (observedResult === RESULT.PASS) return RESULT.PASS;
  if (stepOutcome === "failure") return RESULT.FAIL;
  return RESULT.INCONCLUSIVE;
}

export function stepResult(stepOutcome) {
  if (!stepOutcome || stepOutcome === "skipped") return RESULT.NOT_RUN;
  if (stepOutcome === "success") return RESULT.PASS;
  if (stepOutcome === "failure") return RESULT.FAIL;
  return RESULT.INCONCLUSIVE;
}

function matchValue(log, expression, fallback = "NOT OBSERVED") {
  return log.match(expression)?.[1] ?? fallback;
}

export function parseJsonlEvidence(jsonl) {
  const source = typeof jsonl === "string" ? jsonl : "";
  const lines = source.split(/\r?\n/);
  const events = [];
  const malformedLines = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("JSONL event must be an object.");
      events.push(item);
    } catch {
      malformedLines.push(index + 1);
    }
  }
  const finalLineTerminated = source.length === 0 || /\r?\n$/.test(source);
  return {
    events,
    malformedLines,
    finalLineTerminated,
    complete: malformedLines.length === 0 && finalLineTerminated,
    empty: source.trim().length === 0,
  };
}

export function parseHttpEvidence(log, stepOutcome) {
  const observed = matchValue(log, /^HTTP INTEGRATION RESULT: (PASS|FAIL)$/m, null);
  const coverage = log.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^(?:RLS ISOLATION MATRIX|ROLE BOUNDARIES|NEW TABLE POLICY|NOTE NULL MATRIX):/.test(line));
  return {
    assertions: matchValue(log, /^HTTP ASSERTIONS: (\d+)$/m),
    statuses: matchValue(log, /^HTTP STATUS CODES: (.+)$/m),
    result: observed
      ? classifyResult(stepOutcome, observed)
      : (!stepOutcome || stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE),
    coverage,
    cleanup: matchValue(log, /^CLEANUP: (.+)$/m),
  };
}

export function parsePgTapEvidence(log, stepOutcome) {
  const assertionLines = log.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^(?:not )?ok\s+\d+(?:\s+-|\s|$)/.test(line));
  const summaryCount = matchValue(log, /Files=\d+,\s*Tests=(\d+)/, null);
  const passed = assertionLines.filter((line) => /^ok\s+\d+/.test(line)).length;
  const failed = assertionLines.filter((line) => /^not ok\s+\d+/.test(line)).length;
  const observed = matchValue(log, /^Result:\s*(PASS|FAIL)$/m, null);
  const assertions = summaryCount ?? (assertionLines.length ? String(assertionLines.length) : "NOT OBSERVED");
  const result = failed > 0 || observed === RESULT.FAIL
    ? RESULT.FAIL
    : observed === RESULT.PASS
      ? RESULT.PASS
      : (!stepOutcome || stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE);
  return {
    assertions,
    passed,
    failed,
    result: result === RESULT.PASS && failed > 0 ? RESULT.FAIL : result,
  };
}

export function parseScenarioEvidence(jsonl, stepOutcome) {
  const parsed = parseJsonlEvidence(jsonl);
  const summaries = parsed.events.filter((item) => item.scenario === "SUMMARY" && item.event === "scenario_status_summary");
  const summary = summaries.at(-1);
  const byId = new Map(Array.isArray(summary?.scenarios) ? summary.scenarios.map((item) => [item.id, item.status]) : []);
  const hasCompleteSummary = summaries.length === 1
    && Array.isArray(summary?.scenarios)
    && SCENARIO_IDS.every((id) => byId.has(id))
    && byId.size === SCENARIO_IDS.length
    && parsed.complete;
  const scenarios = Object.fromEntries(SCENARIO_IDS.map((id) => {
    if (!stepOutcome || stepOutcome === "skipped") return [id, RESULT.NOT_RUN];
    if (!hasCompleteSummary) return [id, RESULT.INCONCLUSIVE];
    const observed = byId.get(id);
    if ([RESULT.PASS, RESULT.FAIL, RESULT.INCONCLUSIVE].includes(observed)) return [id, observed];
    return [id, RESULT.INCONCLUSIVE];
  }));
  const race = [scenarios.A1, scenarios.A2];
  const classification = race.includes(RESULT.FAIL)
    ? RESULT.FAIL
    : race.every((status) => status === RESULT.PASS)
      ? RESULT.PASS
      : race.every((status) => status === RESULT.NOT_RUN)
        ? RESULT.NOT_RUN
        : RESULT.INCONCLUSIVE;
  return {
    scenarios,
    classification,
    summaryPresent: summaries.length > 0,
    summaryComplete: hasCompleteSummary,
    malformedLines: parsed.malformedLines,
    finalLineTerminated: parsed.finalLineTerminated,
  };
}

export function parseConcurrencyDetails(jsonl) {
  const parsed = parseJsonlEvidence(jsonl);
  const subscenarios = [];
  const sqlstates = [];
  const transactions = [];
  const collect = (scenario, label, value, path = []) => {
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      const nextPath = [...path, key];
      if (/sqlstate/i.test(key) && (typeof item === "string" || item === null)) {
        sqlstates.push(`${scenario}${label ? ` ${label}` : ""} ${nextPath.join(".")}=${item ?? "none"}`);
      } else if (/(?:command_tag|commit_status|transaction_status)$/i.test(key) && typeof item === "string") {
        transactions.push(`${scenario}${label ? ` ${label}` : ""} ${nextPath.join(".")}=${item}`);
      } else if (item && typeof item === "object") {
        collect(scenario, label, item, nextPath);
      }
    }
  };

  for (const item of parsed.events) {
    const label = item.subcase ?? item.subscenario ?? item.transaction ?? "";
    if (item.event === "subscenario_result") {
      subscenarios.push(`${item.scenario} ${item.subcase}: ${item.status}`);
    }
    if (["race_outcomes", "data_integrity_result", "cycle_insert_result", "strict_id_identity_result", "transaction_outcome"].includes(item.event)) {
      collect(item.scenario, label, item);
    }
  }
  return { subscenarios, sqlstates, transactions, complete: parsed.complete, malformedLines: parsed.malformedLines };
}

function baselineFinding(id, status, expected, actual, evidence = "NOT OBSERVED") {
  return { id, status, expected, actual, evidence };
}

export function classifyBaselineInvariants({ concurrency = "", nativePoc = "", httpPoc = "", legacyAuth = "", stepOutcome } = {}) {
  const concurrencyParsed = parseJsonlEvidence(concurrency);
  const nativeParsed = parseJsonlEvidence(nativePoc);
  const httpParsed = parseJsonlEvidence(httpPoc);
  const explicitLegacyParsed = parseJsonlEvidence(legacyAuth);
  const events = [...concurrencyParsed.events, ...nativeParsed.events, ...httpParsed.events, ...explicitLegacyParsed.events];
  const findings = [];
  const nullEvents = events.filter((item) => [
    "baseline_null_bypass_finding",
    "baseline_null_match_simple_bypass",
    "baseline_null_matrix_result",
  ].includes(item.event));
  const nullAccepted = nullEvents.some((item) => item.accepted === true || Number(item.accepted_invalid_count ?? 0) > 0 || item.classification === RESULT.FAIL);
  const nullComplete = nullEvents.some((item) => item.expected_case_count === 16
    && item.observed_case_count === 16 && item.postconditions_verified === true);
  findings.push(nullEvents.length
    ? baselineFinding(BASELINE_FINDING_IDS[0], nullAccepted ? RESULT.FAIL : nullComplete ? RESULT.PASS : RESULT.INCONCLUSIVE,
      "Every malformed or dangling Note link is rejected and no rejected write persists.",
      nullAccepted ? "At least one invalid or dangling Note reference was accepted."
        : nullComplete ? "All 16 INSERT/UPDATE cases and their persisted-state checks were observed."
          : "The NULL/reference matrix or its persisted-state checks were incomplete.",
      `${nullEvents.length} NULL/reference event(s)`)
    : baselineFinding(BASELINE_FINDING_IDS[0], RESULT.INCONCLUSIVE, "Invalid Note references are rejected.", "Required NULL/reference evidence is missing."));

  const rr = events.filter((item) => item.poc === "POC-03" && item.event === "race_result" && String(item.isolation).toLowerCase() === "repeatable read");
  const rrBaselineFinding = events.some((item) => item.event === "baseline_finding" && item.id === BASELINE_FINDING_IDS[1] && item.status === RESULT.FAIL);
  const rrCycleCommitted = rr.some((item) => item.graph_has_cycle === true
    && item.transaction_a_commit_command_tag === "COMMIT"
    && item.transaction_b_commit_command_tag === "COMMIT")
    || rrBaselineFinding;
  const rrScheduleComplete = rr.some((item) => ["COMMIT", "ROLLBACK"].includes(item.transaction_a_commit_command_tag)
    && ["COMMIT", "ROLLBACK"].includes(item.transaction_b_commit_command_tag)
    && typeof item.graph_has_cycle === "boolean"
    && Array.isArray(item.final_typed_graph)
    && item.graph_oracle && typeof item.graph_oracle.acyclic === "boolean");
  findings.push(rr.length || rrBaselineFinding
    ? baselineFinding(BASELINE_FINDING_IDS[1], rrCycleCommitted ? RESULT.FAIL : rrScheduleComplete ? RESULT.PASS : RESULT.INCONCLUSIVE,
      "Concurrent REPEATABLE READ graph writes cannot both commit a cycle.",
      rrCycleCommitted ? "Both transactions returned COMMIT and the final typed graph contains a cycle."
        : rrScheduleComplete ? "The observed REPEATABLE READ schedule and independent typed graph result are complete; no committed cycle was found."
          : "The REPEATABLE READ transaction or independent graph evidence is incomplete.",
      rr.length ? `${rr.length} POC-03 result(s)` : "Prior explicit POC baseline finding event")
    : baselineFinding(BASELINE_FINDING_IDS[1], RESULT.INCONCLUSIVE, "REPEATABLE READ cycle evidence is required.", "POC-03 result is missing."));

  for (const id of ["A1", "A2"]) {
    const races = events.filter((item) => item.scenario === id && item.event === "race_outcomes");
    const deadlock = races.some((item) => [item.transaction_a_sqlstate, item.transaction_b_sqlstate].includes("40P01"));
    const finalValid = races.some((item) => item.final_state?.dangling_note_count === 0 || item.final_state?.dangling_note_count === "0");
    const transactionEndsObserved = races.some((item) => [item.transaction_a_commit_command_tag, item.transaction_a_sqlstate].some(Boolean)
      && [item.transaction_b_commit_command_tag, item.transaction_b_sqlstate].some(Boolean));
    const scheduleObserved = races.some((item) => ["blocked", "completed"].includes(item.schedule_observation));
    const status = deadlock ? RESULT.FAIL : races.length && finalValid && transactionEndsObserved && scheduleObserved ? RESULT.PASS : RESULT.INCONCLUSIVE;
    findings.push(baselineFinding(`${BASELINE_FINDING_IDS[2].replace(" A1", ` ${id}`)}`, status,
      "No Note-write/target-delete lock-order deadlock; final referential state is valid.",
      deadlock ? "A1/A2 reproduced SQLSTATE 40P01."
        : finalValid && transactionEndsObserved && scheduleObserved ? "No 40P01 was observed; both transaction ends, the observed schedule, and final referential state were verified."
          : "Race outcome, transaction-end, schedule, or postcondition evidence is incomplete.",
      races.length ? `${races.length} race outcome(s)` : "NOT OBSERVED"));
  }

  const legacyResults = events.filter((item) => item.scenario === "LEGACY_AUTH_DELETE" && item.event === "legacy_auth_delete_result");
  const legacy = legacyResults.at(-1);
  const legacyStatus = legacy?.status === "CONFIRMED"
    ? RESULT.FAIL
    : legacy?.status === "NOT_REPRODUCED"
      ? RESULT.PASS
      : legacyResults.length
        ? RESULT.INCONCLUSIVE
        : (!stepOutcome || stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE);
  findings.push(baselineFinding("CF-04 / SEC-B-NEW-01", legacyStatus,
    "Legacy Auth deletion either completes or reports its failure with atomic data preservation and an unaffected second user.",
    legacy?.status === "CONFIRMED"
      ? "Auth deletion reproduced SQLSTATE 23514; rollback preserved the legacy account and Task fixture, and a second user was unaffected."
      : legacy?.status === "NOT_REPRODUCED"
        ? "Auth deletion committed and the second user remained unchanged."
        : "Legacy Auth deletion evidence is incomplete or inconclusive.",
    legacy ? `status=${legacy.status}; sqlstate=${legacy.deletion?.sqlstate ?? "none"}; atomicity=${legacy.atomicity_verified}; other_user_unaffected=${legacy.other_user_unaffected}` : "NOT OBSERVED"));

  const statuses = findings.map((item) => item.status);
  const status = statuses.includes(RESULT.FAIL)
    ? RESULT.FAIL
    : statuses.every((item) => item === RESULT.PASS)
      ? RESULT.PASS
      : !stepOutcome || stepOutcome === "skipped"
        ? RESULT.NOT_RUN
        : RESULT.INCONCLUSIVE;
  return { status, findings };
}

export function classifyPrototypeCorrectness(pocEvidence, stepOutcome) {
  const parsed = parseJsonlEvidence(pocEvidence);
  const assertions = parsed.events.filter((item) => item.event === "assertion" && [RESULT.PASS, RESULT.FAIL].includes(item.status));
  const summary = parsed.events.filter((item) => item.event === "summary").at(-1);
  const failed = assertions.filter((item) => item.status === RESULT.FAIL);
  const summaryStatus = summary?.candidate_prototype_status ?? summary?.candidate_status ?? summary?.status;
  if (failed.length || summaryStatus === RESULT.FAIL) return { status: RESULT.FAIL, assertions: assertions.length, failures: failed.length };
  if (!stepOutcome || stepOutcome === "skipped") return { status: RESULT.NOT_RUN, assertions: assertions.length, failures: 0 };
  if (!parsed.complete || !assertions.length || !summary || summaryStatus !== RESULT.PASS) {
    return { status: RESULT.INCONCLUSIVE, assertions: assertions.length, failures: 0 };
  }
  return { status: RESULT.PASS, assertions: assertions.length, failures: 0 };
}

export function classifyHarnessExecution({ runtimeOutcome, runtimeExitCode, summaryComplete, evidenceComplete, cleanupStatuses = [] } = {}) {
  if (cleanupStatuses.includes(RESULT.FAIL)) return RESULT.FAIL;
  if (!summaryComplete || evidenceComplete === false) return runtimeOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE;
  if (runtimeOutcome === "skipped" || runtimeOutcome === undefined) return RESULT.NOT_RUN;
  if (runtimeExitCode !== undefined && runtimeExitCode !== null && Number(runtimeExitCode) !== 0) {
    return runtimeExitCode === 1 && runtimeOutcome === "failure" ? RESULT.PASS : RESULT.FAIL;
  }
  if (runtimeOutcome === "failure") return RESULT.INCONCLUSIVE;
  return runtimeOutcome === "success" ? RESULT.PASS : RESULT.INCONCLUSIVE;
}

export function classifyDatabaseQualityGate({ baseline, prototype, harness, runtimeExitCodes = [], requiredEvidenceComplete = true } = {}) {
  if (runtimeExitCodes.some((code) => code !== undefined && code !== null && Number(code) !== 0)) return RESULT.FAIL;
  if (baseline === RESULT.FAIL || prototype === RESULT.FAIL || harness === RESULT.FAIL) return RESULT.FAIL;
  if (!requiredEvidenceComplete || baseline === RESULT.INCONCLUSIVE || prototype === RESULT.INCONCLUSIVE || harness === RESULT.INCONCLUSIVE) return RESULT.FAIL;
  if ([baseline, prototype, harness].some((value) => value === RESULT.NOT_RUN || value === undefined)) return RESULT.NOT_RUN;
  return RESULT.PASS;
}

function scenarioHarnessStatus(scenarios) {
  if (!scenarios.summaryComplete) return RESULT.INCONCLUSIVE;
  const statuses = Object.entries(scenarios.scenarios);
  if (statuses.some(([id, status]) => status === RESULT.INCONCLUSIVE || status === RESULT.NOT_RUN)) return RESULT.INCONCLUSIVE;
  if (statuses.some(([id, status]) => !["A1", "A2"].includes(id) && status === RESULT.FAIL)) return RESULT.FAIL;
  return RESULT.PASS;
}

export function scenarioCleanupEvidenceComplete(events, stepOutcome) {
  if (stepOutcome === "skipped") return true;
  if (!stepOutcome) return false;
  return SCENARIO_IDS.every((id) => {
    const openedContexts = events.filter((item) => item.scenario === id && item.event === "connection_identity").length;
    const expectedCleanups = Math.max(1, openedContexts);
    const cleanups = events.filter((item) => item.scenario === id && item.event === "cleanup_complete");
    return cleanups.length === expectedCleanups && cleanups.every((item) => item.status === RESULT.PASS);
  });
}

function prototypeHarnessStatus(pocEvidence, stepOutcome) {
  if (!stepOutcome || stepOutcome === "skipped") return RESULT.NOT_RUN;
  const parsed = parseJsonlEvidence(pocEvidence);
  const summary = parsed.events.filter((item) => item.event === "summary").at(-1);
  if (!parsed.complete || !summary) return RESULT.INCONCLUSIVE;
  if (summary.harness_execution_status === RESULT.FAIL || summary.cleanup_status === RESULT.FAIL || summary.scratch_cleanup_status === RESULT.FAIL) return RESULT.FAIL;
  return summary.harness_execution_status === RESULT.PASS ? RESULT.PASS : RESULT.INCONCLUSIVE;
}

function qualityGateLines({ baseline, prototype, harness, databaseGate, runtimeExitCodes = [] }) {
  return [
    `- Baseline Invariant Status: ${baseline.status}`,
    `- Candidate/Prototype Correctness Status: ${prototype.status}`,
    `- Harness Execution Status: ${harness}`,
    `- Database Quality Gate: ${databaseGate}`,
    `- Runtime suite exit code(s): ${runtimeExitCodes.length ? runtimeExitCodes.map((code) => code ?? "NOT OBSERVED").join(", ") : "NOT RUN"}`,
    ...baseline.findings.map((item) => `- ${item.id}: ${item.status}; expected: ${item.expected}; actual: ${item.actual}; evidence: ${item.evidence}`),
  ];
}

export function nativeEvidence({ commit, runtime, stepOutcome, failureInjection, cleanup, architecturePocOutcome, architecturePocExitCode } = {}) {
  const log = runtime?.log ?? "";
  const assertions = matchValue(log, /PASS: (\d+) native PostgreSQL assertions/);
  const sqlResult = assertions === "NOT OBSERVED"
    ? (stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE)
    : RESULT.PASS;
  const scenarios = parseScenarioEvidence(runtime?.evidence ?? "", stepOutcome);
  const details = parseConcurrencyDetails(runtime?.evidence ?? "");
  const pocEvidence = runtime?.pocEvidence ?? "";
  const runtimeEvents = parseJsonlEvidence(runtime?.evidence ?? "").events;
  const legacyResult = runtimeEvents.some((item) => item.scenario === "LEGACY_AUTH_DELETE" && item.event === "legacy_auth_delete_result");
  const legacyCleanup = runtimeEvents.findLast((item) => item.scenario === "LEGACY_AUTH_DELETE" && item.event === "legacy_auth_delete_cleanup");
  const legacyAuthEvidenceComplete = stepOutcome === "skipped" || (legacyResult && legacyCleanup?.status === RESULT.PASS);
  const scenarioCleanups = runtimeEvents.filter((item) => SCENARIO_IDS.includes(item.scenario) && item.event === "cleanup_complete");
  const scenarioCleanupComplete = scenarioCleanupEvidenceComplete(runtimeEvents, stepOutcome);
  const scenarioExecution = scenarioHarnessStatus(scenarios);
  const baseline = classifyBaselineInvariants({ concurrency: runtime?.evidence ?? "", nativePoc: pocEvidence, stepOutcome });
  const prototype = classifyPrototypeCorrectness(pocEvidence, architecturePocOutcome);
  const prototypeHarness = prototypeHarnessStatus(pocEvidence, architecturePocOutcome);
  const cleanupOutcome = stepResult(cleanup);
  const cleanupStatus = runtime?.remaining === "0" && cleanupOutcome === RESULT.PASS
    ? RESULT.PASS
    : cleanupOutcome === RESULT.FAIL || cleanupOutcome === RESULT.NOT_RUN
      ? cleanupOutcome
      : RESULT.INCONCLUSIVE;
  const evidenceComplete = details.complete && scenarios.summaryComplete && legacyAuthEvidenceComplete && scenarioCleanupComplete
    && scenarioExecution !== RESULT.INCONCLUSIVE
    && (architecturePocOutcome === "skipped" || prototypeHarness === RESULT.PASS || prototypeHarness === RESULT.FAIL);
  const harness = classifyHarnessExecution({
    runtimeOutcome: stepOutcome,
    runtimeExitCode: runtime?.exitCode,
    summaryComplete: scenarios.summaryComplete,
    evidenceComplete,
    cleanupStatuses: [
      cleanupStatus,
      stepResult(failureInjection),
      legacyCleanup?.status ?? (stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE),
      ...(stepOutcome === "skipped" ? [] : scenarioCleanups.map((item) => item.status)),
      scenarioExecution === RESULT.FAIL ? RESULT.FAIL : RESULT.PASS,
      prototypeHarness,
    ],
  });
  const runtimeExitCodes = [runtime?.exitCode, architecturePocExitCode];
  const databaseGate = classifyDatabaseQualityGate({ baseline: baseline.status, prototype: prototype.status, harness, runtimeExitCodes, requiredEvidenceComplete: evidenceComplete });
  return [
    "# PostgreSQL 17 native CI evidence",
    "",
    `- Commit: ${commit ?? "NOT OBSERVED"}`,
    `- Runtime: ${runtime?.identity ?? "NOT OBSERVED"}`,
    `- Native migration inventory observed: ${runtime?.migrations ?? "NOT OBSERVED"}`,
    `- Native fresh/legacy/concurrency step outcome: ${stepResult(stepOutcome)}`,
    `- Native PostgreSQL SQL assertions reported by runtime: ${assertions} (${sqlResult})`,
    ...Object.entries(scenarios.scenarios).map(([id, result]) => `- ${id}: ${result}`),
    ...details.subscenarios.map((line) => `- ${line}`),
    `- Observed SQLSTATEs: ${details.sqlstates.length ? details.sqlstates.join("; ") : (stepOutcome === "skipped" ? "NOT RUN" : "NOT OBSERVED")}`,
    `- Transaction command tags: ${details.transactions.length ? details.transactions.join("; ") : "NOT OBSERVED"}`,
    `- A1/A2 classification: ${scenarios.classification}`,
    `- Legacy Auth deletion regression: ${baseline.findings.find((item) => item.id.startsWith("CF-04"))?.status ?? RESULT.INCONCLUSIVE}`,
    `- Failure-injection cleanup step: ${stepResult(failureInjection)}`,
    `- Post-run scratch database count: ${runtime?.remaining ?? "NOT VERIFIED"} (cleanup step ${cleanupStatus})`,
    ...qualityGateLines({ baseline, prototype, harness, databaseGate, runtimeExitCodes }),
    "- Database provenance: job-installed PostgreSQL bound to loopback; connection URL omitted.",
    "",
  ].join("\n");
}

export function localEvidence({ commit, runtime, config, start, migrations, tests, stop, testExitCode, httpPoc = "", httpPocOutcome, httpPocExitCode } = {}) {
  const pgTap = parsePgTapEvidence(runtime?.log ?? "", tests);
  const http = parseHttpEvidence(runtime?.log ?? "", tests);
  const scenarios = parseScenarioEvidence(runtime?.evidence ?? "", tests);
  const details = parseConcurrencyDetails(runtime?.evidence ?? "");
  const httpDetail = http.coverage.length
    ? http.coverage.join(" | ")
    : http.result === RESULT.NOT_RUN
      ? RESULT.NOT_RUN
      : "INCONCLUSIVE (coverage summary not emitted by runtime)";
  const baseline = classifyBaselineInvariants({ concurrency: runtime?.evidence ?? "", httpPoc, stepOutcome: tests });
  const prototype = classifyPrototypeCorrectness(httpPoc, httpPocOutcome);
  const prototypeHarness = prototypeHarnessStatus(httpPoc, httpPocOutcome);
  const runtimeEvents = parseJsonlEvidence(runtime?.evidence ?? "").events;
  const scenarioCleanups = runtimeEvents.filter((item) => SCENARIO_IDS.includes(item.scenario) && item.event === "cleanup_complete");
  const scenarioCleanupComplete = scenarioCleanupEvidenceComplete(runtimeEvents, tests);
  const scenarioExecution = scenarioHarnessStatus(scenarios);
  const cleanup = http.cleanup.startsWith("PASS") ? RESULT.PASS : http.cleanup === "NOT OBSERVED" ? RESULT.INCONCLUSIVE : RESULT.FAIL;
  const evidenceComplete = details.complete && scenarios.summaryComplete && scenarioCleanupComplete
    && scenarioExecution !== RESULT.INCONCLUSIVE
    && (httpPocOutcome === "skipped" || prototypeHarness === RESULT.PASS || prototypeHarness === RESULT.FAIL);
  const harness = classifyHarnessExecution({
    runtimeOutcome: tests,
    runtimeExitCode: testExitCode,
    summaryComplete: scenarios.summaryComplete,
    evidenceComplete,
    cleanupStatuses: [
      cleanup,
      stepResult(stop),
      ...(tests === "skipped" ? [] : scenarioCleanups.map((item) => item.status)),
      scenarioExecution === RESULT.FAIL ? RESULT.FAIL : RESULT.PASS,
      prototypeHarness,
    ],
  });
  const databaseGate = classifyDatabaseQualityGate({
    baseline: baseline.status,
    prototype: prototype.status,
    harness,
    runtimeExitCodes: [testExitCode, httpPocExitCode],
    requiredEvidenceComplete: evidenceComplete && (httpPocOutcome === "skipped" || Boolean(httpPoc)),
  });
  const lines = [
    "# Fresh local Supabase CI evidence",
    "",
    `- Commit: ${commit ?? "NOT OBSERVED"}`,
    `- Runtime: ${runtime?.identity ?? "NOT OBSERVED"}`,
    `- Applied checkout migrations verified before tests: ${runtime?.migrations ?? "NOT OBSERVED"}`,
    "- Project provenance: isolated local project from the checked-out repository; credentials omitted.",
    "- Cloud database/ref/secret use: none; only local stack commands were used.",
    `- Config validation: ${stepResult(config)}`,
    `- Fresh stack startup: ${stepResult(start)}`,
    `- Local reset and migration history verification: ${stepResult(migrations)}`,
    `- Real pgTAP assertions observed: ${pgTap.assertions} (${pgTap.result}; ${pgTap.passed} passed, ${pgTap.failed} failed)`,
    `- PostgREST/Auth/JWT/RLS HTTP assertions observed: ${http.assertions} (${http.result}; statuses ${http.statuses})`,
    `- HTTP isolation/new-table coverage: ${httpDetail}`,
    `- HTTP fixture cleanup: ${http.cleanup}`,
    `- Combined Auth/concurrency/HTTP runtime step outcome: ${stepResult(tests)} (exit ${testExitCode ?? "NOT OBSERVED"})`,
    `- PostgREST prototype outcome: ${stepResult(httpPocOutcome)} (exit ${httpPocExitCode ?? "NOT OBSERVED"})`,
    ...Object.entries(scenarios.scenarios).map(([id, result]) => `- ${id}: ${result}`),
    ...details.subscenarios.map((line) => `- ${line}`),
    `- Observed SQLSTATEs: ${details.sqlstates.length ? details.sqlstates.join("; ") : (tests === "skipped" ? "NOT RUN" : "NOT OBSERVED")}`,
    `- Transaction command tags: ${details.transactions.length ? details.transactions.join("; ") : "NOT OBSERVED"}`,
    `- A1/A2 classification: ${scenarios.classification}`,
    `- Legacy Auth deletion regression: ${baseline.findings.find((item) => item.id.startsWith("CF-04"))?.status ?? RESULT.INCONCLUSIVE} (native legacy scratch runtime required)`,
    `- Local stack shutdown: ${stepResult(stop)}`,
    ...qualityGateLines({ baseline, prototype, harness, databaseGate, runtimeExitCodes: [testExitCode, httpPocExitCode] }),
    "",
  ];
  return lines.join("\n");
}
