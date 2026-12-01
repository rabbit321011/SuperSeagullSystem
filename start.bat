@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "PORT=3100"
for /f "usebackq delims=" %%p in (`node -e "try{var c=JSON.parse(require('fs').readFileSync('config.json','utf8'));console.log(c.port||3100)}catch(e){console.log(3100)}" 2^>nul`) do set "PORT=%%p"

set "URL=http://127.0.0.1:%PORT%/"

powershell -NoProfile -Command "try { $t = New-Object Net.Sockets.TcpClient('127.0.0.1', %PORT%); $t.Close(); exit 0 } catch { exit 1 }" >nul 2>&1
if %errorlevel%==0 (
    echo SuperSeagullSystem is already running on port %PORT%. Opening %URL% ...
    start "" "%URL%"
    exit /b 0
)

echo Starting SuperSeagullSystem on port %PORT% ...
start "SuperSeagullSystem" /D "%~dp0" cmd /k pnpm start

for /l %%i in (1,1,15) do (
    powershell -NoProfile -Command "try { $t = New-Object Net.Sockets.TcpClient('127.0.0.1', %PORT%); $t.Close(); exit 0 } catch { exit 1 }" >nul 2>&1
    if !errorlevel!==0 goto :open
    timeout /t 1 /nobreak >nul
)

:open
start "" "%URL%"
endlocal
