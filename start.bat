@echo off
title VIVISKINCARE Server
cd /d "%~dp0"
echo Starting VIVISKINCARE server...
echo.
echo   Storefront: http://localhost:8080/index.html
echo   Admin:      http://localhost:8080/admin.html
echo.
echo Keep this window open. Close it to stop the server.
echo.
node app.js
pause
