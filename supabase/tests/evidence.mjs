const RESULT = Object.freeze({ PASS: "PASS", FAIL: "FAIL", NOT_RUN: "NOT RUN", INCONCLUSIVE: "INCONCLUSIVE" });
const SCENARIO_IDS = Object.freeze(["A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3", "B4", "C1", "R1"]);
const SCENARIO_SUBSCENARIOS = Object.freeze({
  A3: Object.freeze(["insert tasks", "update tasks", "insert goals", "update goals", "insert projects", "update projects"]),
  A4: Object.freeze(["read committed insert tasks", "read committed update tasks", "read committed insert goals", "read committed update goals", "read committed insert projects", "read committed update projects",
    "repeatable read insert tasks", "repeatable read update tasks", "repeatable read insert goals", "repeatable read update goals", "repeatable read insert projects", "repeatable read update projects",
    "serializable insert tasks", "serializable update tasks", "serializable insert goals", "serializable update goals", "serializable insert projects", "serializable update projects"]),
  A5: Object.freeze(["note-insert", "task-insert", "task-update"]),
  R1: Object.freeze(["parent-task-insert", "parent-task-update", "project-task-insert", "project-task-update", "goal-task-insert", "goal-task-update", "project-finance-insert", "project-finance-update"]),
});
export const REQUIRED_EVIDENCE_MANIFEST = Object.freeze({
  native: Object.freeze(["native_invariants", "rr_cycle", "legacy_auth_deletion"]),
  supabase: Object.freeze(["http_rls", "auth", "local_invariants"]),
});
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

export function parseSuiteTerminalSummary(jsonl, suite) {
  const parsed = parseJsonlEvidence(jsonl);
  const candidates = parsed.events.filter((item) => item.event === "summary" && item.suite === suite);
  const summary = candidates.length === 1 ? candidates[0] : undefined;
  const complete = parsed.complete && candidates.length === 1 && summary?.terminal === true;
  return {
    suite,
    summary,
    count: candidates.length,
    complete,
    malformedLines: parsed.malformedLines,
    finalLineTerminated: parsed.finalLineTerminated,
  };
}

export function parseHttpEvidence(log, stepOutcome) {
  const source = String(log ?? "");
  const resultLines = source.match(/^HTTP INTEGRATION RESULT: (PASS|FAIL)$/gm) ?? [];
  const assertionLines = source.match(/^HTTP ASSERTIONS: (\d+)$/gm) ?? [];
  const statusLines = source.match(/^HTTP STATUS CODES: (.+)$/gm) ?? [];
  const cleanupLines = source.match(/^CLEANUP: (.+)$/gm) ?? [];
  const coverage = source.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^(?:RLS ISOLATION MATRIX|ROLE BOUNDARIES|NEW TABLE POLICY|REFERENTIAL INTEGRITY|PRIVATE FUNCTIONS):/.test(line));
  const requiredCoverage = ["RLS ISOLATION MATRIX", "ROLE BOUNDARIES", "NEW TABLE POLICY", "REFERENTIAL INTEGRITY", "PRIVATE FUNCTIONS"];
  const coverageComplete = requiredCoverage.every((label) => coverage.filter((line) => line.startsWith(`${label}:`)).length === 1);
  const cleanup = cleanupLines.length === 1 ? cleanupLines[0].slice("CLEANUP:".length).trim() : "NOT OBSERVED";
  const cleanupComplete = /created_auth_users=\d+ deleted_auth_users=\d+ remaining_auth_users=0 failed_auth_user_deletions=0 fixture_table=(?:dropped|not-created)$/.test(cleanup);
  const assertions = assertionLines.length === 1 ? Number(assertionLines[0].split(":")[1].trim()) : NaN;
  const counts = statusLines.length === 1 ? statusLines[0].slice("HTTP STATUS CODES:".length).trim() : "";
  const summaryComplete = resultLines.length === 1 && assertionLines.length === 1 && Number.isInteger(assertions) && assertions > 0
    && statusLines.length === 1 && counts !== "" && counts !== "none"
    && cleanupComplete && coverageComplete;
  const observed = resultLines.length === 1 ? resultLines[0].split(": ")[1] : null;
  const result = !stepOutcome || stepOutcome === "skipped"
    ? RESULT.NOT_RUN
    : observed === RESULT.FAIL || (observed === RESULT.PASS && !cleanupComplete)
      ? RESULT.FAIL
      : observed === RESULT.PASS && summaryComplete && stepOutcome === "success"
        ? RESULT.PASS
        : observed === RESULT.PASS && stepOutcome === "failure"
          ? RESULT.INCONCLUSIVE
          : RESULT.INCONCLUSIVE;
  return {
    assertions: Number.isInteger(assertions) ? String(assertions) : "NOT OBSERVED",
    statuses: counts || "NOT OBSERVED",
    result,
    coverage,
    cleanup,
    complete: summaryComplete,
    summaryCount: resultLines.length,
  };
}

export function parsePgTapEvidence(log, stepOutcome) {
  const source = String(log ?? "");
  const assertionLines = source.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^(?:not )?ok\s+\d+(?:\s+-|\s|$)/.test(line));
  const summaryLines = source.match(/^Files=\d+,\s*Tests=\d+.*$/gm) ?? [];
  const resultLines = source.match(/^Result:\s*(PASS|FAIL)$/gm) ?? [];
  const summaryCount = summaryLines.length === 1 ? summaryLines[0].match(/Tests=(\d+)/)?.[1] ?? null : null;
  const passed = assertionLines.filter((line) => /^ok\s+\d+/.test(line)).length;
  const failed = assertionLines.filter((line) => /^not ok\s+\d+/.test(line)).length;
  const observed = resultLines.length === 1 ? resultLines[0].split(":")[1].trim() : null;
  const assertions = summaryCount ?? (assertionLines.length ? String(assertionLines.length) : "NOT OBSERVED");
  const complete = summaryLines.length === 1 && resultLines.length === 1 && Number(summaryCount) === assertionLines.length
    && passed + failed === assertionLines.length;
  const result = failed > 0 || observed === RESULT.FAIL
    ? RESULT.FAIL
    : observed === RESULT.PASS && complete && stepOutcome === "success"
      ? RESULT.PASS
      : observed === RESULT.PASS && stepOutcome === "failure"
        ? RESULT.INCONCLUSIVE
      : (!stepOutcome || stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE);
  return {
    assertions,
    passed,
    failed,
    result: result === RESULT.PASS && failed > 0 ? RESULT.FAIL : result,
    complete,
    summaryCount: summaryLines.length,
    resultCount: resultLines.length,
  };
}

export function parseAuthFixtureEvidence(log, stepOutcome) {
  const lines = String(log ?? "").split(/\r?\n/)
    .map((line) => line.replace(/^\s*#\s?/, "").trim())
    .filter((line) => line.startsWith("AUTH FIXTURE INVENTORY AFTER:"));
  if (!stepOutcome || stepOutcome === "skipped") return { status: RESULT.NOT_RUN, complete: true, count: lines.length };
  if (lines.length !== 1) return { status: RESULT.INCONCLUSIVE, complete: false, count: lines.length };
  const raw = lines[0].slice("AUTH FIXTURE INVENTORY AFTER:".length).trim();
  let inventory;
  try { inventory = JSON.parse(raw); } catch { return { status: RESULT.INCONCLUSIVE, complete: false, count: lines.length }; }
  const collections = inventory.inventory?.collections;
  const complete = Array.isArray(inventory.deleted_ids)
    && Array.isArray(inventory.remaining_ids)
    && Array.isArray(inventory.cleanup_failures)
    && inventory.remaining_ids.length === 0
    && inventory.cleanup_failures.length === 0
    && inventory.inventory?.auth_users === 0
    && collections && Object.values(collections).every((count) => Number(count) === 0)
    && Number(inventory.auth_marker_count) === 0;
  return { status: complete ? RESULT.PASS : RESULT.FAIL, complete, count: lines.length, inventory };
}

export function parseLocalSuiteExitCodes(log, testExitCode) {
  const records = String(log ?? "").match(/^LOCAL DATABASE SUITE EXIT CODES: (.+)$/gm) ?? [];
  if (records.length !== 1) return { complete: false, consistent: false, codes: null, count: records.length };
  let codes;
  try { codes = JSON.parse(records[0].slice(records[0].indexOf(":") + 1).trim()); } catch { return { complete: false, consistent: false, codes: null, count: records.length }; }
  const keys = ["pgTap", "authAndConcurrency", "postgrestRlsHttp", "architecturePoc"];
  const complete = keys.every((key) => Number.isInteger(codes[key]) && codes[key] >= 0);
  const consistent = complete && Number.isInteger(Number(testExitCode))
    && (Number(testExitCode) === 0 ? keys.every((key) => codes[key] === 0) : keys.some((key) => codes[key] !== 0));
  return { complete, consistent, codes, count: records.length };
}

export function parseScenarioEvidence(jsonl, stepOutcome) {
  const parsed = parseJsonlEvidence(jsonl);
  const summaries = parsed.events.filter((item) => item.scenario === "SUMMARY" && item.event === "scenario_status_summary");
  const summary = summaries.length === 1 ? summaries[0] : undefined;
  const byId = new Map(Array.isArray(summary?.scenarios) ? summary.scenarios.map((item) => [item.id, item.status]) : []);
  const scenarioResults = parsed.events.filter((item) => item.event === "scenario_result" && SCENARIO_IDS.includes(item.scenario));
  const scenarioResultById = new Map(scenarioResults.map((item) => [item.scenario, item.status]));
  const subscenarioResults = parsed.events.filter((item) => item.event === "subscenario_result" && Object.hasOwn(SCENARIO_SUBSCENARIOS, item.scenario));
  const subscenarioCounts = new Map();
  for (const item of subscenarioResults) {
    const key = `${item.scenario}\u0000${item.subcase}`;
    subscenarioCounts.set(key, (subscenarioCounts.get(key) ?? 0) + 1);
  }
  const subscenarioComplete = Object.entries(SCENARIO_SUBSCENARIOS).every(([scenario, expected]) => expected.every((subcase) => {
    const count = subscenarioCounts.get(`${scenario}\u0000${subcase}`) ?? 0;
    const result = subscenarioResults.find((item) => item.scenario === scenario && item.subcase === subcase);
    return count === 1 && [RESULT.PASS, RESULT.FAIL, RESULT.INCONCLUSIVE].includes(result?.status);
  })) && subscenarioResults.length === Object.values(SCENARIO_SUBSCENARIOS).reduce((total, cases) => total + cases.length, 0);
  const hasCompleteSummary = summaries.length === 1
    && summary?.suite === "concurrency"
    && summary?.terminal === true
    && Array.isArray(summary?.scenarios)
    && summary.scenarios.length === SCENARIO_IDS.length
    && SCENARIO_IDS.every((id) => byId.has(id))
    && byId.size === SCENARIO_IDS.length
    && summary.scenarios.every((item) => [RESULT.PASS, RESULT.FAIL, RESULT.INCONCLUSIVE].includes(item.status))
    && scenarioResults.length === SCENARIO_IDS.length
    && scenarioResultById.size === SCENARIO_IDS.length
    && summary.scenarios.every((item) => scenarioResultById.get(item.id) === item.status)
    && subscenarioComplete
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
    summaryCount: summaries.length,
    suiteIdentity: summary?.suite ?? null,
    subscenarioComplete,
    subscenarioCount: subscenarioResults.length,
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

function combineEvidenceStatuses(statuses) {
  if (statuses.includes(RESULT.FAIL)) return RESULT.FAIL;
  return statuses.length && statuses.every((status) => status === RESULT.PASS) ? RESULT.PASS : RESULT.INCONCLUSIVE;
}

function baselineStatusFor(baseline, id) {
  return baseline.findings.find((item) => item.id === id)?.status ?? RESULT.INCONCLUSIVE;
}

function manifestLine(manifest) {
  return `${manifest.status} (${manifest.items.map((item) => `${item.id}=${item.status}`).join(", ")}; missing=${manifest.missing.join(",") || "none"})`;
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
  const matrixEvents = nullEvents.filter((item) => item.event === "baseline_null_matrix_result");
  const matrixRecordComplete = (item) => item.coverage_scope === "public.notes"
    && item.expected_case_count === 18
    && item.observed_case_count === 18
    && item.postconditions_verified === true
    && Array.isArray(item.results)
    && item.results.length === 18
    && item.results.every((result) => result.postcondition === true)
    && ["INSERT", "UPDATE"].every((operation) => item.results.filter((result) => result.operation === operation).length === 9)
    && item.results.some((result) => result.operation === "INSERT" && result.linked_entity_id_is_number === true && result.actual === "accepted")
    && item.results.some((result) => result.operation === "UPDATE" && result.linked_entity_id_is_number === true && result.actual === "accepted");
  const nullComplete = matrixEvents.length > 0 && matrixEvents.every(matrixRecordComplete);
  findings.push(nullEvents.length
    ? baselineFinding(BASELINE_FINDING_IDS[0], nullAccepted ? RESULT.FAIL : nullComplete ? RESULT.PASS : RESULT.INCONCLUSIVE,
      "Every malformed or dangling Note link is rejected and no rejected write persists.",
      nullAccepted ? "At least one invalid or dangling Note reference was accepted."
        : nullComplete ? "All eight NULL tuples plus numeric flag=true were observed for INSERT and UPDATE with persisted-state checks."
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
    const completeRace = races.find((item) => {
      const finalValid = item.final_state?.dangling_note_count === 0 || item.final_state?.dangling_note_count === "0";
      const transactionEndsObserved = [item.transaction_a_commit_command_tag, item.transaction_a_sqlstate].some(Boolean)
        && [item.transaction_b_commit_command_tag, item.transaction_b_sqlstate].some(Boolean);
      const scheduleObserved = ["blocked", "completed"].includes(item.schedule_observation);
      const exactA2OriginalLink = id !== "A2"
        || item.original_link_preserved === true
          && item.original_link?.linked_entity_type === "tasks"
          && typeof item.original_link.linked_entity_id === "string"
          && item.original_link.linked_entity_id.length > 0
          && item.original_link.linked_entity_id_is_number === false
          && item.final_state?.note_state?.linked_entity_type === item.original_link.linked_entity_type
          && item.final_state?.note_state?.linked_entity_id === item.original_link.linked_entity_id
          && item.final_state?.note_state?.linked_entity_id_is_number === item.original_link.linked_entity_id_is_number;
      return finalValid && transactionEndsObserved && scheduleObserved && exactA2OriginalLink;
    });
    const status = deadlock ? RESULT.FAIL : completeRace ? RESULT.PASS : RESULT.INCONCLUSIVE;
    findings.push(baselineFinding(`${BASELINE_FINDING_IDS[2].replace(" A1", ` ${id}`)}`, status,
      "No Note-write/target-delete lock-order deadlock; complete final referential state is valid, and A2 preserves the original typed linked target when its UPDATE does not commit.",
      deadlock ? "A1/A2 reproduced SQLSTATE 40P01."
        : completeRace ? "No 40P01 was observed; transaction ends, observed schedule, final referential state, and A2 original typed link were verified in one race record."
          : "Race outcome, transaction-end, schedule, or postcondition evidence is incomplete.",
      races.length ? `${races.length} race outcome(s)` : "NOT OBSERVED"));
  }

  const legacyResults = events.filter((item) => item.scenario === "LEGACY_AUTH_DELETE" && item.event === "legacy_auth_delete_result");
  const legacy = legacyResults.length === 1 ? legacyResults[0] : undefined;
  const statement = legacy?.deletion?.statement;
  const commit = legacy?.deletion?.commit;
  const legacyConfirmed = legacy?.status === "CONFIRMED"
    && statement?.attempted === true && statement.ok === false && statement.sqlstate === "23514"
    && legacy.rollback_command_tag === "ROLLBACK"
    && legacy.atomicity_verified === true && legacy.other_user_unaffected === true;
  const legacyNotReproduced = legacy?.status === "NOT_REPRODUCED"
    && statement?.attempted === true && statement.ok === true && statement.command_tag === "DELETE"
    && commit?.attempted === true && commit.ok === true && commit.command_tag === "COMMIT"
    && legacy.other_user_unaffected === true;
  const legacyStatus = legacyConfirmed
    ? RESULT.FAIL
    : legacyNotReproduced
      ? RESULT.PASS
      : legacyResults.length
        ? RESULT.INCONCLUSIVE
        : (!stepOutcome || stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE);
  findings.push(baselineFinding("CF-04", legacyStatus,
    "Legacy Auth deletion either completes or reports its failure with atomic data preservation and an unaffected second user.",
      legacyConfirmed
      ? "Auth deletion reproduced SQLSTATE 23514; rollback preserved the legacy account and Task fixture, and a second user was unaffected."
      : legacyNotReproduced
        ? "Auth deletion committed and the second user remained unchanged."
        : "Legacy Auth deletion evidence is incomplete or inconclusive.",
    legacy ? `status=${legacy.status}; statement_sqlstate=${statement?.sqlstate ?? "none"}; commit_sqlstate=${commit?.sqlstate ?? "none"}; statement_command_tag=${statement?.command_tag ?? "none"}; commit_command_tag=${commit?.command_tag ?? "none"}; atomicity=${legacy.atomicity_verified}; other_user_unaffected=${legacy.other_user_unaffected}` : "NOT OBSERVED"));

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

export function classifyPrototypeCorrectness(pocEvidence, stepOutcome, suite) {
  const parsed = parseJsonlEvidence(pocEvidence);
  const assertions = parsed.events.filter((item) => item.event === "assertion" && [RESULT.PASS, RESULT.FAIL].includes(item.status));
  const terminal = parseSuiteTerminalSummary(pocEvidence, suite);
  const summary = terminal.summary;
  const failed = assertions.filter((item) => item.status === RESULT.FAIL);
  const summaryStatus = summary?.candidate_prototype_status ?? summary?.candidate_status ?? summary?.status;
  if (failed.length || summaryStatus === RESULT.FAIL) return { status: RESULT.FAIL, assertions: assertions.length, failures: failed.length };
  if (!stepOutcome || stepOutcome === "skipped") return { status: RESULT.NOT_RUN, assertions: assertions.length, failures: 0 };
  if (!parsed.complete || !assertions.length || !terminal.complete || summaryStatus !== RESULT.PASS) {
    return { status: RESULT.INCONCLUSIVE, assertions: assertions.length, failures: 0 };
  }
  return { status: RESULT.PASS, assertions: assertions.length, failures: 0 };
}

export function classifyHarnessExecution({ runtimeOutcome, runtimeExitCode, summaryComplete, evidenceComplete, cleanupStatuses = [], verifiedExpectedFailure = false } = {}) {
  if (cleanupStatuses.includes(RESULT.FAIL)) return RESULT.FAIL;
  if (!summaryComplete || evidenceComplete === false) return runtimeOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE;
  if (runtimeOutcome === "skipped" || runtimeOutcome === undefined) return RESULT.NOT_RUN;
  if (runtimeExitCode !== undefined && runtimeExitCode !== null && Number(runtimeExitCode) !== 0) {
    return Number(runtimeExitCode) === 1 && runtimeOutcome === "failure" && verifiedExpectedFailure ? RESULT.PASS : RESULT.FAIL;
  }
  if (runtimeOutcome === "failure") return RESULT.INCONCLUSIVE;
  return runtimeOutcome === "success" ? RESULT.PASS : RESULT.INCONCLUSIVE;
}

export function verifiedConcurrencyBaselineExit({ evidence = "", log = "", exitCode, runtimeOutcome } = {}) {
  if (Number(exitCode) !== 1 || runtimeOutcome !== "failure" || !/# fail 3\b/.test(log)) return false;
  const parsed = parseJsonlEvidence(evidence);
  const scenario = parseScenarioEvidence(evidence, runtimeOutcome);
  if (!parsed.complete || !scenario.summaryComplete || scenario.scenarios.A1 !== RESULT.FAIL || scenario.scenarios.A2 !== RESULT.FAIL) return false;
  if (Object.entries(scenario.scenarios).some(([id, status]) => !["A1", "A2"].includes(id) && status !== RESULT.PASS)) return false;
  return ["A1", "A2"].every((id) => {
    const races = parsed.events.filter((item) => item.scenario === id && item.event === "race_outcomes");
    return races.length === 1 && [races[0].transaction_a_sqlstate, races[0].transaction_b_sqlstate].includes("40P01");
  });
}

export function verifiedPrototypeBaselineExit(pocEvidence, suite, exitCode, runtimeOutcome) {
  if (Number(exitCode) !== 1 || runtimeOutcome !== "failure") return false;
  const { summary, complete } = parseSuiteTerminalSummary(pocEvidence, suite);
  if (!complete || summary.baseline_invariant_status !== RESULT.FAIL
    || summary.candidate_prototype_status !== RESULT.PASS
    || summary.harness_execution_status !== RESULT.PASS
    || (summary.overall_status ?? summary.status) !== RESULT.FAIL
    || summary.runtime_complete !== true
    || (summary.cleanup_status !== RESULT.PASS && summary.scratch_cleanup_status !== RESULT.PASS)) return false;
  return Array.isArray(summary.baseline_findings)
    && summary.baseline_findings.some((item) => item.status === RESULT.FAIL);
}

export function verifiedLocalBaselineExit({ log = "", concurrencyEvidence = "", httpPoc = "", testExitCode, httpPocOutcome, httpPocExitCode, tests } = {}) {
  if (Number(testExitCode) !== 1 || tests !== "failure" || Number(httpPocExitCode) !== 1 || httpPocOutcome !== "failure") return false;
  const exit = parseLocalSuiteExitCodes(log, testExitCode);
  if (!exit.complete || !exit.consistent) return false;
  const pocExitRecords = String(log).match(/^POSTGREST POC EXIT CODE: (-?\d+)$/gm) ?? [];
  if (pocExitRecords.length !== 1 || Number(pocExitRecords[0].split(":")[1].trim()) !== Number(httpPocExitCode)) return false;
  const codes = exit.codes;
  return codes.pgTap === 0
    && codes.authAndConcurrency === 1
    && codes.postgrestRlsHttp === 0
    && codes.architecturePoc === Number(httpPocExitCode)
    && verifiedConcurrencyBaselineExit({ evidence: concurrencyEvidence, log, exitCode: codes.authAndConcurrency, runtimeOutcome: "failure" })
    && verifiedPrototypeBaselineExit(httpPoc, "architecture-poc-postgrest", codes.architecturePoc, "failure");
}

export function classifyDatabaseQualityGate({ baseline, prototype, harness, runtimeExitCodes = [], requiredEvidenceComplete = true } = {}) {
  if (runtimeExitCodes.some((code) => code !== undefined && code !== null && Number(code) !== 0)) return RESULT.FAIL;
  if (baseline === RESULT.FAIL || prototype === RESULT.FAIL || harness === RESULT.FAIL) return RESULT.FAIL;
  if (!requiredEvidenceComplete || baseline === RESULT.INCONCLUSIVE || prototype === RESULT.INCONCLUSIVE || harness === RESULT.INCONCLUSIVE) return RESULT.FAIL;
  if ([baseline, prototype, harness].some((value) => value === RESULT.NOT_RUN || value === undefined)) return RESULT.NOT_RUN;
  return RESULT.PASS;
}

export function evaluateRequiredEvidenceManifest(runtime, results = {}) {
  const required = REQUIRED_EVIDENCE_MANIFEST[runtime];
  if (!required) throw new Error(`Unknown evidence runtime '${runtime}'.`);
  const items = required.map((id) => ({ id, status: results[id] ?? RESULT.INCONCLUSIVE }));
  const missing = items.filter((item) => !Object.hasOwn(results, item.id)).map((item) => item.id);
  return { runtime, status: items.every((item) => item.status === RESULT.PASS) && missing.length === 0 ? RESULT.PASS : RESULT.FAIL, items, missing };
}

export function classifyGlobalDatabaseQualityGate({ manifests = {}, runtimeGates = {}, baseline, prototype, harness, runtimeExitCodes = [] } = {}) {
  const native = manifests.native;
  const supabase = manifests.supabase;
  if (!native || !supabase || native.status !== RESULT.PASS || supabase.status !== RESULT.PASS) return RESULT.FAIL;
  if (runtimeGates.native !== RESULT.PASS || runtimeGates.supabase !== RESULT.PASS) return RESULT.FAIL;
  return classifyDatabaseQualityGate({ baseline, prototype, harness, runtimeExitCodes, requiredEvidenceComplete: true });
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
  return verifyContextCleanupMapping(events).complete;
}

export function verifyContextCleanupMapping(events, requiredScenarios = SCENARIO_IDS) {
  const errors = [];
  const opened = events.filter((item) => item.event === "context_open");
  const cleanups = events.filter((item) => item.event === "cleanup_complete");
  const opensById = new Map();
  const cleanupsById = new Map();
  for (const item of opened) {
    if (typeof item.context_id !== "string" || !item.context_id) {
      errors.push(`opening without context_id in ${item.scenario ?? "unknown scenario"}`);
      continue;
    }
    opensById.set(item.context_id, [...(opensById.get(item.context_id) ?? []), item]);
  }
  for (const item of cleanups) {
    if (typeof item.context_id !== "string" || !item.context_id) {
      errors.push(`cleanup without context_id in ${item.scenario ?? "unknown scenario"}`);
      continue;
    }
    cleanupsById.set(item.context_id, [...(cleanupsById.get(item.context_id) ?? []), item]);
  }
  for (const [contextId, contextOpenings] of opensById) {
    if (contextOpenings.length !== 1) errors.push(`context ${contextId} opened ${contextOpenings.length} times`);
    const contextCleanups = cleanupsById.get(contextId) ?? [];
    if (contextCleanups.length === 0) errors.push(`context ${contextId} has no cleanup`);
    if (contextCleanups.length > 1) errors.push(`context ${contextId} has ${contextCleanups.length} cleanups`);
    if (contextCleanups.some((item) => item.scenario !== contextOpenings[0]?.scenario)) errors.push(`context ${contextId} cleanup scenario does not match its opening`);
    if (contextCleanups.some((item) => item.status !== RESULT.PASS || item.inventory_verified !== true || item.connections_closed !== true)) {
      errors.push(`context ${contextId} cleanup did not verify inventory and connection closure`);
    }
  }
  for (const contextId of cleanupsById.keys()) {
    if (!opensById.has(contextId)) errors.push(`unexpected cleanup for context ${contextId}`);
  }
  for (const scenario of requiredScenarios) {
    if (!opened.some((item) => item.scenario === scenario)) errors.push(`scenario ${scenario} has no context opening`);
  }
  return { complete: errors.length === 0, errors, opened: opened.length, cleanups: cleanups.length };
}

function prototypeHarnessStatus(pocEvidence, stepOutcome, suite) {
  if (!stepOutcome || stepOutcome === "skipped") return RESULT.NOT_RUN;
  const { summary, complete } = parseSuiteTerminalSummary(pocEvidence, suite);
  if (!complete) return RESULT.INCONCLUSIVE;
  if (summary.harness_execution_status === RESULT.FAIL || summary.cleanup_status === RESULT.FAIL || summary.scratch_cleanup_status === RESULT.FAIL) return RESULT.FAIL;
  return summary.harness_execution_status === RESULT.PASS && summary.runtime_complete === true
    && (summary.cleanup_status === RESULT.PASS || summary.scratch_cleanup_status === RESULT.PASS)
    ? RESULT.PASS
    : RESULT.INCONCLUSIVE;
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
  const prototype = classifyPrototypeCorrectness(pocEvidence, architecturePocOutcome, "architecture-poc-native");
  const prototypeHarness = prototypeHarnessStatus(pocEvidence, architecturePocOutcome, "architecture-poc-native");
  const architectureExitVerified = stepOutcome === "skipped" || architecturePocOutcome === "skipped"
    || (architecturePocOutcome === "success" && Number(architecturePocExitCode) === 0)
    || verifiedPrototypeBaselineExit(pocEvidence, "architecture-poc-native", architecturePocExitCode, architecturePocOutcome);
  const cleanupOutcome = stepResult(cleanup);
  const cleanupStatus = runtime?.remaining === "0" && cleanupOutcome === RESULT.PASS
    ? RESULT.PASS
    : cleanupOutcome === RESULT.FAIL || cleanupOutcome === RESULT.NOT_RUN
      ? cleanupOutcome
      : RESULT.INCONCLUSIVE;
  const evidenceComplete = details.complete && scenarios.summaryComplete && legacyAuthEvidenceComplete && scenarioCleanupComplete
    && scenarios.subscenarioComplete
    && scenarioExecution !== RESULT.INCONCLUSIVE
    && (architecturePocOutcome === "skipped" || prototypeHarness === RESULT.PASS || prototypeHarness === RESULT.FAIL);
  const harness = classifyHarnessExecution({
    runtimeOutcome: stepOutcome,
    runtimeExitCode: runtime?.exitCode,
    summaryComplete: scenarios.summaryComplete,
    evidenceComplete,
    verifiedExpectedFailure: verifiedConcurrencyBaselineExit({ evidence: runtime?.evidence ?? "", log, exitCode: runtime?.exitCode, runtimeOutcome: stepOutcome }),
    cleanupStatuses: [
      cleanupStatus,
      stepResult(failureInjection),
      legacyCleanup?.status ?? (stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE),
      ...(stepOutcome === "skipped" ? [] : scenarioCleanups.map((item) => item.status)),
      scenarioExecution === RESULT.FAIL ? RESULT.FAIL : RESULT.PASS,
      prototypeHarness,
      architectureExitVerified ? RESULT.PASS : (architecturePocOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.FAIL),
    ],
  });
  const runtimeExitCodes = [runtime?.exitCode, architecturePocExitCode];
  const nativeManifest = evaluateRequiredEvidenceManifest("native", {
    native_invariants: combineEvidenceStatuses([
      sqlResult,
      baselineStatusFor(baseline, "DB-02/CF-01"),
      baselineStatusFor(baseline, "DB-03/CF-02 A1"),
      baselineStatusFor(baseline, "DB-03/CF-02 A2"),
    ]),
    rr_cycle: baselineStatusFor(baseline, "DB-01/CF-03"),
    legacy_auth_deletion: baselineStatusFor(baseline, "CF-04"),
  });
  const databaseGate = classifyDatabaseQualityGate({ baseline: baseline.status, prototype: prototype.status, harness, runtimeExitCodes, requiredEvidenceComplete: evidenceComplete });
  return [
    "# PostgreSQL 17 native CI evidence",
    "",
    `- Commit: ${commit ?? "NOT OBSERVED"}`,
    `- Runtime: ${runtime?.identity ?? "NOT OBSERVED"}`,
    `- Native migration inventory observed: ${runtime?.migrations ?? "NOT OBSERVED"}`,
    `- Native fresh/legacy/concurrency step outcome: ${stepResult(stepOutcome)}`,
    `- Native PostgreSQL SQL assertions reported by runtime: ${assertions} (${sqlResult})`,
    `- Native runtime required-evidence manifest: ${manifestLine(nativeManifest)}`,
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
  const auth = parseAuthFixtureEvidence(runtime?.log ?? "", tests);
  const suiteExitCodes = parseLocalSuiteExitCodes(runtime?.log ?? "", testExitCode);
  const scenarios = parseScenarioEvidence(runtime?.evidence ?? "", tests);
  const details = parseConcurrencyDetails(runtime?.evidence ?? "");
  const httpDetail = http.coverage.length
    ? http.coverage.join(" | ")
    : http.result === RESULT.NOT_RUN
      ? RESULT.NOT_RUN
      : "INCONCLUSIVE (coverage summary not emitted by runtime)";
  const baseline = classifyBaselineInvariants({ concurrency: runtime?.evidence ?? "", httpPoc, stepOutcome: tests });
  const prototype = classifyPrototypeCorrectness(httpPoc, httpPocOutcome, "architecture-poc-postgrest");
  const prototypeHarness = prototypeHarnessStatus(httpPoc, httpPocOutcome, "architecture-poc-postgrest");
  const prototypeExitVerified = tests === "skipped" || httpPocOutcome === "skipped"
    || (httpPocOutcome === "success" && Number(httpPocExitCode) === 0)
    || verifiedPrototypeBaselineExit(httpPoc, "architecture-poc-postgrest", httpPocExitCode, httpPocOutcome);
  const runtimeEvents = parseJsonlEvidence(runtime?.evidence ?? "").events;
  const scenarioCleanups = runtimeEvents.filter((item) => SCENARIO_IDS.includes(item.scenario) && item.event === "cleanup_complete");
  const scenarioCleanupComplete = scenarioCleanupEvidenceComplete(runtimeEvents, tests);
  const scenarioExecution = scenarioHarnessStatus(scenarios);
  const cleanup = http.cleanup.startsWith("PASS") ? RESULT.PASS : http.cleanup === "NOT OBSERVED" ? RESULT.INCONCLUSIVE : RESULT.FAIL;
  const evidenceComplete = details.complete && scenarios.summaryComplete && scenarioCleanupComplete
    && scenarios.subscenarioComplete
    && pgTap.result === RESULT.PASS
    && http.result === RESULT.PASS
    && auth.complete
    && suiteExitCodes.complete
    && suiteExitCodes.consistent
    && scenarioExecution !== RESULT.INCONCLUSIVE
    && (httpPocOutcome === "skipped" || prototypeHarness === RESULT.PASS || prototypeHarness === RESULT.FAIL);
  const harness = classifyHarnessExecution({
    runtimeOutcome: tests,
    runtimeExitCode: testExitCode,
    summaryComplete: scenarios.summaryComplete,
    evidenceComplete,
    verifiedExpectedFailure: verifiedLocalBaselineExit({
      log: runtime?.log ?? "",
      concurrencyEvidence: runtime?.evidence ?? "",
      httpPoc,
      testExitCode,
      httpPocOutcome,
      httpPocExitCode,
      tests,
    }),
    cleanupStatuses: [
      cleanup,
      stepResult(stop),
      ...(tests === "skipped" ? [] : scenarioCleanups.map((item) => item.status)),
      scenarioExecution === RESULT.FAIL ? RESULT.FAIL : RESULT.PASS,
      prototypeHarness,
      prototypeExitVerified ? RESULT.PASS : (httpPocOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.FAIL),
    ],
  });
  const supabaseManifest = evaluateRequiredEvidenceManifest("supabase", {
    http_rls: http.result,
    auth: auth.status,
    local_invariants: combineEvidenceStatuses([
      pgTap.result,
      baselineStatusFor(baseline, "DB-02/CF-01"),
      baselineStatusFor(baseline, "DB-03/CF-02 A1"),
      baselineStatusFor(baseline, "DB-03/CF-02 A2"),
    ]),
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
    `- Local Auth fixture cleanup inventory: ${auth.status}`,
    `- Local individual suite exit code inventory: ${suiteExitCodes.complete && suiteExitCodes.consistent ? RESULT.PASS : RESULT.INCONCLUSIVE}`,
    `- Supabase runtime required-evidence manifest: ${manifestLine(supabaseManifest)}`,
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
