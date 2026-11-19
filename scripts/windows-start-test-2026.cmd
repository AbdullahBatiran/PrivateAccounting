@echo off
chcp 65001 >nul
rem النسخة التجريبية لسنة 2026 (منفصلة عن النظام الأساسي): http://localhost:3001
rem بياناتها خارج OneDrive (في C:\Users\acchi\fp26\data) حتى لا تُرفع الملفات الكثيرة للسحابة
cd /d "%~dp0.."
set PORT=3001
set DATA_DIR=%USERPROFILE%\fp26\data
set APP_START_YEAR=2026
set APP_END_YEAR=2026
set SESSION_COOKIE=sid_test2026
set APP_BANNER=نسخة تجريبية 2026 (localhost:3001) — منفصلة عن النظام الأساسي، وبياناتها لا تظهر فيه
set APP_NAME=نسخة تجريبية 2026 — نظام الملفات المحاسبية
node --disable-warning=ExperimentalWarning --env-file-if-exists=.env server.js >> "%USERPROFILE%\fp26\data\server.log" 2>&1
