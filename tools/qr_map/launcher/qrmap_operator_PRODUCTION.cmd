@echo off
rem QR map operator stop - PRODUCTION (sidekick-map-prod). Operates the REAL QR map. Use only with a Human GO.
rem Double-click to start. J-14 (Human decision 183). Messages are shown by tools/qr_map/operator_menu.mjs.
rem Emulator / demo settings are NOT cleared here: if any is set, the CLI refuses to connect (safety).
setlocal
chcp 65001 >nul
title QR MAP operator - PRODUCTION (sidekick-map-prod)
color 4F
cd /d "%~dp0..\..\.."
echo ############################################################
echo ##  PRODUCTION  -  the REAL QR map (sidekick-map-prod)
echo ##  A stop cannot be undone.
echo ############################################################
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] node.exe was not found. See the operator manual.
  pause
  exit /b 1
)
set "ANSWER="
set /p "ANSWER=To continue, type PRODUCTION and press Enter: "
if not "%ANSWER%"=="PRODUCTION" (
  echo Cancelled. Nothing was done.
  pause
  exit /b 1
)
node tools/qr_map/operator_menu.mjs --env production
echo.
pause
endlocal
