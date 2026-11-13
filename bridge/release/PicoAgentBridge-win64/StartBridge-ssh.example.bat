@echo off
setlocal
cd /d "%~dp0"

rem Edit these three values, then double-click this file.
rem 1) SSH target, for example me@192.168.1.20
set "SSH_TARGET=me@192.168.1.20"
rem 2) SSH private key path; for password login set PICO_SSH_PASSWORD and remove --ssh-key below
set "SSH_KEY=%USERPROFILE%\.ssh\id_ed25519"
rem 3) Remote DSH launch URL (contains ?token=...), copied from the remote PC
set "DSH_TOKEN=http://127.0.0.1:10039/?token=REPLACE_ME"

PicoAgentBridge.exe --mode live --sources dsh --host 0.0.0.0 --port 8765 ^
  --ssh "%SSH_TARGET%" --ssh-key "%SSH_KEY%" --dsh-token "%DSH_TOKEN%"

pause
