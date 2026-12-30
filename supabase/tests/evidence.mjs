import { NOTE_LINK_CASES } from "./note-link-contracts.mjs";
import { analyzeTaskGraph } from "./task-graph-oracle.mjs";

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
const COLLECTION_INVENTORY_KEYS = Object.freeze(["tasks", "habits", "goals", "notes", "finance", "projects"]);
const FIXTURE_INVENTORY_KEYS = Object.freeze(["auth_users", "tasks", "habits", "goals", "notes", "finance", "projects"]);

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

function isZeroCount(value) {
  return (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) && Number(value) === 0;
}

function hasExactZeroInventory(inventory, keys) {
  return inventory && typeof inventory === "object" && !Array.isArray(inventory)
    && keys.every((key) => Object.hasOwn(inventory, key) && isZeroCount(inventory[key]));
}

export function parseNodeTestReporterSummary(log) {
  const source = String(log ?? "");
  const records = new Map();
  const expression = /^\s*(?:ℹ\s+|#\s*)(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/gim;
  for (const match of source.matchAll(expression)) {
    const key = match[1].toLowerCase();
    records.set(key, [...(records.get(key) ?? []), Number(match[2])]);
  }
  const required = ["tests", "pass", "fail"];
  const unique = [...required, "cancelled", "skipped", "todo"].every((key) => (records.get(key)?.length ?? 0) <= 1)
    && required.every((key) => records.get(key)?.length === 1);
  const counts = Object.fromEntries(["tests", "pass", "fail", "cancelled", "skipped", "todo"].map((key) => [key, records.get(key)?.[0] ?? 0]));
  const accounted = counts.pass + counts.fail + counts.cancelled + counts.skipped + counts.todo;
  const complete = unique && Object.values(counts).every(Number.isInteger) && accounted === counts.tests;
  return { complete, counts, format: source.match(/^\s*ℹ\s+tests\s+\d+\s*$/m) ? "node-spec" : source.match(/^\s*#\s+tests\s+\d+\s*$/m) ? "tap" : "unknown" };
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

export function parseHttpEvidence(log, stepOutcome, suiteExitCode) {
  const source = String(log ?? "");
  const resultLines = source.match(/^HTTP INTEGRATION RESULT: (PASS|FAIL)$/gm) ?? [];
  const assertionLines = source.match(/^HTTP ASSERTIONS: (\d+)$/gm) ?? [];
  const statusLines = source.match(/^HTTP STATUS CODES: (.+)$/gm) ?? [];
  const cleanupLines = source.match(/^CLEANUP: (.+)$/gm) ?? [];
  const inventoryLines = source.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line.startsWith("HTTP FIXTURE INVENTORY AFTER:") || line.startsWith("AUTH FIXTURE INVENTORY AFTER: marker="));
  const coverage = source.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^(?:RLS ISOLATION MATRIX|ROLE BOUNDARIES|NEW TABLE POLICY|REFERENTIAL INTEGRITY|PRIVATE FUNCTIONS):/.test(line));
  const requiredCoverage = ["RLS ISOLATION MATRIX", "ROLE BOUNDARIES", "NEW TABLE POLICY", "REFERENTIAL INTEGRITY", "PRIVATE FUNCTIONS"];
  const coverageComplete = requiredCoverage.every((label) => coverage.filter((line) => line.startsWith(`${label}:`)).length === 1);
  const cleanup = cleanupLines.length === 1 ? cleanupLines[0].slice("CLEANUP:".length).trim() : "NOT OBSERVED";
  const cleanupMatch = cleanup.match(/^created_auth_users=(\d+) deleted_auth_users=(\d+) remaining_auth_users=(\d+) failed_auth_user_deletions=(\d+) fixture_table=(dropped|not-created)$/);
  const cleanupCounts = cleanupMatch ? cleanupMatch.slice(1, 5).map(Number) : [];
  const cleanupComplete = Boolean(cleanupMatch)
    && cleanupCounts[0] === cleanupCounts[1] + cleanupCounts[2]
    && cleanupCounts[2] === 0 && cleanupCounts[3] === 0;
  let fixtureInventory;
  if (inventoryLines.length === 1) {
    const line = inventoryLines[0];
    const legacyPayload = line.slice(line.indexOf(":") + 1).trim();
    if (legacyPayload.startsWith("marker=")) {
      const match = legacyPayload.match(/^marker=(\S+) marker_users=(\d+) rows=(\{.*\})$/);
      if (match) {
        try { fixtureInventory = { marker: match[1], marker_users: Number(match[2]), rows: JSON.parse(match[3]) }; } catch { fixtureInventory = undefined; }
      }
    } else {
      try { fixtureInventory = JSON.parse(legacyPayload); } catch { fixtureInventory = undefined; }
    }
  }
  const rows = fixtureInventory?.rows;
  const rowInventories = rows && typeof rows === "object" && !Array.isArray(rows) ? Object.values(rows) : [];
  const inventoryComplete = inventoryLines.length === 1
    && (inventoryLines[0].startsWith("HTTP FIXTURE INVENTORY AFTER:")
      ? fixtureInventory?.suite === "postgrest-rls-http"
      : fixtureInventory?.suite === undefined)
    && typeof fixtureInventory?.marker === "string" && fixtureInventory.marker.length > 0
    && fixtureInventory?.marker_users === 0
    && rowInventories.length === cleanupCounts[0]
    && rowInventories.every((row) => hasExactZeroInventory(row, COLLECTION_INVENTORY_KEYS));
  const assertions = assertionLines.length === 1 ? Number(assertionLines[0].split(":")[1].trim()) : NaN;
  const counts = statusLines.length === 1 ? statusLines[0].slice("HTTP STATUS CODES:".length).trim() : "";
  const statusEntries = counts && counts !== "none"
    ? counts.split(/\s+/).map((entry) => entry.match(/^(\d{3})=(\d+)$/)).filter(Boolean)
    : [];
  const statusCountsValid = counts !== "none" && statusEntries.length > 0
    && statusEntries.length === counts.split(/\s+/).length
    && new Set(statusEntries.map((entry) => entry[1])).size === statusEntries.length
    && statusEntries.every((entry) => Number(entry[1]) >= 100 && Number(entry[1]) <= 599 && Number(entry[2]) > 0);
  const summaryComplete = resultLines.length === 1 && assertionLines.length === 1 && Number.isInteger(assertions) && assertions > 0
    && statusLines.length === 1 && statusCountsValid
    && cleanupComplete && coverageComplete && inventoryComplete;
  const observed = resultLines.length === 1 ? resultLines[0].split(": ")[1] : null;
  const actualExit = suiteExitCode === undefined ? (stepOutcome === "success" ? 0 : undefined) : Number(suiteExitCode);
  const result = !stepOutcome || stepOutcome === "skipped"
    ? RESULT.NOT_RUN
    : observed === RESULT.FAIL || (actualExit !== undefined && actualExit !== 0)
      ? RESULT.FAIL
      : observed === RESULT.PASS && ((cleanupLines.length === 1 && !cleanupComplete)
        || (inventoryLines.length === 1 && !inventoryComplete))
        ? RESULT.FAIL
      : observed === RESULT.PASS && summaryComplete && actualExit === 0
        ? RESULT.PASS
        : RESULT.INCONCLUSIVE;
  return {
    assertions: Number.isInteger(assertions) ? String(assertions) : "NOT OBSERVED",
    statuses: counts || "NOT OBSERVED",
    result,
    coverage,
    cleanup,
    cleanupComplete,
    fixtureInventoryComplete: inventoryComplete,
    suiteExitCode: actualExit ?? null,
    complete: summaryComplete,
    summaryCount: resultLines.length,
  };
}

export function parsePgTapEvidence(log, stepOutcome, suiteExitCode) {
  const source = String(log ?? "");
  const assertionLines = source.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^(?:not )?ok\s+\d+(?:\s+-|\s|$)/.test(line));
  const summaryLines = source.match(/^Files=\d+,\s*Tests=\d+.*$/gm) ?? [];
  const resultLines = source.match(/^Result:\s*(PASS|FAIL)$/gm) ?? [];
  const summaryCount = summaryLines.length === 1 ? summaryLines[0].match(/Tests=(\d+)/)?.[1] ?? null : null;
  const passed = assertionLines.filter((line) => /^ok\s+\d+/.test(line)).length;
  const failed = assertionLines.filter((line) => /^not ok\s+\d+/.test(line)).length;
  const observed = resultLines.length === 1 ? resultLines[0].split(":")[1].trim() : null;
  const assertionCount = summaryCount === null ? NaN : Number(summaryCount);
  const hasDetailedAssertions = assertionLines.length > 0;
  const detailsAgree = !hasDetailedAssertions || (assertionCount === assertionLines.length && passed + failed === assertionLines.length);
  const complete = summaryLines.length === 1 && resultLines.length === 1 && Number.isInteger(assertionCount) && assertionCount > 0
    && detailsAgree && (observed !== RESULT.PASS || !hasDetailedAssertions || failed === 0);
  const actualExit = suiteExitCode === undefined ? (stepOutcome === "success" ? 0 : undefined) : Number(suiteExitCode);
  const result = failed > 0 || resultLines.includes("Result: FAIL")
    || (actualExit !== undefined && actualExit !== 0)
    ? RESULT.FAIL
    : observed === RESULT.PASS && complete && actualExit === 0
      ? RESULT.PASS
      : (!stepOutcome || stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE);
  return {
    assertions: Number.isInteger(assertionCount) ? String(assertionCount) : "NOT OBSERVED",
    passed: hasDetailedAssertions ? passed : (observed === RESULT.PASS && complete ? assertionCount : 0),
    failed,
    result: result === RESULT.PASS && failed > 0 ? RESULT.FAIL : result,
    complete,
    evidenceLevel: hasDetailedAssertions ? "individual_assertions_and_pg_prove_summary" : "pg_prove_suite_summary_only",
    suiteExitCode: actualExit ?? null,
    summaryCount: summaryLines.length,
    resultCount: resultLines.length,
  };
}

export function parseAuthFixtureEvidence(log, stepOutcome) {
  const lines = String(log ?? "").split(/\r?\n/).map((line) => line.replace(/^\s*#\s?/, "").trim())
    .filter((line) => line.startsWith("AUTH DELETION FIXTURE INVENTORY AFTER:")
      || line.startsWith("AUTH FIXTURE INVENTORY AFTER: {")
      || line.startsWith("AUTH FIXTURE INVENTORY AFTER: verification failed"));
  if (!stepOutcome || stepOutcome === "skipped") return { status: RESULT.NOT_RUN, complete: true, count: lines.length };
  if (lines.length !== 1) return { status: RESULT.INCONCLUSIVE, complete: false, count: lines.length };
  const separator = lines[0].indexOf(":");
  const raw = lines[0].slice(separator + 1).trim();
  let inventory;
  try { inventory = JSON.parse(raw); } catch { return { status: RESULT.INCONCLUSIVE, complete: false, count: lines.length }; }
  const collections = inventory.inventory?.collections;
  const legacyAuthShape = lines[0].startsWith("AUTH FIXTURE INVENTORY AFTER:") && inventory.suite === undefined
    && Array.isArray(inventory.deleted_ids) && Array.isArray(inventory.remaining_ids)
    && inventory.inventory && Object.hasOwn(inventory, "auth_marker_count");
  const hasSuiteIdentity = inventory.suite === "auth-deletion" || legacyAuthShape;
  const validDeleted = Array.isArray(inventory.deleted_ids)
    && new Set(inventory.deleted_ids).size === inventory.deleted_ids.length;
  const complete = hasSuiteIdentity && validDeleted
    && Array.isArray(inventory.remaining_ids)
    && Array.isArray(inventory.cleanup_failures)
    && inventory.remaining_ids.length === 0
    && inventory.cleanup_failures.length === 0
    && isZeroCount(inventory.inventory?.auth_users)
    && hasExactZeroInventory(collections, COLLECTION_INVENTORY_KEYS)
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
  const expectedAggregateExit = complete && keys.every((key) => codes[key] === 0) ? 0 : 1;
  const consistent = complete && Number.isInteger(Number(testExitCode)) && Number(testExitCode) === expectedAggregateExit;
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
  const subscenarioConsistent = Object.entries(SCENARIO_SUBSCENARIOS).every(([scenario, expected]) => {
    if (byId.get(scenario) !== RESULT.PASS) return true;
    return expected.every((subcase) => subscenarioResults.find((item) => item.scenario === scenario && item.subcase === subcase)?.status === RESULT.PASS);
  });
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
    && subscenarioConsistent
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

export function verifyScenarioReporterAgreement(log, scenarioEvidence, additionalPassingTests = 0) {
  const reporter = parseNodeTestReporterSummary(log);
  if (!scenarioEvidence?.summaryComplete || !Number.isInteger(additionalPassingTests) || additionalPassingTests < 0) {
    return { complete: false, reporter, expected: null };
  }
  const statuses = Object.values(scenarioEvidence.scenarios);
  const passingScenarios = statuses.filter((status) => status === RESULT.PASS).length;
  const failingScenarios = statuses.filter((status) => status === RESULT.FAIL).length;
  const inconclusiveScenarios = statuses.filter((status) => status === RESULT.INCONCLUSIVE).length;
  const aggregateFails = failingScenarios + inconclusiveScenarios > 0;
  const expected = {
    tests: SCENARIO_IDS.length + 1 + additionalPassingTests,
    pass: passingScenarios + (aggregateFails ? 0 : 1) + additionalPassingTests,
    fail: failingScenarios + (aggregateFails ? 1 : 0),
    skipped: inconclusiveScenarios,
    cancelled: 0,
    todo: 0,
  };
  return {
    complete: reporter.complete && Object.entries(expected).every(([key, value]) => reporter.counts[key] === value),
    reporter,
    expected,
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

function legacyCleanupResult(events, stepOutcome) {
  const records = events.filter((item) => item.scenario === "LEGACY_AUTH_DELETE" && item.event === "legacy_auth_delete_cleanup");
  if (stepOutcome === "skipped") return { status: RESULT.NOT_RUN, complete: true, record: undefined };
  if (records.length !== 1) return { status: RESULT.INCONCLUSIVE, complete: false, record: undefined };
  const record = records[0];
  const controlInventory = record.control_user_inventory_after;
  const failuresValid = record.failures === undefined || (Array.isArray(record.failures) && record.failures.length === 0);
  const connectionsValid = record.expected_connections === undefined && record.closed_connections === undefined
    ? true
    : Array.isArray(record.expected_connections) && Array.isArray(record.closed_connections)
      && record.connections_closed === true
      && new Set(record.expected_connections).size === record.expected_connections.length
      && new Set(record.closed_connections).size === record.closed_connections.length
      && record.expected_connections.length === record.closed_connections.length
      && record.expected_connections.every((identity) => record.closed_connections.includes(identity));
  const complete = record.status === RESULT.PASS && hasExactZeroInventory(controlInventory,
    ["auth.users", "public.tasks", "public.habits", "public.goals", "public.notes", "public.finance", "public.projects"])
    && failuresValid && connectionsValid;
  return { status: complete ? RESULT.PASS : record.status === RESULT.FAIL ? RESULT.FAIL : RESULT.INCONCLUSIVE, complete, record };
}

function transactionOutcome(race, side) {
  const statement = race[`transaction_${side}_statement`];
  const commandTag = race[`transaction_${side}_commit_command_tag`];
  const committed = race[`transaction_${side}_committed`];
  const sqlstate = race[`transaction_${side}_sqlstate`];
  const endSqlstate = race[`transaction_${side}_end_sqlstate`] ?? race[`transaction_${side}_end`]?.sqlstate ?? sqlstate;
  const statementOk = statement && typeof statement.ok === "boolean"
    ? statement.ok
    : sqlstate === null && commandTag === "COMMIT";
  const statementSqlstate = statement && Object.hasOwn(statement, "sqlstate") ? statement.sqlstate : sqlstate;
  return {
    statementOk,
    statementSqlstate,
    endSqlstate,
    commandTag,
    committed,
    endConsistent: ["COMMIT", "ROLLBACK"].includes(commandTag)
      && typeof committed === "boolean"
      && committed === (commandTag === "COMMIT"),
  };
}

function typedLinkMatches(actual, expected) {
  return actual && expected
    && actual.linked_entity_type === expected.linked_entity_type
    && actual.linked_entity_id === expected.linked_entity_id
    && typeof actual.linked_entity_id_is_number === "boolean"
    && actual.linked_entity_id_is_number === expected.linked_entity_id_is_number;
}

function classifyRaceRecord(race, scenario) {
  const a = transactionOutcome(race, "a");
  const b = transactionOutcome(race, "b");
  const state = race.final_state;
  const scheduleObserved = race.schedule_observation === "blocked"
    ? (race.schedule_classification === undefined || race.schedule_classification === "observed_blocking")
      && race.blocked_lock_state_observed !== false
    : race.schedule_observation === "completed"
      && race.schedule_classification === "fail_fast_rejection"
      && ["23503", "23514", "40001", "55P03"].includes(a.statementSqlstate ?? b.statementSqlstate);
  const exactlyOneWinner = a.endConsistent && b.endConsistent && a.committed !== b.committed;
  const noDangling = state && (state.dangling_note_count === 0 || state.dangling_note_count === "0");
  if (!scheduleObserved || !exactlyOneWinner || !noDangling) return { status: RESULT.INCONCLUSIVE, deadlock: false };

  const target = race.target_identity ?? { linked_entity_type: "tasks", id: "delete-target", id_is_number: false };
  const newLink = {
    linked_entity_type: target.linked_entity_type,
    linked_entity_id: target.id,
    linked_entity_id_is_number: target.id_is_number,
  };
  const aDeleteWins = a.committed && !b.committed && a.statementOk === true && b.statementOk === false
    && (Number(state.target_count) === 0)
    && Number(state.note_count) === (scenario === "A2" ? 1 : 0)
    && (scenario !== "A2" || (typedLinkMatches(state.note_state, race.original_link)
      && race.original_link_preserved === true));
  const aDeleteDidNotCommit = !a.committed && (a.statementOk === false || a.endSqlstate !== null)
  const bNoteWins = b.committed && aDeleteDidNotCommit && b.statementOk === true
    && Number(state.target_count) === 1 && Number(state.note_count) === 1
    && typedLinkMatches(state.note_state, newLink);
  const deadlockingSide = [a, b].find((outcome) => outcome.statementSqlstate === "40P01");
  if (deadlockingSide && deadlockingSide.commandTag === "ROLLBACK" && deadlockingSide.statementOk === false) {
    return { status: aDeleteWins || bNoteWins ? RESULT.FAIL : RESULT.INCONCLUSIVE, deadlock: aDeleteWins || bNoteWins };
  }
  if (aDeleteWins || bNoteWins) return { status: RESULT.PASS, deadlock: false };
  return { status: RESULT.INCONCLUSIVE, deadlock: false };
}

export function classifyBaselineInvariants({ runtime = "global", concurrency = "", nativePoc = "", httpPoc = "", legacyAuth = "", stepOutcome } = {}) {
  if (!["global", "native", "supabase"].includes(runtime)) throw new Error(`Unknown baseline runtime '${runtime}'.`);
  const concurrencyParsed = parseJsonlEvidence(concurrency);
  const nativeParsed = parseJsonlEvidence(nativePoc);
  const httpParsed = parseJsonlEvidence(httpPoc);
  const explicitLegacyParsed = parseJsonlEvidence(legacyAuth);
  const events = runtime === "native"
    ? [...concurrencyParsed.events, ...nativeParsed.events, ...explicitLegacyParsed.events]
    : runtime === "supabase"
      ? [...concurrencyParsed.events, ...httpParsed.events]
      : [...concurrencyParsed.events, ...nativeParsed.events, ...httpParsed.events, ...explicitLegacyParsed.events];
  const findings = [];
  const notApplicable = (id, rationale) => baselineFinding(id, "NOT APPLICABLE", rationale, "Evidence belongs to another runtime's acceptance scope.", "Out of runtime scope");
  const nullEvents = events.filter((item) => [
    "baseline_null_bypass_finding",
    "baseline_null_match_simple_bypass",
    "baseline_null_matrix_result",
  ].includes(item.event));
  const rawMatrixInvalidAccepted = (item) => Array.isArray(item.results)
    && item.results.some((result) => result?.expected === "rejected" && result?.actual === "accepted");
  const nullAccepted = nullEvents.some((item) => item.accepted === true || Number(item.accepted_invalid_count ?? 0) > 0
    || item.classification === RESULT.FAIL || rawMatrixInvalidAccepted(item));
  const matrixEvents = nullEvents.filter((item) => item.event === "baseline_null_matrix_result");
  const expectedNoteCases = new Map(NOTE_LINK_CASES.map((noteCase) => [noteCase.name, noteCase]));
  const matrixRecordComplete = (item) => {
    if (!(item.coverage_scope === "public.notes"
    && item.expected_case_count === 18
    && item.observed_case_count === 18
    && item.postconditions_verified === true
    && Array.isArray(item.results)
      && item.results.length === 18
      && item.results.every((result) => result.postcondition === true
        && ["accepted", "rejected"].includes(result.expected)
        && ["accepted", "rejected"].includes(result.actual)))) return false;
    const identities = item.results.map((result) => `${result.operation}\u0000${result.case}`);
    if (new Set(identities).size !== 18) return false;
    const expectedIdentities = new Set();
    for (const operation of ["INSERT", "UPDATE"]) {
      for (const noteCase of NOTE_LINK_CASES) expectedIdentities.add(`${operation}\u0000${noteCase.name}`);
    }
    if (identities.some((identity) => !expectedIdentities.has(identity))
      || expectedIdentities.size !== identities.length
      || !["INSERT", "UPDATE"].every((operation) => item.results.filter((result) => result.operation === operation).length === 9)) return false;
    for (const result of item.results) {
      const expectedCase = expectedNoteCases.get(result.case);
      if (!expectedCase || result.expected !== (expectedCase.valid ? "accepted" : "rejected")) return false;
      if (result.linked_entity_type !== expectedCase.type || result.linked_entity_id_is_number !== expectedCase.flag) return false;
      if (expectedCase.id === null && result.linked_entity_id !== null) return false;
      if (expectedCase.id !== null && (result.linked_entity_id === null || result.linked_entity_id === undefined)) return false;
    }
    const invalidAccepted = item.results.filter((result) => result.expected === "rejected" && result.actual === "accepted")
      .map((result) => `${result.operation}: ${result.case}`);
    return Number.isInteger(item.accepted_invalid_count)
      && item.accepted_invalid_count === invalidAccepted.length
      && Array.isArray(item.invalid_cases_accepted)
      && item.invalid_cases_accepted.length === invalidAccepted.length
      && item.invalid_cases_accepted.every((value, index) => value === invalidAccepted[index])
      && ["INSERT", "UPDATE"].every((operation) => item.results.some((result) => result.operation === operation
        && result.case === NOTE_LINK_CASES.at(-1).name && result.expected === "accepted" && result.actual === "accepted"));
  };
  const nullComplete = matrixEvents.length > 0 && matrixEvents.every(matrixRecordComplete);
  findings.push(nullEvents.length
    ? baselineFinding(BASELINE_FINDING_IDS[0], nullAccepted ? RESULT.FAIL : nullComplete ? RESULT.PASS : RESULT.INCONCLUSIVE,
      "Every malformed or dangling Note link is rejected and no rejected write persists.",
      nullAccepted ? "At least one invalid or dangling Note reference was accepted."
        : nullComplete ? "All eight NULL tuples plus numeric flag=true were observed for INSERT and UPDATE with persisted-state checks."
          : "The NULL/reference matrix or its persisted-state checks were incomplete.",
      `${nullEvents.length} NULL/reference event(s)`)
    : baselineFinding(BASELINE_FINDING_IDS[0], RESULT.INCONCLUSIVE, "Invalid Note references are rejected.", "Required NULL/reference evidence is missing."));

  const rr = runtime === "supabase" ? [] : nativeParsed.events.filter((item) => item.poc === "POC-03" && item.event === "race_result" && String(item.isolation).toLowerCase() === "repeatable read");
  const rrBaselineFinding = runtime !== "supabase" && nativeParsed.events.some((item) => item.event === "baseline_finding" && item.id === BASELINE_FINDING_IDS[1] && item.status === RESULT.FAIL);
  const rrGraphAssessments = rr.map((item) => {
    if (!Array.isArray(item.final_typed_graph) || !item.graph_oracle || !Array.isArray(item.graph_oracle.cycles)) {
      return { complete: false, hasCycle: false };
    }
    const actualGraph = analyzeTaskGraph(item.final_typed_graph);
    const oracle = item.graph_oracle;
    const sameCycles = JSON.stringify(actualGraph.cycles) === JSON.stringify(oracle.cycles);
    const oracleInternallyConsistent = typeof oracle.acyclic === "boolean"
      && Array.isArray(oracle.invalidRows) && Array.isArray(oracle.danglingParents)
      && oracle.acyclic === (oracle.cycles.length === 0 && oracle.invalidRows.length === 0)
      && typeof oracle.typedGraphValid === "boolean"
      && oracle.typedGraphValid === (oracle.cycles.length === 0 && oracle.invalidRows.length === 0 && oracle.danglingParents.length === 0);
    const complete = oracleInternallyConsistent
      && sameCycles
      && item.graph_has_cycle === (actualGraph.cycles.length > 0)
      && oracle.acyclic === actualGraph.acyclic
      && oracle.typedGraphValid === actualGraph.typedGraphValid;
    return { complete, hasCycle: actualGraph.cycles.length > 0 };
  });
  const rrCycleCommitted = rr.some((item, index) => (rrGraphAssessments[index]?.hasCycle
    || item.graph_has_cycle === true || (Array.isArray(item.graph_oracle?.cycles) && item.graph_oracle.cycles.length > 0))
    && item.transaction_a_commit_command_tag === "COMMIT"
    && item.transaction_b_commit_command_tag === "COMMIT")
    || rrBaselineFinding;
  const rrScheduleComplete = rr.length === 1 && rr.some((item, index) => ["COMMIT", "ROLLBACK"].includes(item.transaction_a_commit_command_tag)
    && ["COMMIT", "ROLLBACK"].includes(item.transaction_b_commit_command_tag)
    && rrGraphAssessments[index]?.complete);
  findings.push(runtime === "supabase" ? notApplicable(BASELINE_FINDING_IDS[1], "RR cycle evidence is native PostgreSQL-only.") : rr.length || rrBaselineFinding
    ? baselineFinding(BASELINE_FINDING_IDS[1], rrCycleCommitted ? RESULT.FAIL : rrScheduleComplete ? RESULT.PASS : RESULT.INCONCLUSIVE,
      "Concurrent REPEATABLE READ graph writes cannot both commit a cycle.",
      rrCycleCommitted ? "Both transactions returned COMMIT and the final typed graph contains a cycle."
        : rrScheduleComplete ? "The observed REPEATABLE READ schedule and independent typed graph result are complete; no committed cycle was found."
          : "The REPEATABLE READ transaction or independent graph evidence is incomplete.",
      rr.length ? `${rr.length} POC-03 result(s)` : "Prior explicit POC baseline finding event")
    : baselineFinding(BASELINE_FINDING_IDS[1], RESULT.INCONCLUSIVE, "REPEATABLE READ cycle evidence is required.", "POC-03 result is missing."));

  for (const id of ["A1", "A2"]) {
    const races = events.filter((item) => item.scenario === id && item.event === "race_outcomes");
    const classified = races.length === 1 ? classifyRaceRecord(races[0], id) : { status: RESULT.INCONCLUSIVE, deadlock: false };
    const status = classified.status;
    findings.push(baselineFinding(`${BASELINE_FINDING_IDS[2].replace(" A1", ` ${id}`)}`, status,
      "No Note-write/target-delete lock-order deadlock; one transaction commits, the other ends consistently, and the exact typed postcondition matches the winner.",
      classified.deadlock ? "A1/A2 reproduced SQLSTATE 40P01 with a verified transaction rollback and final state."
        : status === RESULT.PASS ? "The observed winner committed and the independent final typed referential state matches that winner."
          : "Race outcome, schedule, transaction-end, or winner-specific postcondition evidence is incomplete or contradictory.",
      races.length ? `${races.length} race outcome(s)` : "NOT OBSERVED"));
  }

  const legacyEvents = runtime === "supabase" ? [] : [...concurrencyParsed.events, ...nativeParsed.events, ...explicitLegacyParsed.events];
  const legacyResults = legacyEvents.filter((item) => item.scenario === "LEGACY_AUTH_DELETE" && item.event === "legacy_auth_delete_result");
  const legacyCleanups = legacyEvents.filter((item) => item.scenario === "LEGACY_AUTH_DELETE" && item.event === "legacy_auth_delete_cleanup");
  const legacy = legacyResults.length === 1 ? legacyResults[0] : undefined;
  const legacyCleanup = legacyCleanups.length === 1 ? legacyCleanups[0] : undefined;
  const statement = legacy?.deletion?.statement;
  const commit = legacy?.deletion?.commit;
  const controlInventoryComplete = hasExactZeroInventory(legacyCleanup?.control_user_inventory_after,
    ["auth.users", "public.tasks", "public.habits", "public.goals", "public.notes", "public.finance", "public.projects"]);
  const legacyConfirmed = legacyResults.length === 1 && legacyCleanups.length === 1
    && legacy?.status === "CONFIRMED"
    && statement?.attempted === true && statement.ok === false && statement.sqlstate === "23514"
    && legacy.rollback_command_tag === "ROLLBACK"
    && legacy.atomicity_verified === true && legacy.other_user_unaffected === true
    && legacyCleanup.status === RESULT.PASS && controlInventoryComplete;
  const legacyNotReproduced = legacyResults.length === 1 && legacyCleanups.length === 1
    && legacy?.status === "NOT_REPRODUCED"
    && statement?.attempted === true && statement.ok === true && statement.command_tag === "DELETE"
    && commit?.attempted === true && commit.ok === true && commit.command_tag === "COMMIT"
    && legacy.other_user_unaffected === true && legacyCleanup.status === RESULT.PASS && controlInventoryComplete;
  const legacyStatus = runtime === "supabase" ? "NOT APPLICABLE" : legacyConfirmed
    ? RESULT.FAIL
    : legacyNotReproduced
      ? RESULT.PASS
      : legacyResults.length || legacyCleanups.length
        ? RESULT.INCONCLUSIVE
        : (!stepOutcome || stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE);
  findings.push(runtime === "supabase" ? notApplicable("CF-04", "Legacy Auth deletion runs only in the native PostgreSQL scratch runtime.") : baselineFinding("CF-04", legacyStatus,
    "Legacy Auth deletion either completes or reports its failure with atomic data preservation and an unaffected second user.",
      legacyConfirmed
      ? "Auth deletion reproduced SQLSTATE 23514; rollback preserved the legacy account and Task fixture, and a second user was unaffected."
      : legacyNotReproduced
        ? "Auth deletion committed and the second user remained unchanged."
        : "Legacy Auth deletion evidence is incomplete or inconclusive.",
    legacy ? `status=${legacy.status}; statement_sqlstate=${statement?.sqlstate ?? "none"}; commit_sqlstate=${commit?.sqlstate ?? "none"}; statement_command_tag=${statement?.command_tag ?? "none"}; commit_command_tag=${commit?.command_tag ?? "none"}; atomicity=${legacy.atomicity_verified}; other_user_unaffected=${legacy.other_user_unaffected}` : "NOT OBSERVED"));

  const statuses = findings.filter((item) => item.status !== "NOT APPLICABLE").map((item) => item.status);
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
  const assertionEvents = parsed.events.filter((item) => item.event === "assertion");
  const verdicts = assertionEvents.map((item) => {
    const canonical = item.assertion_status;
    const legacy = item.status === RESULT.PASS || item.status === RESULT.FAIL ? item.status : undefined;
    return {
      id: item.assertion_id ?? item.label,
      verdict: canonical ?? legacy,
      conflict: canonical !== undefined && legacy !== undefined && canonical !== legacy,
    };
  });
  const verdictsKnown = verdicts.every((item) => [RESULT.PASS, RESULT.FAIL].includes(item.verdict) && typeof item.id === "string" && item.id.length > 0);
  const uniqueIdentities = verdicts.every((item) => item.id)
    && new Set(verdicts.map((item) => item.id)).size === verdicts.length;
  const conflictingVerdicts = verdicts.some((item) => item.conflict);
  const assertions = verdicts.filter((item) => [RESULT.PASS, RESULT.FAIL].includes(item.verdict));
  const failed = assertions.filter((item) => item.verdict === RESULT.FAIL);
  const terminal = parseSuiteTerminalSummary(pocEvidence, suite);
  const summary = terminal.summary;
  const summaryStatus = summary?.candidate_prototype_status ?? summary?.candidate_status ?? summary?.status;
  const summaryCount = Number(summary?.assertion_count ?? summary?.assertions
    ?? (summary?.pass_count !== undefined && summary?.fail_count !== undefined
      ? Number(summary.pass_count) + Number(summary.fail_count)
      : Number.NaN));
  const summaryFailCount = Number(summary?.assertion_fail_count ?? summary?.fail_count);
  const summaryPassCount = Number(summary?.assertion_pass_count ?? summary?.pass_count ?? summaryCount - summaryFailCount);
  const summaryMatches = Number.isInteger(summaryCount) && summaryCount === assertionEvents.length
    && Number.isInteger(summaryFailCount) && summaryFailCount === failed.length
    && Number.isInteger(summaryPassCount) && summaryPassCount === assertions.length - failed.length;
  const malformedVerdict = !verdictsKnown || !uniqueIdentities || conflictingVerdicts;
  if (failed.length || summaryStatus === RESULT.FAIL) return { status: RESULT.FAIL, assertions: assertionEvents.length, failures: failed.length, summaryMatches, malformedVerdict };
  if (!stepOutcome || stepOutcome === "skipped") return { status: RESULT.NOT_RUN, assertions: assertionEvents.length, failures: 0, summaryMatches, malformedVerdict };
  if (!parsed.complete || !assertionEvents.length || !terminal.complete || summaryStatus !== RESULT.PASS || !summaryMatches || malformedVerdict) {
    return { status: RESULT.INCONCLUSIVE, assertions: assertionEvents.length, failures: 0, summaryMatches, malformedVerdict };
  }
  return { status: RESULT.PASS, assertions: assertionEvents.length, failures: 0, summaryMatches: true, malformedVerdict: false };
}

export function classifyHarnessExecution({ runtimeOutcome, runtimeExitCode, summaryComplete, evidenceComplete, cleanupStatuses = [], verifiedExpectedFailure = false } = {}) {
  if (cleanupStatuses.includes(RESULT.FAIL)) return RESULT.FAIL;
  if (runtimeOutcome === "skipped" || runtimeOutcome === undefined) return RESULT.NOT_RUN;
  if (cleanupStatuses.some((status) => status !== RESULT.PASS)) return RESULT.INCONCLUSIVE;
  if (!summaryComplete || evidenceComplete === false) return RESULT.INCONCLUSIVE;
  if (runtimeExitCode !== undefined && runtimeExitCode !== null && Number(runtimeExitCode) !== 0) {
    return Number(runtimeExitCode) === 1 && runtimeOutcome === "failure" && verifiedExpectedFailure ? RESULT.PASS : RESULT.FAIL;
  }
  if (runtimeOutcome === "failure") return RESULT.INCONCLUSIVE;
  return runtimeOutcome === "success" ? RESULT.PASS : RESULT.INCONCLUSIVE;
}

export function verifiedConcurrencyBaselineExit({ evidence = "", log = "", exitCode, runtimeOutcome, additionalExpectedTests = 0 } = {}) {
  if (Number(exitCode) !== 1 || runtimeOutcome !== "failure" || !Number.isInteger(additionalExpectedTests) || additionalExpectedTests < 0) return false;
  const parsed = parseJsonlEvidence(evidence);
  const scenario = parseScenarioEvidence(evidence, runtimeOutcome);
  if (!parsed.complete || !scenario.summaryComplete) return false;
  const failedRaceIds = ["A1", "A2"].filter((id) => scenario.scenarios[id] === RESULT.FAIL);
  if (!failedRaceIds.length || ["A1", "A2"].some((id) => ![RESULT.PASS, RESULT.FAIL].includes(scenario.scenarios[id]))) return false;
  if (Object.entries(scenario.scenarios).some(([id, status]) => !["A1", "A2"].includes(id) && status !== RESULT.PASS)) return false;
  const raceEvidenceValid = ["A1", "A2"].every((id) => {
    const races = parsed.events.filter((item) => item.scenario === id && item.event === "race_outcomes");
    return races.length === 1 && classifyRaceRecord(races[0], id).status === scenario.scenarios[id]
      && (scenario.scenarios[id] !== RESULT.FAIL || classifyRaceRecord(races[0], id).deadlock);
  });
  if (!raceEvidenceValid) return false;
  const reporter = verifyScenarioReporterAgreement(log, scenario, additionalExpectedTests);
  return reporter.complete && reporter.expected.fail === failedRaceIds.length + 1;
}

export function verifiedPrototypeBaselineExit(pocEvidence, suite, exitCode, runtimeOutcome) {
  if (Number(exitCode) !== 1 || runtimeOutcome !== "failure") return false;
  const { summary, complete } = parseSuiteTerminalSummary(pocEvidence, suite);
  const parsed = parseJsonlEvidence(pocEvidence);
  if (!complete || summary.baseline_invariant_status !== RESULT.FAIL
    || summary.candidate_prototype_status !== RESULT.PASS
    || summary.harness_execution_status !== RESULT.PASS
    || (summary.overall_status ?? summary.status) !== RESULT.FAIL
    || summary.runtime_complete !== true
    || (summary.cleanup_status !== RESULT.PASS && summary.scratch_cleanup_status !== RESULT.PASS)) return false;
  const baselineFindings = [
    ...(Array.isArray(summary.baseline_findings) ? summary.baseline_findings : []),
    ...parsed.events.filter((item) => item.event === "baseline_finding"),
  ];
  return parsed.complete && baselineFindings.some((item) => typeof item.id === "string"
    && item.id.length > 0 && item.status === RESULT.FAIL
    && (typeof item.actual === "string" || Number(item.accepted_invalid_count) > 0));
}

export function verifiedLocalBaselineExit({ log = "", concurrencyEvidence = "", httpPoc = "", testExitCode, httpPocOutcome, httpPocExitCode, tests, suiteExitCodes } = {}) {
  if (Number(testExitCode) !== 1 || tests !== "failure" || Number(httpPocExitCode) !== 1 || httpPocOutcome !== "failure") return false;
  const exit = suiteExitCodes ?? parseLocalSuiteExitCodes(log, testExitCode);
  if (!exit.complete || !exit.consistent) return false;
  const pocExitRecords = String(log).match(/^POSTGREST POC EXIT CODE: (-?\d+)$/gm) ?? [];
  if (pocExitRecords.length !== 1 || Number(pocExitRecords[0].split(":")[1].trim()) !== Number(httpPocExitCode)) return false;
  const codes = exit.codes;
  const pgTap = parsePgTapEvidence(log, tests, codes.pgTap);
  const http = parseHttpEvidence(log, tests, codes.postgrestRlsHttp);
  const auth = parseAuthFixtureEvidence(log, tests);
  return codes.pgTap === 0
    && codes.authAndConcurrency === 1
    && codes.postgrestRlsHttp === 0
    && codes.architecturePoc === Number(httpPocExitCode)
    && pgTap.result === RESULT.PASS
    && http.result === RESULT.PASS
    && auth.status === RESULT.PASS
    && verifiedConcurrencyBaselineExit({ evidence: concurrencyEvidence, log, exitCode: codes.authAndConcurrency, runtimeOutcome: "failure", additionalExpectedTests: 1 })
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

export function classifyGlobalDatabaseQualityGate({ manifests = {}, runtimeGates = {}, jobConclusions = {} } = {}) {
  const native = manifests.native;
  const supabase = manifests.supabase;
  if (!native || !supabase || native.status !== RESULT.PASS || supabase.status !== RESULT.PASS) return RESULT.FAIL;
  if (runtimeGates.native !== RESULT.PASS || runtimeGates.supabase !== RESULT.PASS) return RESULT.FAIL;
  if (jobConclusions.native !== "success" || jobConclusions.supabase !== "success") return RESULT.FAIL;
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
    const opening = contextOpenings[0];
    for (const item of contextCleanups) {
      if (item.scenario !== opening?.scenario) errors.push(`context ${contextId} cleanup scenario does not match its opening`);
      if (opening?.subcase !== undefined && item.subcase !== opening.subcase) errors.push(`context ${contextId} cleanup subcase does not match its opening`);
      if (opening?.execution_id !== undefined && item.execution_id !== opening.execution_id) errors.push(`context ${contextId} cleanup execution identity does not match its opening`);
      if (item.status !== RESULT.PASS || item.inventory_verified !== true || item.inventory_clear !== true || item.connections_closed !== true) {
        errors.push(`context ${contextId} cleanup did not verify a clear inventory and connection closure`);
      }
      if (!hasExactZeroInventory(item.remaining_fixture_rows, FIXTURE_INVENTORY_KEYS)) {
        errors.push(`context ${contextId} cleanup inventory is incomplete or nonzero`);
      }
      if (!Array.isArray(item.failures) || item.failures.length !== 0) errors.push(`context ${contextId} cleanup failures are missing or nonempty`);
      const expectedConnections = opening?.expected_connections;
      const cleanupExpectedConnections = item.expected_connections;
      const closedConnections = item.closed_connections;
      const uniqueExpected = Array.isArray(expectedConnections) && expectedConnections.length > 0
        && expectedConnections.every((connection) => typeof connection === "string" && connection.length > 0)
        && new Set(expectedConnections).size === expectedConnections.length;
      const uniqueClosed = Array.isArray(closedConnections)
        && closedConnections.every((connection) => typeof connection === "string" && connection.length > 0)
        && new Set(closedConnections).size === closedConnections.length;
      const cleanupExpectedMatches = Array.isArray(cleanupExpectedConnections)
        && new Set(cleanupExpectedConnections).size === cleanupExpectedConnections.length
        && expectedConnections?.length === cleanupExpectedConnections.length
        && expectedConnections.every((connection) => cleanupExpectedConnections.includes(connection));
      const exactConnectionSet = uniqueExpected && uniqueClosed && cleanupExpectedMatches
        && expectedConnections.length === closedConnections.length
        && expectedConnections.every((connection) => closedConnections.includes(connection));
      if (!exactConnectionSet) errors.push(`context ${contextId} expected and closed connection identities do not match exactly`);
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
  const legacyResults = runtimeEvents.filter((item) => item.scenario === "LEGACY_AUTH_DELETE" && item.event === "legacy_auth_delete_result");
  const legacyCleanup = legacyCleanupResult(runtimeEvents, stepOutcome);
  const legacyAuthEvidenceComplete = stepOutcome === "skipped" || (legacyResults.length === 1 && legacyCleanup.complete);
  const scenarioCleanups = runtimeEvents.filter((item) => SCENARIO_IDS.includes(item.scenario) && item.event === "cleanup_complete");
  const cleanupMapping = stepOutcome === "skipped" ? null : verifyContextCleanupMapping(runtimeEvents);
  const scenarioCleanupComplete = scenarioCleanupEvidenceComplete(runtimeEvents, stepOutcome);
  const scenarioExecution = scenarioHarnessStatus(scenarios);
  const reporterAgreement = stepOutcome === "skipped"
    ? { complete: true, reporter: { format: "not-run" } }
    : verifyScenarioReporterAgreement(log, scenarios);
  const baseline = classifyBaselineInvariants({ runtime: "native", concurrency: runtime?.evidence ?? "", nativePoc: pocEvidence, stepOutcome });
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
    && reporterAgreement.complete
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
      legacyCleanup.status,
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
    `- Native Node test reporter: ${reporterAgreement.reporter.format} (${reporterAgreement.complete ? "PASS" : "INCONCLUSIVE"})`,
    `- Native candidate POC assertion evidence: ${prototype.assertions} assertions, ${prototype.failures} failed (${prototype.status})`,
    `- Native runtime required-evidence manifest: ${manifestLine(nativeManifest)}`,
    `- Concurrency fixture cleanup contexts: ${cleanupMapping ? `${cleanupMapping.opened}/${cleanupMapping.cleanups} ${scenarioCleanupComplete ? "PASS" : "FAIL"}` : "NOT RUN"}`,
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
  const suiteExitCodes = parseLocalSuiteExitCodes(runtime?.log ?? "", testExitCode);
  const pgTap = parsePgTapEvidence(runtime?.log ?? "", tests, suiteExitCodes.codes?.pgTap);
  const http = parseHttpEvidence(runtime?.log ?? "", tests, suiteExitCodes.codes?.postgrestRlsHttp);
  const auth = parseAuthFixtureEvidence(runtime?.log ?? "", tests);
  const scenarios = parseScenarioEvidence(runtime?.evidence ?? "", tests);
  const details = parseConcurrencyDetails(runtime?.evidence ?? "");
  const httpDetail = http.coverage.length
    ? http.coverage.join(" | ")
    : http.result === RESULT.NOT_RUN
      ? RESULT.NOT_RUN
      : "INCONCLUSIVE (coverage summary not emitted by runtime)";
  const baseline = classifyBaselineInvariants({ runtime: "supabase", concurrency: runtime?.evidence ?? "", httpPoc, stepOutcome: tests });
  const prototype = classifyPrototypeCorrectness(httpPoc, httpPocOutcome, "architecture-poc-postgrest");
  const prototypeHarness = prototypeHarnessStatus(httpPoc, httpPocOutcome, "architecture-poc-postgrest");
  const prototypeExitVerified = tests === "skipped" || httpPocOutcome === "skipped"
    || (httpPocOutcome === "success" && Number(httpPocExitCode) === 0)
    || verifiedPrototypeBaselineExit(httpPoc, "architecture-poc-postgrest", httpPocExitCode, httpPocOutcome);
  const runtimeEvents = parseJsonlEvidence(runtime?.evidence ?? "").events;
  const scenarioCleanups = runtimeEvents.filter((item) => SCENARIO_IDS.includes(item.scenario) && item.event === "cleanup_complete");
  const cleanupMapping = tests === "skipped" ? null : verifyContextCleanupMapping(runtimeEvents);
  const scenarioCleanupComplete = scenarioCleanupEvidenceComplete(runtimeEvents, tests);
  const scenarioExecution = scenarioHarnessStatus(scenarios);
  const reporterAgreement = tests === "skipped"
    ? { complete: true, reporter: { format: "not-run" } }
    : verifyScenarioReporterAgreement(runtime?.log ?? "", scenarios, auth.status === RESULT.PASS ? 1 : 0);
  const cleanup = http.cleanupComplete && http.fixtureInventoryComplete ? RESULT.PASS
    : http.cleanup === "NOT OBSERVED" ? RESULT.INCONCLUSIVE : RESULT.FAIL;
  const prerequisitesComplete = [config, start, migrations].every((outcome) => stepResult(outcome) === RESULT.PASS);
  const evidenceComplete = details.complete && scenarios.summaryComplete && scenarioCleanupComplete
    && scenarios.subscenarioComplete
    && pgTap.result === RESULT.PASS
    && http.result === RESULT.PASS
    && auth.complete
    && suiteExitCodes.complete
    && suiteExitCodes.consistent
    && prerequisitesComplete
    && reporterAgreement.complete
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
      suiteExitCodes,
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
    `- pgTAP evidence level: ${pgTap.evidenceLevel}`,
    `- PostgREST/Auth/JWT/RLS HTTP assertions observed: ${http.assertions} (${http.result}; statuses ${http.statuses})`,
    `- PostgREST/RLS HTTP suite exit code: ${http.suiteExitCode ?? "NOT OBSERVED"}`,
    `- HTTP isolation/new-table coverage: ${httpDetail}`,
    `- HTTP fixture cleanup: ${http.cleanup}`,
    `- HTTP fixture inventory: ${http.fixtureInventoryComplete ? "PASS" : "FAIL or INCONCLUSIVE"}`,
    `- Local Auth fixture cleanup inventory: ${auth.status}`,
    `- PostgREST candidate POC assertion evidence: ${prototype.assertions} assertions, ${prototype.failures} failed (${prototype.status})`,
    `- Local individual suite exit code inventory: ${suiteExitCodes.complete && suiteExitCodes.consistent ? RESULT.PASS : RESULT.INCONCLUSIVE}`,
    `- Local Node test reporter: ${reporterAgreement.reporter.format} (${reporterAgreement.complete ? "PASS" : "INCONCLUSIVE"})`,
    `- Supabase runtime required-evidence manifest: ${manifestLine(supabaseManifest)}`,
    `- Concurrency fixture cleanup contexts: ${cleanupMapping ? `${cleanupMapping.opened}/${cleanupMapping.cleanups} ${scenarioCleanupComplete ? "PASS" : "FAIL"}` : "NOT RUN"}`,
    `- Combined Auth/concurrency/HTTP runtime step outcome: ${stepResult(tests)} (exit ${testExitCode ?? "NOT OBSERVED"})`,
    `- PostgREST prototype outcome: ${stepResult(httpPocOutcome)} (exit ${httpPocExitCode ?? "NOT OBSERVED"})`,
    ...Object.entries(scenarios.scenarios).map(([id, result]) => `- ${id}: ${result}`),
    ...details.subscenarios.map((line) => `- ${line}`),
    `- Observed SQLSTATEs: ${details.sqlstates.length ? details.sqlstates.join("; ") : (tests === "skipped" ? "NOT RUN" : "NOT OBSERVED")}`,
    `- Transaction command tags: ${details.transactions.length ? details.transactions.join("; ") : "NOT OBSERVED"}`,
    `- A1/A2 classification: ${scenarios.classification}`,
    `- Legacy Auth deletion regression: ${baseline.findings.find((item) => item.id.startsWith("CF-04"))?.status ?? RESULT.INCONCLUSIVE}`,
    `- Local stack shutdown: ${stepResult(stop)}`,
    ...qualityGateLines({ baseline, prototype, harness, databaseGate, runtimeExitCodes: [testExitCode, httpPocExitCode] }),
    "",
  ];
  return lines.join("\n");
}
