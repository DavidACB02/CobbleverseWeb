@echo off
rem Arranque manual en Windows: doble clic o "deploy\start.bat" desde la carpeta server.
cd /d "%~dp0.."
for /f "usebackq eol=# tokens=1,* delims==" %%A in ("deploy\cobbleweb.env") do set "%%A=%%B"
node src\server.js
pause
