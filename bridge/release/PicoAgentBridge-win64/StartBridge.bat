@echo off
chcp 65001 >nul
title PICO Agent Bridge (live)
echo ============================================
echo  PICO Agent Bridge - live mode
echo  DSH + Claude Code (read-only) + Codex (writable)
echo ============================================
echo.
echo  1. Keep this window open while using the headset.
echo  2. Windows Firewall may ask for access - allow it. The 4-digit pair code is shown below.
echo  3. The headset app: "Connect" -^> auto-discover this PC -^> enter the 4-digit pair code above.
echo.
"%~dp0PicoAgentBridge.exe" --mode live --sources dsh,claude,codex --host 0.0.0.0 --port 8765 --token dev-token
echo.
echo Bridge stopped.
pause

