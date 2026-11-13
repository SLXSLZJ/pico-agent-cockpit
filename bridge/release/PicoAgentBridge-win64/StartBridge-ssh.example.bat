@echo off
setlocal
cd /d "%~dp0"

rem Edit these two values, then double-click this file.
rem 1) SSH target, for example me@192.168.1.20
set "SSH_TARGET=me@192.168.1.20"
rem 2) SSH private key path; for password login set PICO_SSH_PASSWORD and remove --ssh-key below
set "SSH_KEY=%USERPROFILE%\.ssh\id_ed25519"

rem Managed mode: the bridge runs "dsh web --no-open" on the remote host
rem and reads its launch token automatically. If dsh is not on PATH, use:
rem   --ssh-command "/full/path/to/dsh web --no-open"
PicoAgentBridge.exe --mode live --sources dsh --host 0.0.0.0 --port 8765 ^
  --ssh "%SSH_TARGET%" --ssh-key "%SSH_KEY%" --ssh-start

pause
