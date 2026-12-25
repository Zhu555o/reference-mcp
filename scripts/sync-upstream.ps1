#Requires -Version 5.1
<#
.SYNOPSIS
    Safely pulls upstream reference updates (git pull --ff-only), incrementally
    re-indexes the local SQLite cache, and runs the corpus drift doctor.

.DESCRIPTION
    Suitable for manual one-click updates or Windows Task Scheduler.
    Builds dist/ automatically if it has not been compiled yet.

.EXAMPLE
    .\scripts\sync-upstream.ps1
.EXAMPLE
    .\scripts\sync-upstream.ps1 -Json
.EXAMPLE
    .\scripts\sync-upstream.ps1 -ReferenceRoot "..\reference" -VerboseOutput
#>
[CmdletBinding()]
param(
    [string]$ReferenceRoot = "",
    [switch]$Json,
    [switch]$VerboseOutput,
    [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$EntryPoint = Join-Path $ProjectRoot "dist\index.js"

if (-not (Test-Path $EntryPoint)) {
    if ($SkipBuild) {
        Write-Error "Build output not found at '$EntryPoint' and -SkipBuild was specified."
        exit 1
    }
    Write-Host "[reference-mcp] Building dist/..." -ForegroundColor Cyan
    Push-Location $ProjectRoot
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) {
            exit $LASTEXITCODE
        }
    } finally {
        Pop-Location
    }
}

$NodeArgs = @($EntryPoint, "--sync-upstream", "--doctor")
if ($ReferenceRoot -ne "") {
    $NodeArgs += @("--reference-root", $ReferenceRoot)
}
if ($Json) {
    $NodeArgs += "--json"
}
if ($VerboseOutput) {
    $NodeArgs += "--verbose"
}

& node @NodeArgs
exit $LASTEXITCODE
