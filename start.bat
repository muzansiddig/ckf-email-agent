@echo off
cd /d "%~dp0"
echo Starting Canada Kids Festival AI Email Management Agent on http://127.0.0.1:3080 ...
start "" "http://127.0.0.1:3080"
node dist\server\index.js
pause
