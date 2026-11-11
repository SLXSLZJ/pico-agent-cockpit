# Build the Windows x64 single-file bridge executable (Node SEA).
#
# Usage:  powershell -ExecutionPolicy Bypass -File build-exe.ps1
# Output: dist/PicoAgentBridge.exe  (+ dist/bridge.cjs, dist/bridge.blob)
#
# Requires: Node 22+ (this repo tested with Node 24), network for the first
# `npm install --no-save esbuild postject`.
param(
    [string]$NodeExe = (Get-Command node).Source
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Host '== 1/5 install build tools (esbuild + postject) =='
npm install --no-save esbuild postject | Out-Host

Write-Host '== 2/5 bundle bridge into one CommonJS file =='
New-Item -ItemType Directory -Force dist | Out-Null
npx esbuild src/index.js --bundle --platform=node --format=cjs --target=node24 `
    --outfile=dist/bridge.cjs --external:bufferutil --external:utf-8-validate | Out-Host

Write-Host '== 3/5 create SEA config + blob =='
@'
{
  "main": "dist/bridge.cjs",
  "output": "dist/bridge.blob",
  "disableExperimentalSEAWarning": true
}
'@ | Set-Content -Path dist/sea-config.json -Encoding UTF8
node --experimental-sea-config dist/sea-config.json | Out-Host

Write-Host '== 4/5 copy node.exe and inject blob =='
Copy-Item $NodeExe dist/PicoAgentBridge.exe -Force
npx postject dist/PicoAgentBridge.exe NODE_SEA_BLOB dist/bridge.blob `
    --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 | Out-Host

Write-Host '== 5/5 smoke test (self-test) =='
& dist/PicoAgentBridge.exe --self-test
if ($LASTEXITCODE -ne 0) { throw "self-test failed with exit code $LASTEXITCODE" }

Write-Host ''
Write-Host "OK: $root\dist\PicoAgentBridge.exe"
Write-Host 'Release folder: bridge/release/PicoAgentBridge-win64 (copy exe + bat + README, then zip)'
