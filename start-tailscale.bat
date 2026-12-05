@echo off
setlocal enabledelayedexpansion
set PORT=3001
set HOST=127.0.0.1

echo ========================================================
echo  Vacancy Radar India - Private Tailscale Self-Host
echo ========================================================
echo  Local Bind: http://127.0.0.1:%PORT% (Private to this PC)
echo.

set "TS_CMD="
where tailscale >nul 2>&1 && set "TS_CMD=tailscale"
if "%TS_CMD%"=="" if exist "C:\Program Files\Tailscale\tailscale.exe" set "TS_CMD=C:\Program Files\Tailscale\tailscale.exe"

if "%TS_CMD%"=="" (
  echo [WARN] Tailscale CLI not found. Install Tailscale from https://tailscale.com/download
  echo        Starting local server on http://localhost:%PORT% only...
) else (
  "%TS_CMD%" status >nul 2>&1
  if errorlevel 1 (
    echo [ACTION REQUIRED] Tailscale is installed but not signed in yet.
    echo Open the Tailscale app in your Windows system tray, click "Log in",
    echo sign in with the same account on your phone and laptop, then re-run this script.
  ) else (
    echo [TAILSCALE] Configuring private HTTPS proxy to http://127.0.0.1:%PORT% ...
    "%TS_CMD%" serve --bg http://127.0.0.1:%PORT%
    echo.
    echo [TAILSCALE] Active private URL for your Phone and Laptop:
    "%TS_CMD%" serve status
    echo.
    for /f "tokens=1" %%i in ('"%TS_CMD%" ip -4 2^>nul') do echo   Direct Tailnet IP URL: http://%%i:%PORT%  ^(if using HOST=0.0.0.0^)
  )
)

echo.
echo Starting Vacancy Radar India Node.js backend...
if exist "C:\Program Files\nodejs\node.exe" (
  "C:\Program Files\nodejs\node.exe" server.js
) else (
  node server.js
)
