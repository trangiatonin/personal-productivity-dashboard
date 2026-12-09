# Local Supabase database

The first schema migration remains unchanged. `20261208000001_harden_collection_integrity.sql` is the upgrade-safe integrity migration. Because the current checkout cannot prove whether the untracked `00001` was applied to a persistent database, `20261208000002_serialize_task_cycles_and_freeze_identity.sql` carries the trigger corrections forward for databases that already recorded `00001`. Keep migration timestamps and history; do not rewrite the original migration. Apply all migrations to a new local database in timestamp order. Nothing here links to or updates a hosted Supabase project.

## Requirements

- Node.js 20 or later and npm
- Docker Desktop with the WSL 2 backend on Windows
- A reboot after enabling WSL 2 or Virtual Machine Platform, if Windows requests it

The Supabase CLI is a project dev dependency. From the repository root, start only the database, Auth, API gateway, and PostgREST services needed for these tests:

```powershell
npx.cmd supabase start -x studio,realtime,storage-api,imgproxy,postgres-meta,edge-runtime,logflare,vector,mailpit,supavisor
```

Apply migrations to the local database in order:

```powershell
npx.cmd supabase db reset
```

`db reset` resets the local Supabase database and reapplies the migrations. Keep local test data out of that database before running it. The commands above use the local project only; do not add `--remote`.

To stop the local stack and keep its local database volume:

```powershell
npx.cmd supabase stop
```

## Tests

Run the repeatable database tests against the local stack:

```powershell
$status = npx.cmd supabase status -o env | ConvertFrom-StringData
$env:SUPABASE_URL = $status.API_URL.Trim('"')
$env:SUPABASE_SERVICE_ROLE_KEY = $status.SERVICE_ROLE_KEY.Trim('"')
$env:SUPABASE_DB_URL = $status.DB_URL.Trim('"')
npm.cmd run test:db
```

The CLI status values stay in the current PowerShell process; do not paste them into source files or logs. The test command runs the SQL pgTAP suite, concurrent transaction tests, and an Auth Admin API account deletion test. The concurrency tests require two independent PostgreSQL connections. The Auth test uses a local-only service-role key and never stores it in the repository.

## Portable PostgreSQL fallback

If Docker Desktop cannot start, use the official PostgreSQL 18.7 installation. The EDB “Windows x64 binaries” ZIP contains client binaries but omits `share\postgres.bki`, so it cannot initialize a server cluster on its own. Set `PPD_PG_BIN` to the installed `bin` directory and initialize a UTF-8, loopback-only test instance once:

```powershell
$env:PPD_PG_BIN = 'C:\Program Files\PostgreSQL\18\bin'
$env:PPD_PG_PORT = '55433'
$pgData = "$env:LOCALAPPDATA\Programs\PPD-PostgreSQL-18.7\data-native-utf8"
New-Item -ItemType Directory -Path $pgData
& "$env:PPD_PG_BIN\initdb.exe" -D $pgData -U postgres --auth-local=trust --auth-host=trust --no-instructions --locale=C --encoding=UTF8
& "$env:PPD_PG_BIN\pg_ctl.exe" -D $pgData -l "$env:LOCALAPPDATA\Programs\PPD-PostgreSQL-18.7\postgres-native-utf8.log" -o "-h 127.0.0.1 -p 55433" start
npm.cmd run test:db:native
```

The runner creates a uniquely named local test database for each run and retains it for inspection; it does not drop databases or data. Stop the instance when finished:

```powershell
& "$env:PPD_PG_BIN\pg_ctl.exe" -D "$env:LOCALAPPDATA\Programs\PPD-PostgreSQL-18.7\data-native-utf8" stop
```

This fallback executes both a fresh migration path and an upgrade path that inserts legacy rows after `00000` and before `00001`, then runs RLS/trigger/concurrency SQL on real PostgreSQL. Its local `auth.uid()` shim simulates JWT claims for policy tests; it does not provide Supabase Auth, PostgREST, or the Auth Admin API, so those integration checks still require Docker Desktop.

The existing browser-independent application tests remain:

```powershell
node --test tests/*.test.js
node supabase/tests/schema-static-test.mjs
git diff --check
```

## Integrity rules

- Notes can link only to a task, goal, or project owned by the same authenticated user. The validation trigger is `SECURITY INVOKER`; it checks the caller before reading the target, takes the per-reference advisory lock before the target row lock, and serializes note creation against target deletion. Missing and cross-user targets return the same SQLSTATE and message.
- Task dependency changes take a transaction-scoped advisory lock per user in a `BEFORE ROW` trigger. An `AFTER STATEMENT` transition-table check scans the graph after all rows in a multi-row INSERT or UPDATE are visible. A separate CHECK constraint rejects self-parenting. Concurrent cycle-forming transactions for the same user serialize before changing rows.
- All six collections protect `user_id`, `id`, `id_is_number`, and `created_at` with the same immutable-field trigger. Business fields remain editable. RLS remains responsible for caller row ownership; trigger functions do not grant table access.
- Auth user deletion runs a restricted trigger cleanup for that user's notes, finance entries, tasks, goals, projects, and habits before `auth.users` cascades. Inter-collection foreign keys remain restrictive. The cleanup function is not executable by API roles directly.
- Numeric IDs must use the canonical JavaScript `Number.prototype.toString()` representation. This rejects `-0`, aliases such as `1.0`/`1e0`, overflow to infinity, and integer text that rounds to a different JavaScript number. String IDs remain byte-for-byte values after the existing nonblank rule.
- Note tags must be strings with non-whitespace content; empty arrays are allowed.
- The corrective migration prints a data-only legacy preflight count for noncanonical numeric IDs, invalid note tags, blank/untrimmed text, task cycles, and dangling note targets. It adds affected CHECK constraints `NOT VALID`, which still reject new invalid inserts/updates, then validates each constraint when existing rows allow it. Unvalidated constraints are reported as `NOT VALID`; they are not a data-cleanup queue and the migration does not rewrite IDs, tags, text, or links.
- Review legacy rows using the preflight categories and agree on an explicit, user-approved repair for each record. Numeric aliases such as `1.0` and `-0` require typed-ID collision checks before any manual change. Do not bulk-normalize IDs, remove tags, or delete/break task/note relations. Re-run the preflight and validate remaining constraints only after the owner confirms the remediation.
- Run `npm run test:db:native` against a loopback-only PostgreSQL 17+ instance to exercise both fresh and legacy-upgrade paths. The upgrade test verifies preservation of `1.0`, `-0`, empty tags, Unicode whitespace, a task cycle, and a dangling note; it also checks that invalid new rows are rejected and eligible checks validate. For cycle-focused tests, run `psql -v ON_ERROR_STOP=1 -f supabase/tests/collection-integrity.test.sql <local-db-url>` after applying migrations and the local auth shim. The native concurrency test uses independent connections; `npm run test:db:concurrency` is also available against `SUPABASE_DB_URL`.
- PostgreSQL `timestamptz` preserves at most six fractional digits. The application validator still accepts up to nine digits, so sub-microsecond precision is not preserved by the database and is not equivalent after a round trip. Calendar-only fields remain SQL `date`.
- Finance `categoryId` has no target collection in the approved schema and remains a typed nullable identifier without a fabricated FK. Habit nested objects remain JSONB because their detailed schema is unspecified.

RLS is enabled on all six tables. Authenticated users have table DML grants, with row access scoped by `auth.uid()`. Only the two pure validation helpers in the private schema are executable by authenticated users; they do not query user data. Service-role credentials must never be put in frontend code.
