# ENV-06.5 — CI & Test Harness Hardening

## Baseline and tested commit

- Repository: `D:\Project\Vibe-Coding\personal-productivity-dashboard`
- Branch: `feature/env-06.1-test-harness`
- Verified baseline HEAD and expected HEAD: `38f5cc84aa22dc26ec16676054f58b3532eda0ae`
- Working tree at baseline: clean
- Implementation commit evaluated by the recorded runs: `a3531b20976d71bc85d0b6c7dd526b6f1162f92f` (`test: harden CI and database harness`)
- ENV-06.1 historical evidence was left unchanged. No application source or migration SQL was changed.

## Finding resolution

| Finding | Resolution |
| --- | --- |
| F01 | Both workflows push on `main` and `feature/env-06.1-test-harness`, target PRs to `main`, retain `workflow_dispatch`, read-only contents permission, and required test steps. |
| F02 | Each rejected wrong-owner INSERT uses a unique fixture ID; `service_role` queries by that ID without an owner filter and verifies zero rows. |
| F03 | `verifyPostgresIdentity` now requires mode, host, port, and database. Native runner passes `native-postgres`; regression cases cover missing mode and port mismatch. |
| F04 | ENV-06.1 evidence is untouched; this file records ENV-06.5 baseline, commands, observed runtime results, and tested commit. |
| F05 | External actions are pinned to verified upstream release commits: [checkout v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1) `3d3c42e5aac5ba805825da76410c181273ba90b1`, [setup-node v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0) `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`, [upload-artifact v6.0.0](https://github.com/actions/upload-artifact/releases/tag/v6.0.0) `b7c566a772e6b6bfb58ed0dc250532a479d7789f`. Tags were checked in each official `actions/*` repository. |
| F06 | Auth IDs enter the per-run cleanup registry immediately after successful creation. Login-failure injection and registry-scoped cleanup tests pass; runtime cleanup errors are emitted and counted. |
| F07 | HTTP checks exercise A→B and B→A on all six collections for SELECT, UPDATE, DELETE, wrong-owner INSERT, and ownership change; service-role postconditions verify rows and business fields. |
| F08 | CI evidence parses runtime logs and scenario JSONL. Missing evidence becomes `NOT RUN` or `INCONCLUSIVE`; suite and scenario failures remain `FAIL`. Regression tests cover missing logs and partial-suite failure. |
| F09 | Pre-GRANT database ACLs are verified. HTTP 404 is recorded as cache/unexposed ambiguity, not proof of denial. After GRANT and reload notification, an authenticated owner HTTP 200 confirms the schema cache before remaining HTTP checks. `auto_expose_new_tables=false` remains enabled; RLS is enabled on the fixture table. |

## Commands and observed results

| Command | Exit | Runtime result |
| --- | ---: | --- |
| `npm ci` | 0 | 23 packages installed; 0 vulnerabilities. |
| `npm run test:js` | 0 | 8 tests passed. |
| `npm run test:db:safety` | 0 | 11 tests passed, including Auth cleanup and evidence-generation regressions. |
| `npm run test:schema:static` | 0 | 61 static assertions; 3 migrations inventoried; 101 pgTAP assertions retained. |
| `npm run check:syntax` | 0 | 38/38 JavaScript files passed. |
| `npm run validate:supabase-config` | 0 | Config valid; no remotes. |
| `git diff --check` | 0 | No whitespace errors. |
| `actionlint` 1.7.12 | 0 | Both workflow files passed; official release archive checksum verified before running. |
| `npm run test:db` | 1 | Real pgTAP: 101/101 PASS. Auth deletion test: PASS. A1/A2: FAIL on reproduced SQLSTATE `40P01`; B1–B3: PASS. HTTP suite: 486 assertions, PASS. |

The local Supabase project already using ports 54321/54322 was left running. The isolated test project used loopback ports 54331/54332 for this run; its temporary config and port guard edits were restored byte-for-byte, and its stack was stopped.

### Local Supabase runtime evidence

- PostgreSQL 17.0.12 (`server_version_num=170012`); 3 checkout migrations applied in timestamp order.
- Real pgTAP: `Files=1, Tests=101`; `Result: PASS`.
- Auth deletion: selected user's six collections were removed; the other user's collections were preserved.
- Concurrency: A1 and A2 reproduced `40P01` and failed; B1, B2, and B3 passed.
- HTTP: 486 observed assertions; result PASS. Status counts: `200=153`, `201=14`, `400=12`, `401=25`, `403=13`, `404=4`, `406=2`, `409=4`.
- HTTP cleanup: 2 fixture Auth users created, 2 deleted, 0 deletion failures; fixture table dropped; test stack stopped.
- New-table checks: pre-GRANT 404s were marked ambiguous; database ACL checks passed before and after GRANT; authenticated owner HTTP 200 confirmed schema-cache reload; post-GRANT RLS checks passed.
- Auth creation/login failure-injection and current-run cleanup registry tests: PASS.

## GitHub Actions runtime

- CI Fast: [run 49967392638](https://github.com/trangiatonin/personal-productivity-dashboard/actions/runs/49967392638) — PASS; all five required checks completed successfully.
- CI Database Runtime: [run 49967392582](https://github.com/trangiatonin/personal-productivity-dashboard/actions/runs/49967392582) — FAIL because A1/A2 reproduced `40P01` in both database jobs. This is the required failure behavior; neither scenario was skipped.
- Native PostgreSQL 17: 101 native SQL assertions; fresh collection suite and legacy-upgrade assertions exited 0; A1/A2 FAIL, B1–B3 PASS. Failure-injection cleanup removed both owned scratch databases; post-run inventory was zero.
- Supabase local: fresh stack, migrations, real pgTAP, Auth deletion, concurrency, HTTP suite, stack shutdown, evidence generation, and artifact upload all ran. The test step failed only on A1/A2; pgTAP and HTTP results above were observed PASS.
- Credentials, remote databases, and cloud database secrets were not used in local testing or written to evidence.

## Remaining blocker

A1 and A2 continue to reproduce the advisory-lock/target-row-lock inversion deadlock (`40P01`) on PostgreSQL native and Supabase local. The database CI remains red so this regression is visible; application source and migration SQL were out of scope and unchanged.

**Verdict: CONDITIONAL.** Harness acceptance checks completed; the required database gate correctly remains red on the unresolved A1/A2 runtime defect.
