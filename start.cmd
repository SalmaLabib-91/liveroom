@echo off
rem Starts LiveRoom, opens the host page in your browser, and restarts the server if it ever crashes.
cd /d "%~dp0"
title LiveRoom

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install it with:  winget install OpenJS.NodeJS.LTS
  pause
  exit /b 1
)

rem Open the host page a few seconds after the server starts (only on the first launch).
start "" /min cmd /c "timeout /t 3 /nobreak >nul & start "" http://localhost:3000/host"

:run
node server.js
echo.
echo LiveRoom stopped. Restarting in 3 seconds... (close this window to quit)
timeout /t 3 /nobreak >nul
goto run
