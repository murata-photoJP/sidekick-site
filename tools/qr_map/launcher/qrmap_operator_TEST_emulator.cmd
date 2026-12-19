@echo off
rem QR map operator stop - TEST environment (Firestore Emulator on this PC). Never connects to production.
rem Double-click to start. J-14 (Human decision 183). Messages are shown by tools/qr_map/operator_menu.mjs.
setlocal
chcp 65001 >nul
title QR MAP operator - TEST (emulator, not production)
color 1F
cd /d "%~dp0..\..\.."
echo ============================================================
echo   TEST ENVIRONMENT  -  Firestore Emulator on this PC
echo   This window never connects to production.
echo ============================================================
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] node.exe was not found. See the operator manual.
  pause
  exit /b 1
)
where java >nul 2>nul
if errorlevel 1 (
  echo [ERROR] java.exe was not found. The emulator needs Java. See the operator manual.
  pause
  exit /b 1
)
set "GOOGLE_APPLICATION_CREDENTIALS="
set "QR_MAP_FIREBASE_SERVICE_ACCOUNT="
set "FIREBASE_SERVICE_ACCOUNT="
set "VERCEL_ENV="
set "QR_MAP_FIREBASE_PROJECT_ID=demo-sidekick-qr-map"
set "QR_MAP_REQUIRE_EMULATOR=1"
call npx --yes firebase-tools@15.32.1 emulators:exec --config firebase/qr-map/firebase.json --only firestore --project demo-sidekick-qr-map "node tools/qr_map/operator_menu.mjs --env test"
echo.
echo The emulator has stopped. Data of the test environment is gone.
pause
endlocal
