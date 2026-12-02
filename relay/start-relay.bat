@echo off
cd /d "%~dp0"
echo Starting DaFeiYu Relay...
node src/server.mjs
if not "%DS_HIDDEN%"=="1" pause
