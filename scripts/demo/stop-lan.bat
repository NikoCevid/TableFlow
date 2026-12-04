@echo off
rem TableFlow LAN demo (Windows), A-211: double-click to stop it. Data and the
rem demo CA are kept. Remove the firewall rule too (docs/PILOT.md).
setlocal
cd /d "%~dp0..\.."
set "TF_DRIVE=%CD:~0,1%"
for %%D in (A B C D E F G H I J K L M N O P Q R S T U V W X Y Z) do if /i "%TF_DRIVE%"=="%%D" set "TF_DRIVE=%%D"
cd /d "%TF_DRIVE%%CD:~1%"

docker info >nul 2>&1
if errorlevel 1 (
  echo Docker is not running: the demo is not running either.
  pause
  exit /b 0
)

node scripts\demo\lan.mjs down
echo TableFlow LAN demo stopped.
pause
