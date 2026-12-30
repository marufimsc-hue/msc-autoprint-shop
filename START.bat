@echo off
title Self-Service Auto-Print Server
cd /d "%~dp0"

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
        echo  Then double-click START.bat again.
        echo ========================================================
        echo.
        pause
        exit /b 1
    )
)

echo Starting Self-Service Auto-Print Server...
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3000/admin"
"%NODE_EXE%" server.js
pause
