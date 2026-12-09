# Run every test/*.test.mjs serially and report a single result.
#
#   pwsh -File test/all.ps1
#
# A few files need extra environment switches for the real-device / real-download
# cases (FORGE_E2E, FORGE_FILES_E2E, ...); without them those cases SKIP and the
# suite still passes. Any failing file makes this script exit non-zero.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $root 'node_modules\dsh-android-forge-core'))) {
  Write-Host 'Workspace links are missing. Run `npm install --no-package-lock` in the repository root first.' -ForegroundColor Yellow
  exit 1
}
$failed = @()
$files = Get-ChildItem -Path $PSScriptRoot -Filter '*.test.mjs' | Sort-Object Name
if ($files.Count -eq 0) {
  Write-Host 'No test files found.' -ForegroundColor Yellow
  exit 1
}
foreach ($file in $files) {
  Write-Host "===== $($file.Name)"
  & node $file.FullName
  if ($LASTEXITCODE -ne 0) { $failed += $file.Name }
}
Write-Host ''
if ($failed.Count -gt 0) {
  Write-Host "FAILED $($failed.Count) / $($files.Count): $($failed -join ', ')" -ForegroundColor Red
  exit 1
}
Write-Host "ALL TEST FILES PASSED ($($files.Count) files)" -ForegroundColor Green
exit 0

