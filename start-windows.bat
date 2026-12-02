@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo ============================================
echo   deeplink-web - Windows
echo ============================================

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 22+.
  pause
  exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do set NODEVER=%%v
echo Node: !NODEVER!

if not exist "web\node_modules" (
  echo [1/3] Installing frontend dependencies...
  where pnpm >nul 2>nul
  if errorlevel 1 (
    pushd web && npm install && popd
  ) else (
    pushd web && pnpm install && popd
  )
  if errorlevel 1 exit /b 1
) else (
  echo [1/3] Dependencies already installed.
)

if not exist "web\dist\index.html" (
  echo [2/3] Building frontend...
  pushd web && npm run build && popd
  if errorlevel 1 exit /b 1
) else (
  echo [2/3] Build found. Use --rebuild to force a fresh build.
)

if "%1"=="--rebuild" (
  echo Rebuilding...
  pushd web && npm run build && popd
  if errorlevel 1 exit /b 1
)

if "%START_RELAY%"=="1" (
  echo [3/3] Starting relay service on port 8443...
  if "%DS_HIDDEN%"=="1" (
    start "" /b "%~dp0relay\start-relay.bat"
  ) else (
    start "deeplink Relay" "%~dp0relay\start-relay.bat"
  )
) else (
  echo [3/3] Relay skipped ^(set START_RELAY=1 to enable^).
)

echo.
echo Open http://127.0.0.1:%WEB_PORT%/  ^(default port 8080^)
echo Press Ctrl+C to stop.
echo.
node server\server.mjs
if not "%DS_HIDDEN%"=="1" pause
