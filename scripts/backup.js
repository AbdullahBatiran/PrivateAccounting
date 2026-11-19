// نسخة احتياطية يدوية أثناء عمل التطبيق (التطبيق يأخذ نسخة تلقائية كل يوم أيضاً)
// الاستخدام: npm run backup   (تُحفظ في data/backups)
import { createBackup, backupDir } from '../src/backup.js';

const b = createBackup();
console.log(`تم حفظ نسخة من قاعدة البيانات: ${b.file}`);
console.log(`ونُسخ ${b.copiedFiles} ملف مرفوع جديد إلى: ${backupDir}`);
