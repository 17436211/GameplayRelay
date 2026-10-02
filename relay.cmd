@echo off
setlocal DisableDelayedExpansion
if not exist "%~dp0dist\cli.js" goto missing_cli
if exist "%~dp0runtime\node.exe" goto bundled
if exist "%~dp0manifest.json" goto missing_runtime
if defined GAMEPLAY_RELAY_NODE goto override
node.exe "%~dp0dist\cli.js" %*
exit /b %errorlevel%
:bundled
"%~dp0runtime\node.exe" "%~dp0dist\cli.js" %*
exit /b %errorlevel%
:override
"%GAMEPLAY_RELAY_NODE%" "%~dp0dist\cli.js" %*
exit /b %errorlevel%
:missing_cli
echo GameplayRelay CLI is missing. Extract the complete portable package again. 1>&2
exit /b 1
:missing_runtime
echo Portable Node runtime is missing. Extract the complete portable package again. 1>&2
exit /b 1
