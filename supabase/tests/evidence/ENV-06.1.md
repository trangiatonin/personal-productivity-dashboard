# ENV-06.1 evidence

## Baseline and scope

- Git root verified before edits: `D:/Project/Vibe-Coding/personal-productivity-dashboard`.
- Initial branch/HEAD: `main` / `2a5a4c01ddc90bf217a5ac851fa15729bdfa30ad` (expected baseline).
- Implementation branch: `feature/env-06.1-test-harness`, based on `2a5a4c01ddc90bf217a5ac851fa15729bdfa30ad`; no merge to `main`.
- No application source or migration SQL changed. Supabase config uses dedicated local test project ID `personal-productivity-dashboard-test`; seed is disabled because `supabase/seed.sql` does not exist.

## Finding resolution

| Area | Resolution | Evidence/status |
| --- | --- | --- |
| CI-01 | Cross-platform Node runner; `psql` resolved through `PATH`; ordered migration discovery; isolated fresh/legacy databases; checked command exits and owned-only cleanup. | Implemented; native runtime NOT RUN (no `psql` on PATH or `PPD_PG_URL`). |
| CI-02 | pgTAP receives only `collection-integrity.test.sql`; uses standard `SELECT * FROM no_plan();`; native shim implements matching `no_plan()` shape. | 101 SQL assertion calls retained. Native shim and real pgTAP are labeled separately. |
| CI-03/05 | Numeric loopback URL, exact database name/mode, live server address/version/port checks; Auth additionally requires local test project, API port, and explicit opt-in. | Invalid endpoint/database tests pass; no hosted target/key is accepted. |
| CI-04 | CLI 3.5.0 validation uses test-only env placeholders with `--resolve-env`; local seed disabled. | `valid=true`, `complete=true`, `unknown_values=0`, no errors/warnings. |
| CI-07 | Static test discovers all migrations, rejects malformed/duplicate inventory, preserves security checks. | 61 static assertions; all 3 current migrations inventoried. |

## Commands and results

| Command | Exit | Result/log |
| --- | ---: | --- |
| `npm ci` | 1 | PowerShell blocked `npm.ps1` by execution policy. |
| `npm.cmd ci` | 0 | Added 23 packages; 0 vulnerabilities. Repeated after edits, exit 0. |
| `npm.cmd run test:js` | 0 | 8 tests pass, 0 fail. |
| `npm.cmd run test:schema:static` | 0 | `61 static schema assertions; 3 migrations; 101 pgTAP assertions retained`. |
| `npm.cmd run test:db:safety` | 0 | 6 tests pass, 0 fail; 35 assertion calls across guard/cleanup test files. Includes invalid API/DB, URL-option, version/port, failure-stop, and pre-existing DB preservation. |
| `npm.cmd run check:syntax` | 0 | `33/33` JavaScript files pass `node --check`. |
| `npm.cmd run validate:supabase-config` | 0 | Supabase CLI `3.5.0`; JSON report valid/complete, zero unresolved env values. |
| PowerShell parser on `run-native-postgres.ps1` | 0 | `0 syntax errors`. |
| `git diff --check` | 0 | No whitespace errors; Git printed LF/CRLF normalization notices. |
| Native runner with `PPD_PG_URL=postgresql://postgres@192.0.2.4:5432/postgres` | 1 (expected) | Refused before connection: literal loopback required; wrapper check passed. |
| `npm.cmd run test:db:native` | 1 | Preflight refused before connection because `PPD_PG_URL` is unset; `psql` is absent from `PATH`. |
| `npm.cmd run test:db` | 1 | Local Supabase status failed before tests started. A local stack start was attempted; its database container could not bind host port `54322` because the port was already allocated. The CLI stopped its partial test-project startup; no test-project containers remained. No existing container was stopped. |
| Secret-pattern scan of staged files | 0 matches | No private keys, GitHub/AWS tokens, JWTs, xox tokens, or password-bearing PostgreSQL URLs found. No evidence artifacts or migration SQL staged. |

## NOT RUN / coverage gaps

- Native PostgreSQL migration runtime, 101 native-shim SQL assertions, 15 legacy SQL guard branches, and live database cleanup: **NOT RUN**. `psql` is absent from `PATH` and `PPD_PG_URL` is unset. Runner failure/ownership behavior was exercised with 3 database-free core tests; no claim of live cleanup is made.
- Real pgTAP, local Auth, and live concurrency tests: **NOT RUN** because the local Supabase test stack could not start while host port `54322` was occupied. A1/A2 have no runtime result; they are **NOT RUN**, not reported as PASS, FAIL, or INCONCLUSIVE.
- Ubuntu 24.04 / Node 24 and Linux pgTAP runtime: **NOT RUN - hand off to ENV-06.2**. This host ran Windows PowerShell and Node `v26.14.0`.

Evidence covers static behavior and guards; it does not establish successful live PostgreSQL execution. Verdict: **CONDITIONAL** pending ENV-06.2 Linux/pgTAP and available PostgreSQL 17 runtime evidence.
