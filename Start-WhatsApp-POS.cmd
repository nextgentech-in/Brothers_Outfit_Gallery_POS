@echo off
setlocal
cd /d "%~dp0"
if not exist "server\index.ts" (
  echo Copy the fix files into the POS folder containing WHATSAPP-SETUP.md.
  goto failed
)
node -e "if (Number(process.versions.node.split('.')[0]) < 24) process.exit(1)"
if errorlevel 1 (
  echo Install Node.js 24 LTS and try again.
  goto failed
)
if not exist "node_modules\tsx\package.json" (
  call npm ci
  if errorlevel 1 goto failed
)
if not exist "whatsapp-bridge\node_modules\baileys\package.json" (
  call npm --prefix whatsapp-bridge ci
  if errorlevel 1 goto failed
)
node --import tsx local-whatsapp.mjs
if errorlevel 1 goto failed
exit /b 0
:failed
pause
exit /b 1
