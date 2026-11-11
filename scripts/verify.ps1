# 本地验证：构建 → 安装 → 截图（需模拟器已启动、桥已运行）
$ErrorActionPreference = 'Stop'
$project = 'D:\工作区\pico-space-2026'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

Write-Host '== 1. 桥健康检查 =='
try {
    (Invoke-WebRequest -Uri 'http://127.0.0.1:8765/health' -TimeoutSec 5 -UseBasicParsing).Content
} catch {
    Write-Warning "桥不可用：$($_.Exception.Message)（App 将进入 Demo 模式）"
}

Write-Host '== 2. 构建 =='
Push-Location $project
try {
    .\gradlew.bat :app:assembleDebug --no-daemon --console=plain
    if ($LASTEXITCODE -ne 0) { throw "gradle build failed: $LASTEXITCODE" }

    Write-Host '== 3. 安装并启动 =='
    $apk = Join-Path $project 'app\build\outputs\apk\debug\app-debug.apk'
    pico-cli app install $apk --replace
    pico-cli app launch com.pico.spacedemo
    Start-Sleep -Seconds 12

    Write-Host '== 4. 截图 =='
    $shot = Join-Path $project "docs\screenshots\verify-$stamp.png"
    pico-cli capture screenshot -o $shot --replace
    Write-Host "screenshot: $shot"
} finally {
    Pop-Location
}
