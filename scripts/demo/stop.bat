@echo off
rem TableFlow demo (Windows): double-click to stop the local demo stack. Data is
rem kept (pnpm demo:reset starts from a fresh database).
setlocal
cd /d "%~dp0..\.."
rem Upper-case drive letter: Docker Compose v5 on Windows otherwise refuses to
rem build when the folder is spelled "c:\..." (bake asks for --allow=fs.read, A-198).
set "TF_DRIVE=%CD:~0,1%"
for %%D in (A B C D E F G H I J K L M N O P Q R S T U V W X Y Z) do if /i "%TF_DRIVE%"=="%%D" set "TF_DRIVE=%%D"
cd /d "%TF_DRIVE%%CD:~1%"

docker info >nul 2>&1
if errorlevel 1 (
  echo Docker is not running: the demo is not running either.
  pause
  exit /b 0
)

docker compose -p tableflow-demo -f docker-compose.yml -f docker-compose.demo.yml down
echo TableFlow demo stopped. It stays off until you start it again.
pause
