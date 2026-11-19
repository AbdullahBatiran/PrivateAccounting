@echo off
rem تشغيل الخادم على ويندوز (تستخدمه مهمة "PrivateAccounting Server" في جدولة المهام عند تسجيل الدخول)
rem المخرجات تُحفظ في data\server.log
cd /d "%~dp0.."
if not exist data mkdir data
rem سنوات النظام: 2026 مفتوحة للتجربة، ثم 2027-2030 (احذف السطر التالي لإغلاق 2026)
set APP_START_YEAR=2026
node --disable-warning=ExperimentalWarning --env-file-if-exists=.env server.js >> data\server.log 2>&1
