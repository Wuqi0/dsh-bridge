# Portable installer for dsh-bridge Antigravity plugin (Windows PowerShell)
param(
    [switch]$SkipTest
)

$ErrorActionPreference = "Stop"

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Error "Node.js not found in PATH. Please install Node.js 22+ first."
    exit 1
}

$nodeVer = (& node -v).Trim()
if ($nodeVer -match '^v(\d+)\.') {
    $major = [int]$Matches[1]
    if ($major -lt 22) {
        Write-Error "Node.js $nodeVer detected, but Node.js 22+ is required (for built-in WebSocket)."
        exit 1
    }
}
Write-Host "[1/3] Node.js check passed: $nodeVer"

$srcDir = (Resolve-Path $PSScriptRoot).Path
$pluginsRoot = Join-Path $env:USERPROFILE ".gemini\config\plugins"
$dstDir = Join-Path $pluginsRoot "dsh-bridge"

New-Item -ItemType Directory -Force -Path $pluginsRoot | Out-Null

if ($srcDir.TrimEnd('\') -ieq $dstDir.TrimEnd('\')) {
    Write-Host "[2/3] Already located in target plugin directory: $dstDir"
} else {
    New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
    Copy-Item -Recurse -Force (Join-Path $srcDir "*") $dstDir
    Write-Host "[2/3] Installed dsh-bridge to: $dstDir"
}

if (-not $SkipTest) {
    Write-Host "[3/3] Running read-only DSH bridge self-test (0 model tokens)..."
    & node (Join-Path $dstDir "scripts\test-readonly.mjs")
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Plugin installed, but self-test failed. Make sure DSH Desktop is running and try again."
        exit $LASTEXITCODE
    }
} else {
    Write-Host "[3/3] Skipped self-test (-SkipTest)."
}

Write-Host ""
Write-Host "Done! Open Antigravity -> Plugins and confirm 'DSH Agent Bridge' is enabled."
