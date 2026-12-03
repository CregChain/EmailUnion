@echo off
pushd "%~dp0"
chcp 65001 >nul
node scripts\native-host-setup.mjs uninstall
set EXIT_CODE=%errorlevel%
popd
if %EXIT_CODE% equ 0 (
  timeout /t 2 /nobreak >nul
) else (
  pause
)
