@echo off
title QuickPrint Windows Print Agent
cd /d "%~dp0"

if "%SERVER_URL%"=="" (
    set /p SERVER_URL="Enter your hosted server URL (e.g. https://your-app.onrender.com): "
)
if "%AGENT_KEY%"=="" (
    set /p AGENT_KEY="Enter Agent Key (from Admin Panel -> Payment & Control): "
)

set "NODE_EXE=node"
where node >nul 2>nul
if errorlevel 1 (
    if exist "C:\Program Files\nodejs\node.exe" (
        set "NODE_EXE=C:\Program Files\nodejs\node.exe"
    ) else (
        echo Node.js is required. Install LTS from https://nodejs.org
        pause
        exit /b 1
    )
)

"%NODE_EXE%" print-agent.js
pause
