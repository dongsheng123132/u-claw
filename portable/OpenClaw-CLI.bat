@echo off
chcp 65001 >nul 2>&1
title U-Claw Interactive CLI

REM Advanced users: open a console with the portable environment already configured, so the "openclaw" command can be typed directly.
REM Reuses the same portable environment as Windows-Start.bat (on-drive Node + on-drive data).

set "UCLAW_DIR=%~dp0"
call "%UCLAW_DIR%lib\engine-env.bat"
set "APP_DIR=%UCLAW_APP_DIR%"
set "CORE_DIR=%UCLAW_CORE_DIR%"
set "DATA_DIR=%UCLAW_DIR%data"
set "NODE_DIR=%UCLAW_NODE_DIR%"
set "NODE_BIN=%UCLAW_NODE_BIN%"

set "OPENCLAW_HOME=%DATA_DIR%"
set "OPENCLAW_STATE_DIR=%DATA_DIR%\.openclaw"
set "OPENCLAW_CONFIG_PATH=%DATA_DIR%\.openclaw\openclaw.json"
set "OPENCLAW_DISABLE_BONJOUR=1"

REM Put the on-drive node and .bin first on PATH so the openclaw command resolves directly.
REM v2.5 engine archives omit node_modules\.bin (exFAT-safe); lib\bin\openclaw.cmd
REM provides the same command without relying on a generated shim.
set "PATH=%UCLAW_DIR%lib\bin;%NODE_DIR%;%CORE_DIR%\node_modules\.bin;%PATH%"

if not exist "%NODE_BIN%" (
    echo   [ERROR] Node.js runtime not found
    echo   Please run Windows-Start.bat once first to set up the runtime.
    pause
    exit /b 1
)

if not exist "%UCLAW_OPENCLAW_MJS%" (
    echo   [ERROR] OpenClaw not installed yet
    echo   Please run Windows-Start.bat once first.
    pause
    exit /b 1
)

echo.
echo   ========================================
echo     U-Claw Interactive CLI
echo   ========================================
echo.
echo   You can now run the 'openclaw' command directly. Examples:
echo     openclaw --help          Show all commands
echo     openclaw chat            Open the terminal chat UI
echo     openclaw configure       Interactive setup (models, channels)
echo     openclaw doctor          Diagnose and repair
echo     openclaw gateway status  Check the running gateway
echo.
echo   Type 'exit' to close this window.
echo   ========================================
echo.

cmd /k
