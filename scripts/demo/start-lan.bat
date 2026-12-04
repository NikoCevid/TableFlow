@echo off
rem TableFlow LAN demo (Windows), A-211: double-click to start the demo for a
rem tablet and a phone in the local Wi-Fi, over HTTPS on this computer's LAN
rem address only. Local manual testing only; MFA is off. To choose the address:
rem   scripts\demo\start-lan.bat 192.168.1.20
setlocal
cd /d "%~dp0..\.."
rem Upper-case drive letter: Docker Compose v5 on Windows otherwise refuses to
rem build when the folder is spelled "c:\..." (bake asks for --allow=fs.read, A-198).
set "TF_DRIVE=%CD:~0,1%"
for %%D in (A B C D E F G H I J K L M N O P Q R S T U V W X Y Z) do if /i "%TF_DRIVE%"=="%%D" set "TF_DRIVE=%%D"
cd /d "%TF_DRIVE%%CD:~1%"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is not installed: https://nodejs.org ^(the LAN demo finds this computer's address with it^).
  pause
  exit /b 1
)
docker info >nul 2>&1
if errorlevel 1 (
  echo Docker is not running. Start Docker Desktop, wait until it is ready, then try again.
  pause
  exit /b 1
)

if "%~1"=="" (
  node scripts\demo\lan.mjs up
) else (
  node scripts\demo\lan.mjs up --ip %1
)
echo.
echo You can close this window: the demo keeps running.
pause
