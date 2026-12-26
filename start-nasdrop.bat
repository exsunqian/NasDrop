@echo off
chcp 65001 >nul
cd /d "%~dp0"
set NASDROP_PORT=19527

echo Starting NasDrop backend...
start "" /B node server.mjs

timeout /t 1 /nobreak >nul

set "EDGE_EXE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE_EXE%" set "EDGE_EXE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if exist "%EDGE_EXE%" (
  start "" "%EDGE_EXE%" --app=http://127.0.0.1:%NASDROP_PORT% --window-size=1280,820 --user-data-dir="%~dp0data\edge-profile"
) else (
  start "" http://127.0.0.1:%NASDROP_PORT%
)
