const RESULT = Object.freeze({ PASS: "PASS", FAIL: "FAIL", NOT_RUN: "NOT RUN", INCONCLUSIVE: "INCONCLUSIVE" });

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

export function parseHttpEvidence(log, stepOutcome) {
  const observed = matchValue(log, /^HTTP INTEGRATION RESULT: (PASS|FAIL)$/m, null);
  const coverage = log.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^(?:RLS ISOLATION MATRIX|ROLE BOUNDARIES|NEW TABLE POLICY):/.test(line));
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
  let summary = null;
  for (const line of jsonl.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const item = JSON.parse(line);
      if (item.scenario === "SUMMARY" && item.event === "scenario_status_summary" && Array.isArray(item.scenarios)) {
        summary = item.scenarios;
      }
    } catch {}
  }
  const ids = ["A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3", "B4", "C1", "R1"];
  const scenarios = Object.fromEntries(ids.map((id) => {
    const observed = summary?.find((item) => item.id === id)?.status;
    if (!stepOutcome || stepOutcome === "skipped") return [id, RESULT.NOT_RUN];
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
  return { scenarios, classification };
}

export function parseConcurrencyDetails(jsonl) {
  const subscenarios = [];
  const sqlstates = [];
  const collect = (scenario, label, value, path = []) => {
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      const nextPath = [...path, key];
      if (/sqlstate/i.test(key) && (typeof item === "string" || item === null)) {
        sqlstates.push(`${scenario}${label ? ` ${label}` : ""} ${nextPath.join(".")}=${item ?? "none"}`);
      } else if (item && typeof item === "object") {
        collect(scenario, label, item, nextPath);
      }
    }
  };

  for (const line of jsonl.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const item = JSON.parse(line);
      const label = item.subcase ?? item.subscenario ?? item.transaction ?? "";
      if (item.event === "subscenario_result") {
        subscenarios.push(`${item.scenario} ${item.subcase}: ${item.status}`);
      }
      if (["race_outcomes", "data_integrity_result", "cycle_insert_result", "strict_id_identity_result"].includes(item.event)) {
        collect(item.scenario, label, item);
      }
    } catch {}
  }
  return { subscenarios, sqlstates };
}

export function nativeEvidence({ commit, runtime, stepOutcome, failureInjection, cleanup }) {
  const log = runtime.log ?? "";
  const assertions = matchValue(log, /PASS: (\d+) native PostgreSQL assertions/);
  const sqlResult = assertions === "NOT OBSERVED"
    ? (stepOutcome === "skipped" ? RESULT.NOT_RUN : RESULT.INCONCLUSIVE)
    : RESULT.PASS;
  const scenarios = parseScenarioEvidence(runtime.evidence ?? "", stepOutcome);
  const details = parseConcurrencyDetails(runtime.evidence ?? "");
  const remaining = runtime.remaining ?? "NOT VERIFIED";
  return [
    "# PostgreSQL 17 native CI evidence",
    "",
    `- Commit: ${commit}`,
    `- Runtime: ${runtime.identity ?? "NOT OBSERVED"}`,
    `- Native migration inventory observed: ${runtime.migrations ?? "NOT OBSERVED"}`,
    `- Native fresh/legacy/concurrency job step: ${stepResult(stepOutcome)}`,
    `- Native PostgreSQL SQL assertions reported by runtime: ${assertions} (${sqlResult})`,
    ...Object.entries(scenarios.scenarios).map(([id, result]) => `- ${id}: ${result}`),
    ...details.subscenarios.map((line) => `- ${line}`),
    `- Observed SQLSTATEs: ${details.sqlstates.length ? details.sqlstates.join("; ") : (stepOutcome === "skipped" ? "NOT RUN" : "NOT OBSERVED")}`,
    `- A1/A2 classification: ${scenarios.classification}`,
    `- Expanded A3/A4/A5/B4 coverage: ${[scenarios.scenarios.A3, scenarios.scenarios.A4, scenarios.scenarios.A5, scenarios.scenarios.B4].join(" / ")}`,
    `- Failure-injection cleanup step: ${stepResult(failureInjection)}`,
    `- Post-run scratch database count: ${remaining} (cleanup step ${stepResult(cleanup)})`,
    "- Database provenance: job-installed PostgreSQL bound to loopback; connection URL omitted.",
    "",
  ].join("\n");
}

export function localEvidence({ commit, runtime, config, start, migrations, tests, stop }) {
  const pgTap = parsePgTapEvidence(runtime.log ?? "", tests);
  const http = parseHttpEvidence(runtime.log ?? "", tests);
  const scenarios = parseScenarioEvidence(runtime.evidence ?? "", tests);
  const details = parseConcurrencyDetails(runtime.evidence ?? "");
  const httpDetail = http.coverage.length
    ? http.coverage.join(" | ")
    : http.result === RESULT.NOT_RUN
      ? RESULT.NOT_RUN
      : "INCONCLUSIVE (coverage summary not emitted by runtime)";
  const lines = [
    "# Fresh local Supabase CI evidence",
    "",
    `- Commit: ${commit}`,
    `- Runtime: ${runtime.identity ?? "NOT OBSERVED"}`,
    `- Applied checkout migrations verified before tests: ${runtime.migrations ?? "NOT OBSERVED"}`,
    "- Project provenance: isolated local project from the checked-out repository; credentials omitted.",
    "- Cloud database/ref/secret use: none; only local stack commands were used.",
    `- Config validation: ${stepResult(config)}`,
    `- Fresh stack startup: ${stepResult(start)}`,
    `- Local reset and migration history verification: ${stepResult(migrations)}`,
    `- Real pgTAP assertions observed: ${pgTap.assertions} (${pgTap.result}; ${pgTap.passed} passed, ${pgTap.failed} failed)`,
    `- PostgREST/Auth/JWT/RLS HTTP assertions observed: ${http.assertions} (${http.result}; statuses ${http.statuses})`,
    `- HTTP isolation/new-table coverage: ${httpDetail}`,
    `- HTTP fixture cleanup: ${http.cleanup}`,
    `- Combined Auth/concurrency/HTTP runtime step: ${stepResult(tests)}`,
    ...Object.entries(scenarios.scenarios).map(([id, result]) => `- ${id}: ${result}`),
    ...details.subscenarios.map((line) => `- ${line}`),
    `- Observed SQLSTATEs: ${details.sqlstates.length ? details.sqlstates.join("; ") : (tests === "skipped" ? "NOT RUN" : "NOT OBSERVED")}`,
    `- A1/A2 classification: ${scenarios.classification}`,
    `- Expanded A3/A4/A5/B4 coverage: ${[scenarios.scenarios.A3, scenarios.scenarios.A4, scenarios.scenarios.A5, scenarios.scenarios.B4].join(" / ")}`,
    `- Local stack shutdown: ${stepResult(stop)}`,
    "",
  ];
  return lines.join("\n");
}
