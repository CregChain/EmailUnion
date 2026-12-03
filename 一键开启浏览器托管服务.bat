@echo off
pushd "%~dp0"
chcp 65001 >nul
node scripts\native-host-setup.mjs install %*
set EXIT_CODE=%errorlevel%
popd
if %EXIT_CODE% equ 0 (
  timeout /t 3 /nobreak >nul
) else (
  pause
)
