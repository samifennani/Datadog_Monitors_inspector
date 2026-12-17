@echo off
setlocal
cd /d "%~dp0"
title Monitor Inspector

set "PORT=8888"
if not "%MONITOR_PORT%"=="" set "PORT=%MONITOR_PORT%"

where node >nul 2>&1
if errorlevel 1 (
  echo ============================================================
  echo  Node.js is required to run Monitor Inspector.
  echo  Please install Node.js 18+ from: https://nodejs.org
  echo ============================================================
  pause
  exit /b 1
)

if not exist ".env" (
  if exist ".env.example" (
    copy /Y ".env.example" ".env" >nul
    echo [Setup] Created .env from .env.example.
    echo [Setup] Add your DATADOG_ACCESS_TOKEN in .env for live Datadog queries.
    echo.
  )
)

rem If already running on localhost:%PORT%, just open the browser
powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', %PORT%); $c.Close(); exit 0 } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 (
  echo Monitor Inspector is already running on http://localhost:%PORT%
  start "" "http://localhost:%PORT%"
  timeout /t 2 >nul
  exit /b 0
)

echo Starting Monitor Inspector on http://localhost:%PORT% ...
echo Keep this window open while using the interface. Press Ctrl+C to stop.
echo.
node daily_monitor_inspector.js --serve --open
if errorlevel 1 (
  echo.
  echo Server exited with an error. Check messages above.
  pause
)
