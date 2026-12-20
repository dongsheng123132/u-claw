@echo off
REM openclaw.cmd - run the portable OpenClaw CLI from any console.
REM
REM v2.5 engine archives omit node_modules\.bin (exFAT-safe), so OpenClaw-CLI.bat
REM puts this directory first on PATH. The variables are inherited from the
REM caller when it already resolved the engine; otherwise resolve them here.

setlocal
if defined UCLAW_NODE_BIN if defined UCLAW_OPENCLAW_MJS goto :uclaw_openclaw_run
set "UCLAW_DIR=%~dp0..\.."
call "%UCLAW_DIR%lib\engine-env.bat"

:uclaw_openclaw_run
if not exist "%UCLAW_NODE_BIN%" (
    echo   [ERROR] Node runtime not found. Run Windows-Start.bat once first.
    exit /b 1
)
if not exist "%UCLAW_OPENCLAW_MJS%" (
    echo   [ERROR] OpenClaw runtime not found. Run Windows-Start.bat once first.
    exit /b 1
)
"%UCLAW_NODE_BIN%" "%UCLAW_OPENCLAW_MJS%" %*
exit /b %errorlevel%
