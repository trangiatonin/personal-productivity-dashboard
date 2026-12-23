# Local Supabase database and tests

The migrations remain unchanged. The native runner applies every migration in timestamp order to separate, per-run scratch databases for the fresh and legacy-upgrade paths. It drops only databases that it created, including after a migration failure. Nothing in these instructions links to a hosted project or applies a remote migration.

## Supported environments

- Windows or Ubuntu 24.04
- Node.js 24 and npm
- PostgreSQL 17 for database runtime tests
- `psql` available by command name on `PATH`; no executable path is hardcoded

The native tests do not need Docker. The optional real Supabase Auth and pgTAP integration uses a dedicated local Supabase stack with `project_id` set to `personal-productivity-dashboard-test`, API port `54321`, and database port `54322`. The database name is `postgres` inside that isolated local stack. Never use `--remote` or hosted credentials.

## Install and non-database checks

From the repository root:

```sh
npm ci
npm run test:js
npm run test:schema:static
npm run test:db:safety
npm run check:syntax
npm run validate:supabase-config
```

Config validation runs the pinned Supabase CLI 3.5.0. It supplies non-secret test placeholders only inside the child process; values are not added to source or printed. Database seeds are disabled because this repository has no seed file or seed dependency.

## Native PostgreSQL runtime

Point `PPD_PG_URL` at the local administrative database named `postgres`. Use literal host loopback (`127.0.0.1` or `::1`), PostgreSQL 17, and a role allowed to create and drop databases. The runner also checks the server's reported address, database identity, version, and port. `localhost` and remote addresses are rejected.

PowerShell:

```powershell
$env:PPD_PG_URL = 'postgresql://postgres@127.0.0.1:5432/postgres'
npm.cmd run test:db:native
```

Bash:

```sh
export PPD_PG_URL='postgresql://postgres@127.0.0.1:5432/postgres'
npm run test:db:native
```

Supply a password through the environment URL only when the local server requires one. Runner output never includes the URL or password. It discovers every timestamped migration, creates two uniquely named scratch databases, fails immediately on a nonzero `psql` exit, and cleans up only those newly created databases. It runs the fresh migration suite, the legacy upgrade fixtures/assertions, and concurrency regressions.

To exercise the failure path deliberately, run `node supabase/tests/run-native-postgres.mjs --self-test-migration-failure`. This command is expected to exit nonzero after a deliberate SQL error and report cleanup of its scratch databases. The automated `native-postgres-runner-core.test.mjs` also checks fail-fast behavior, pre-existing database refusal, and cleanup ownership without requiring a server.

The native harness implements only the pgTAP calls used by the SQL suite (`no_plan`, `ok`, `is`, `lives_ok`, `throws_ok`, and `finish`). Its output is labeled as **native shim** evidence; it is not a real pgTAP run and does not provide Supabase Auth or PostgREST.

## Architecture proof of concept (Task 4.5-R2.1)

The architecture POC is kept outside the migration directory and does not change the migration chain. Its native runner applies the checkout migrations to one uniquely named scratch database, then creates generated-column, ordinary-shadow, legacy-data, and singleton-guard prototypes there. It drops only that database at the end. PostgreSQL 17 and the same local loopback safeguards are required.

```powershell
$env:PPD_PG_URL = 'postgresql://postgres@127.0.0.1:5432/postgres'
$env:PPD_POC_EVIDENCE_LOG = "$env:TEMP\architecture-poc-native.jsonl"
npm.cmd run test:db:poc:native
```

The real PostgREST check runs as part of `npm run test:db` after the local database identity and migration-history checks. It creates temporary public tables with random names, reloads the local PostgREST schema cache, tests real authenticated HTTP requests, then drops those tables and deletes its temporary Auth users. It does not run against a hosted Supabase project.

CI uploads JSONL runtime evidence containing command exit codes, SQLSTATEs, `pg_stat_activity`/`pg_locks` wait snapshots, observed HTTP schemas, final graph state, and cleanup checks. `architecture-poc-native.jsonl` is native PostgreSQL evidence; `architecture-poc-http.jsonl` is PostgREST evidence. A POC `FAIL` is preserved as a failure finding and does not trigger any data repair.

## Optional real Supabase Auth and pgTAP

Start the dedicated local stack only when these integrations are needed. Docker is required for this optional path, but not for the native runner:

```sh
npx supabase start -x studio,realtime,storage-api,imgproxy,postgres-meta,edge-runtime,logflare,vector,mailpit,supavisor
npx supabase db reset
npm run test:db
npx supabase stop
```

`test:db` reads local `supabase status --output env` into memory, does not print its service-role key, and verifies the API URL, database URL, explicit local-test opt-in, test project ID, database name, actual PostgreSQL address, and major version before tests start. The integration command uses no cloud credentials. Its SQL call passes exactly `supabase/tests/collection-integrity.test.sql` to `supabase test db`, so fixtures and the native shim are outside pgTAP discovery. This is the **real pgTAP** result. Auth and concurrency tests run only after that command succeeds.

The local Auth endpoint must be literal loopback on port `54321`; the database endpoint must be literal loopback on `54322` and database `postgres`. A local Supabase database may report its private container address; the guard accepts only a private IPv4 server address for the explicitly opted-in test project. Native PostgreSQL requires the actual server address to match its loopback endpoint. Concurrency output reports each A1/A2 scenario as `PASS`, `FAIL`, or `INCONCLUSIVE`; the summary fails on either `FAIL` or `INCONCLUSIVE` and must be retained as written.

## Migration and schema checks

`npm run test:schema:static` discovers all `.sql` migration files, validates timestamp naming and unique ordering, and reads every migration. A newly added migration is included automatically; malformed filenames or duplicate timestamps fail the test. The existing security checks cover ownership RLS, private helpers, Auth cleanup, note-link validation, and task-cycle locking. The pgTAP suite currently contains 101 assertion calls; a static inventory check fails if that count decreases.

## Integrity rules

- Notes can link only to a task, goal, or project owned by the same authenticated user. The validation trigger is `SECURITY INVOKER`; it checks the caller before reading the target, takes the per-reference advisory lock before the target row lock, and serializes note creation against target deletion. Missing and cross-user targets return the same SQLSTATE and message.
- Task dependency changes take a transaction-scoped advisory lock per user in a `BEFORE ROW` trigger. An `AFTER STATEMENT` transition-table check scans the graph after all rows in a multi-row INSERT or UPDATE are visible. A separate CHECK constraint rejects self-parenting. Concurrent cycle-forming transactions for the same user serialize before changing rows.
- All six collections protect `user_id`, `id`, `id_is_number`, and `created_at` with the same immutable-field trigger. Business fields remain editable. RLS remains responsible for caller row ownership; trigger functions do not grant table access.
- Auth user deletion runs a restricted trigger cleanup for that user's notes, finance entries, tasks, goals, projects, and habits before `auth.users` cascades. Inter-collection foreign keys remain restrictive. The cleanup function is not executable by API roles directly.
- Numeric IDs must use the canonical JavaScript `Number.prototype.toString()` representation. This rejects `-0`, aliases such as `1.0`/`1e0`, overflow to infinity, and integer text that rounds to a different JavaScript number. String IDs remain byte-for-byte values after the existing nonblank rule.
- Note tags must be strings with non-whitespace content; empty arrays are allowed.
- The corrective migration prints a data-only legacy preflight count for noncanonical numeric IDs, invalid note tags, blank/untrimmed text, task cycles, and dangling note targets. It adds affected CHECK constraints `NOT VALID`, which still reject new invalid inserts/updates, then validates each constraint when existing rows allow it. Unvalidated constraints are reported as `NOT VALID`; they are not a data-cleanup queue and the migration does not rewrite IDs, tags, text, or links.
- Review legacy rows using the preflight categories and agree on an explicit, user-approved repair for each record. Numeric aliases such as `1.0` and `-0` require typed-ID collision checks before any manual change. Do not bulk-normalize IDs, remove tags, or delete/break task/note relations. Re-run the preflight and validate remaining constraints only after the owner confirms the remediation.
- PostgreSQL `timestamptz` preserves at most six fractional digits. The application validator still accepts up to nine digits, so sub-microsecond precision is not preserved by the database and is not equivalent after a round trip. Calendar-only fields remain SQL `date`.
- Finance `categoryId` has no target collection in the approved schema and remains a typed nullable identifier without a fabricated FK. Habit nested objects remain JSONB because their detailed schema is unspecified.

RLS is enabled on all six tables. Authenticated users have table DML grants, with row access scoped by `auth.uid()`. Only the two pure validation helpers in the private schema are executable by authenticated users; they do not query user data. Service-role credentials must never be put in frontend code.
