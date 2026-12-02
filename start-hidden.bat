@echo off
setlocal
cd /d "%~dp0"

if not exist "logs" mkdir "logs"
set "DS_HIDDEN=1"
set "DS_LOG=%~dp0logs\web.log"

echo [%date% %time%] hidden start >> "%DS_LOG%"
call "%~dp0start-windows.bat" >> "%DS_LOG%" 2>&1
