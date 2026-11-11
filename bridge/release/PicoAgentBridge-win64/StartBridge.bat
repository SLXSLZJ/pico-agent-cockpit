@echo off
chcp 65001 >nul
title PICO Agent Bridge (live)
echo ============================================
echo  PICO Agent Bridge - live mode
echo  DSH + Claude Code + Codex read-only sources
echo ============================================
echo.
echo  1. Keep this window open while using the headset.
echo  2. Windows Firewall may ask for access - allow it.
echo  3. The headset app needs: PC LAN IP / port 8765 / token dev-token.
echo.
"%~dp0PicoAgentBridge.exe" --mode live --sources dsh,claude,codex --host 0.0.0.0 --port 8765 --token dev-token
echo.
echo Bridge stopped.
pause
