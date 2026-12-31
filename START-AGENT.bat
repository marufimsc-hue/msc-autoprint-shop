@echo off
title QuickPrint Windows Print Agent
pushd "%~dp0"

set "NODE_EXE=node"
where node >nul 2>nul
if errorlevel 1 (
    if exist "C:\Program Files\nodejs\node.exe" (
        set "NODE_EXE=C:\Program Files\nodejs\node.exe"
    ) else (
        echo.
        echo ========================================================
        echo  Node.js is not installed on this PC yet!
        echo  Install it once using one of these methods:
        echo    1. Open https://nodejs.org and install the LTS version
        echo    2. Or run in PowerShell: winget install OpenJS.NodeJS.LTS
        echo  Then double-click START-AGENT.bat again.
        echo ========================================================
        echo.
        popd
        pause
        exit /b 1
    )
)

if "%SERVER_URL%"=="" (
    set /p SERVER_URL="Enter server URL [Enter = https://autoprint-backend-qf2h.onrender.com]: "
)
if "%SERVER_URL%"=="" (
    set "SERVER_URL=https://autoprint-backend-qf2h.onrender.com"
)
if "%AGENT_KEY%"=="" (
    set /p AGENT_KEY="Enter Agent Key (from Admin Panel -> Payment & Control): "
)

"%NODE_EXE%" print-agent.js
popd
pause
