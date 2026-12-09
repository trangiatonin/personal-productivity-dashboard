$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$pgBin = if ($env:PPD_PG_BIN) {
  $env:PPD_PG_BIN
} else {
  'C:\Program Files\PostgreSQL\18\bin'
}
$psql = Join-Path $pgBin 'psql.exe'
if (-not (Test-Path -LiteralPath $psql)) {
  throw "psql.exe not found at '$psql'. Set PPD_PG_BIN to the native PostgreSQL bin directory."
}

$hostAddress = '127.0.0.1'
$port = if ($env:PPD_PG_PORT) { $env:PPD_PG_PORT } else { '55433' }
$dbName = 'ppd451_' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$upgradeDbName = 'ppd452legacy_' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$previousDbUrl = $env:SUPABASE_DB_URL

function Invoke-LocalPsql {
  param(
    [Parameter(Mandatory = $true)][string]$Database,
    [string]$File,
    [string]$Command
  )
  $argsList = @('--no-psqlrc', '--set', 'ON_ERROR_STOP=1', '--host', $hostAddress, '--port', $port, '--username', 'postgres', '--dbname', $Database)
  if ($File) { $argsList += @('--file', $File) }
  if ($Command) { $argsList += @('--command', $Command) }
  & $psql @argsList
  if ($LASTEXITCODE -ne 0) { throw "psql failed with exit code $LASTEXITCODE against local database '$Database'." }
}

try {
  Invoke-LocalPsql -Database 'postgres' -Command 'select version();'
  Invoke-LocalPsql -Database 'postgres' -Command "create database $dbName;"
  Invoke-LocalPsql -Database 'postgres' -Command "create database $upgradeDbName;"

  Invoke-LocalPsql -Database $dbName -File (Join-Path $PSScriptRoot 'native-postgres-harness.sql')
  Invoke-LocalPsql -Database $dbName -File (Join-Path $repoRoot 'supabase\migrations\20261208000000_create_productivity_collections.sql')
  Invoke-LocalPsql -Database $dbName -File (Join-Path $repoRoot 'supabase\migrations\20261208000001_harden_collection_integrity.sql')
  Invoke-LocalPsql -Database $dbName -File (Join-Path $repoRoot 'supabase\migrations\20261208000002_serialize_task_cycles_and_freeze_identity.sql')
  Invoke-LocalPsql -Database $dbName -File (Join-Path $PSScriptRoot 'collection-integrity.test.sql')

  # Upgrade path starts at migration 00000 with intentionally accepted legacy rows.
  Invoke-LocalPsql -Database $upgradeDbName -File (Join-Path $PSScriptRoot 'native-postgres-harness.sql')
  Invoke-LocalPsql -Database $upgradeDbName -File (Join-Path $repoRoot 'supabase\migrations\20261208000000_create_productivity_collections.sql')
  Invoke-LocalPsql -Database $upgradeDbName -File (Join-Path $PSScriptRoot 'legacy-upgrade-fixtures.sql')
  Invoke-LocalPsql -Database $upgradeDbName -File (Join-Path $repoRoot 'supabase\migrations\20261208000001_harden_collection_integrity.sql')
  Invoke-LocalPsql -Database $upgradeDbName -File (Join-Path $repoRoot 'supabase\migrations\20261208000002_serialize_task_cycles_and_freeze_identity.sql')
  Invoke-LocalPsql -Database $upgradeDbName -File (Join-Path $PSScriptRoot 'legacy-upgrade-assertions.sql')

  $env:SUPABASE_DB_URL = "postgresql://postgres@${hostAddress}:${port}/${dbName}"
  Push-Location $repoRoot
  try {
    & node --test supabase/tests/concurrency.test.mjs
    if ($LASTEXITCODE -ne 0) { throw "Concurrency tests failed with exit code $LASTEXITCODE." }
  } finally {
    Pop-Location
  }

  Write-Output "PASS: native PostgreSQL migration, RLS/trigger SQL tests, and concurrency test."
  Write-Output "Retained isolated database for inspection: $dbName"
  Write-Output "Retained legacy-upgrade database for inspection: $upgradeDbName"
  Write-Output 'This runtime uses an auth.uid() test shim and does not test Supabase Auth or PostgREST.'
} finally {
  $env:SUPABASE_DB_URL = $previousDbUrl
}
