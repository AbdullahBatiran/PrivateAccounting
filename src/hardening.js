// حماية ملفات الإعدادات والبيانات عند التشغيل (ملاحظة الفحص الأمني رقم 3)
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const inside = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * يتأكد أن مجلد البيانات ليس داخل مجلد الملفات العامة (فيُنشر للمتصفح)، ويقيّد صلاحيات
 * قاعدة البيانات والنسخ والمرفقات وملف .env لمالك الخادم فقط (على لينكس/الخوادم).
 * على ويندوز تبقى صلاحيات مجلد المستخدم كما هي (لا يصل إليها غيره).
 * يُرجع قائمة التحذيرات (ويرمي خطأ إن كان الإعداد خطيراً).
 */
export function secureDataFiles({ platform = process.platform } = {}) {
  const publicDir = path.join(config.root, 'public');
  if (inside(config.dataDir, publicDir)) {
    throw new Error(`مجلد البيانات DATA_DIR داخل مجلد الملفات العامة (${publicDir})، فيمكن تنزيله من المتصفح. انقله خارجه ثم شغّل الخادم.`);
  }
  const warnings = [];
  if (platform === 'win32') return warnings;
  const lock = (p, mode) => {
    try { if (fs.existsSync(p)) fs.chmodSync(p, mode); } catch (e) { warnings.push(`تعذّر تقييد صلاحيات ${p}: ${e.message}`); }
  };
  lock(config.dataDir, 0o700);
  for (const f of ['app.db', 'app.db-wal', 'app.db-shm']) lock(path.join(config.dataDir, f), 0o600);
  for (const d of ['uploads', 'backups', 'tmp', 'signatures', 'statements']) lock(path.join(config.dataDir, d), 0o700);
  const env = path.join(config.root, '.env');
  if (fs.existsSync(env)) {
    lock(env, 0o600);
    try { if (fs.statSync(env).mode & 0o077) warnings.push('ملف .env يمكن لمستخدمين آخرين على الخادم قراءته؛ اجعله للمالك فقط (chmod 600 .env).'); } catch { /* */ }
  }
  return warnings;
}
