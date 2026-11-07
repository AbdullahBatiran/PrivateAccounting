// نسخة احتياطية آمنة لقاعدة البيانات أثناء عمل التطبيق
// الاستخدام: npm run backup   (تُحفظ في data/backups)
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../src/db.js';
import { config } from '../src/config.js';

const dir = path.join(config.dataDir, 'backups');
fs.mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const file = path.join(dir, `app-${stamp}.db`);
db.prepare('VACUUM INTO ?').run(file);
console.log(`تم حفظ نسخة من قاعدة البيانات: ${file}`);
console.log(`تذكير: انسخ أيضاً مجلد الملفات المرفوعة: ${config.uploadDir}`);
