@echo off
chcp 65001 >nul 2>&1
title U-Claw - OpenClaw Doctor (advanced)
setlocal

REM Official OpenClaw health check (English, advanced users).
REM NOTE: run this AFTER U-Claw is already running (double-click Windows-Start.bat
REM first), otherwise doctor stalls while probing a gateway that is not up yet.
REM Read-only: we deliberately do NOT pass --fix/--repair/--force.

set "UCLAW_DIR=%~dp0"
call "%UCLAW_DIR%lib\engine-env.bat"
set "APP_DIR=%UCLAW_APP_DIR%"
set "CORE_DIR=%UCLAW_CORE_DIR%"
set "DATA_DIR=%UCLAW_DIR%data"
set "STATE_DIR=%DATA_DIR%\.openclaw"
set "NODE_BIN=%UCLAW_NODE_BIN%"
set "OPENCLAW_MJS=%UCLAW_OPENCLAW_MJS%"

set "OPENCLAW_HOME=%DATA_DIR%"
set "OPENCLAW_STATE_DIR=%STATE_DIR%"
set "OPENCLAW_CONFIG_PATH=%STATE_DIR%\openclaw.json"
set "OPENCLAW_DISABLE_BONJOUR=1"

if not exist "%NODE_BIN%" (
    echo   [ERROR] Node runtime not found. Put this file inside your U-Claw folder.
    echo.
    pause
    exit /b 1
)
if not exist "%OPENCLAW_MJS%" (
    echo   [ERROR] OpenClaw runtime not found ^(engine cache or app\core\node_modules\openclaw^).
    echo.
    pause
    exit /b 1
)

echo.
echo   ========================================
echo     OpenClaw Doctor (official, English)
echo   ========================================
echo   This is the upstream deep health check. It can take a while and is in
echo   English. Make sure U-Claw is ALREADY running first.
echo   If it seems stuck, press Ctrl+C to stop - it is safe (read-only).
echo.
pause

"%NODE_BIN%" "%OPENCLAW_MJS%" doctor --non-interactive

echo.
echo   ----------------------------------------
echo   Doctor finished. For a quick Chinese check of your model connection,
echo   use Windows-IntranetFix.bat instead.
echo.
pause
