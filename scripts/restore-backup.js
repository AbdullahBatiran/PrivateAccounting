// استرجاع نسخة احتياطية خارجية مشفرة، أو اختبار استرجاعها فقط
// الاستخدام (المفتاح من .env أو متغير BACKUP_KEY):
//   node --env-file=.env scripts/restore-backup.js --from "D:\نسخ القسم المالي" --verify
//   node --env-file=.env scripts/restore-backup.js --from "D:\نسخ القسم المالي" --to "C:\بيانات-مسترجعة" [--db app-2026-12-14-....db.enc]
// الاسترجاع يكتب في مجلد جديد فارغ فقط (لا يستبدل بيانات قائمة)، ثم يتحقق: سلامة قاعدة البيانات،
// ووجود كل ملف مرفوع مسجل فيها، وتطابق بصمته (sha256).
import { restoreBackup } from '../src/backupRestore.js';

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const from = arg('--from');
const to = arg('--to');
const verify = process.argv.includes('--verify');
if (!from || (!to && !verify)) {
  console.log('الاستخدام: node --env-file=.env scripts/restore-backup.js --from <مجلد النسخة الخارجية> (--verify | --to <مجلد جديد>) [--db <اسم النسخة>]');
  process.exit(2);
}
try {
  const r = restoreBackup({ from, to, dbName: arg('--db'), secret: process.env.BACKUP_KEY || '' });
  console.log(r.report.join('\n'));
  process.exit(r.ok ? 0 : 1);
} catch (e) {
  console.error(`فشل الاسترجاع: ${e.message}`);
  process.exit(1);
}
