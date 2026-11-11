@echo off
chcp 65001 >nul
title PICO Agent Bridge (demo)
echo ============================================
echo  PICO Agent Bridge - demo mode (no DSH needed)
echo ============================================
echo.
"%~dp0PicoAgentBridge.exe" --mode demo --host 0.0.0.0 --port 8765 --token dev-token
echo.
echo Bridge stopped.
pause
