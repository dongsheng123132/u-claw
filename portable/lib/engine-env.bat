@echo off
REM engine-env.bat - resolve the v2.5 engine location for the helper launchers.
REM
REM Windows-Start.bat already consumes lib\engine-host.ps1. The CLI, Doctor,
REM Diagnose, IntranetFix and Menu scripts used to hardcode app\runtime and
REM app\core, which do not exist in a v2.5 package (the engine is extracted to
REM %LOCALAPPDATA%\U-Claw\<slot>\engine\<version> on first start).
REM
REM Call this file from another .bat and use the UCLAW_* values it exports:
REM   call "%UCLAW_DIR%lib\engine-env.bat"
REM Legacy packages without engine-<version>.tar.gz keep the old app\ paths.

set "UCLAW_ROOT=%~dp0.."
for %%I in ("%~dp0..") do set "UCLAW_ROOT=%%~fI"
set "UCLAW_ENGINE_ROOT=%UCLAW_ROOT%"
set "UCLAW_ENGINE_SOURCE=legacy"
set "UCLAW_APP_DIR=%UCLAW_ROOT%\app"
set "UCLAW_CORE_DIR=%UCLAW_APP_DIR%\core"
set "UCLAW_NODE_BIN=%UCLAW_APP_DIR%\runtime\node-win-x64\node.exe"
set "UCLAW_OPENCLAW_MJS=%UCLAW_CORE_DIR%\node_modules\openclaw\openclaw.mjs"

if not exist "%~dp0engine-host.ps1" goto :uclaw_engine_env_done
set "UCLAW_ENGINE_ENV_FILE=%TEMP%\uclaw-engine-env-%RANDOM%-%RANDOM%.env"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0engine-host.ps1" "%UCLAW_ROOT%" > "%UCLAW_ENGINE_ENV_FILE%" 2>nul
if not exist "%UCLAW_ENGINE_ENV_FILE%" goto :uclaw_engine_env_done
for /f "usebackq tokens=1,* delims==" %%a in ("%UCLAW_ENGINE_ENV_FILE%") do (
    if "%%a"=="UCLAW_ENGINE_ROOT" set "UCLAW_ENGINE_ROOT=%%b"
    if "%%a"=="UCLAW_ENGINE_SOURCE" set "UCLAW_ENGINE_SOURCE=%%b"
    if "%%a"=="UCLAW_APP_DIR" set "UCLAW_APP_DIR=%%b"
    if "%%a"=="UCLAW_CORE_DIR" set "UCLAW_CORE_DIR=%%b"
    if "%%a"=="UCLAW_NODE_BIN" set "UCLAW_NODE_BIN=%%b"
)
del "%UCLAW_ENGINE_ENV_FILE%" >nul 2>&1

:uclaw_engine_env_done
if defined UCLAW_CORE_DIR set "UCLAW_OPENCLAW_MJS=%UCLAW_CORE_DIR%\node_modules\openclaw\openclaw.mjs"
for %%I in ("%UCLAW_NODE_BIN%") do set "UCLAW_NODE_DIR=%%~dpI"
if defined UCLAW_NODE_DIR set "UCLAW_NPM_BIN=%UCLAW_NODE_DIR%npm.cmd"
exit /b 0
