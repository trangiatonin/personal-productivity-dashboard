$ErrorActionPreference = 'Stop'

# Backward-compatible Windows entry point. The cross-platform runner lives in Node.js.
& node (Join-Path $PSScriptRoot 'run-native-postgres.mjs') @args
$runnerExitCode = $LASTEXITCODE
if ($runnerExitCode -ne 0) {
  exit $runnerExitCode
}
