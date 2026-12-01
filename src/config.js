import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
function defaultDesktop() {
  const home = os.homedir();
  return [path.join(home, 'OneDrive', 'Desktop'), path.join(home, 'Desktop')].find((d) => fs.existsSync(d)) || '';
}

export const config = {
  root,
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  dataDir,
  dbFile: path.join(dataDir, 'app.db'),
  uploadDir: path.join(dataDir, 'uploads'),
  tmpDir: path.join(dataDir, 'tmp'),
  // اجعلها true عند التشغيل خلف HTTPS (مثل Caddy أو Nginx)
  secureCookies: process.env.SECURE_COOKIES === 'true',
  trustProxy: process.env.TRUST_PROXY === 'true',
  sessionDays: Number(process.env.SESSION_DAYS || 7),
  maxFileMB: Number(process.env.MAX_FILE_MB || 100),
  maxFilesPerUpload: Number(process.env.MAX_FILES_PER_UPLOAD || 20),
  timeZone: process.env.APP_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
  appName: process.env.APP_NAME || 'نظام الملفات المحاسبية',
  // شريط تحذير أعلى كل صفحة (للنسخ التجريبية حتى لا تُخلط بالنظام الأساسي)
  banner: process.env.APP_BANNER || '',
  // مجلد الملفات الشهرية على سطح المكتب: <المجلد>\<السنة>\<رقم الشهر><اسمه>\فواتير <الشهر>
  monthlyDir: process.env.MONTHLY_DIR ?? defaultDesktop(),
  // سنوات عمل النظام: لا يُقبل رفع ولا جرد لأي شهر خارجها
  startYear: Number(process.env.APP_START_YEAR || 2027),
  endYear: Number(process.env.APP_END_YEAR || 2030),
};
