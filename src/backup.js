// النسخ الاحتياطي: نسخة يومية من قاعدة البيانات + نسخة من كل ملف مرفوع (لا تُحذف حتى لو حُذف الملف نهائياً من النظام)
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { config } from './config.js';

export const backupDir = path.join(config.dataDir, 'backups');
const dbDir = path.join(backupDir, 'db');
const filesDir = path.join(backupDir, 'uploads');
const KEEP_DB_COPIES = Number(process.env.BACKUP_KEEP || 90);
const DAY = 24 * 3600_000;

/** يأخذ نسخة كاملة الآن. يُرجع { file, size, copiedFiles } */
export function createBackup() {
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const file = path.join(dbDir, `app-${stamp}.db`);
  db.prepare('VACUUM INTO ?').run(file); // نسخة متسقة أثناء عمل التطبيق

  // الملفات المرفوعة لا تتغير بعد حفظها (اسم فريد لكل ملف)، فيكفي نسخ الجديد منها
  let copiedFiles = 0;
  if (fs.existsSync(config.uploadDir)) {
    const walk = (dir, rel = '') => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const src = path.join(dir, ent.name);
        const r = path.join(rel, ent.name);
        if (ent.isDirectory()) { walk(src, r); continue; }
        const dst = path.join(filesDir, r);
        if (fs.existsSync(dst)) continue;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        copiedFiles += 1;
      }
    };
    walk(config.uploadDir);
  }
  pruneOld();
  return { file, name: path.basename(file), size: fs.statSync(file).size, copiedFiles };
}

/** يحتفظ بآخر KEEP_DB_COPIES نسخة من قاعدة البيانات */
function pruneOld() {
  const list = listBackups();
  for (const b of list.slice(KEEP_DB_COPIES)) {
    try { fs.unlinkSync(path.join(dbDir, b.name)); } catch { /* ignore */ }
  }
}

/** النسخ المتوفرة، الأحدث أولاً */
export function listBackups() {
  if (!fs.existsSync(dbDir)) return [];
  return fs.readdirSync(dbDir)
    .filter((n) => /^app-[\d-]+\.db$/.test(n))
    .map((n) => { const st = fs.statSync(path.join(dbDir, n)); return { name: n, size: st.size, at: st.mtime.toISOString() }; })
    .sort((a, b) => (a.name < b.name ? 1 : -1));
}

/** مسار نسخة بالاسم (مع منع الخروج من المجلد) */
export function backupPath(name) {
  if (!/^app-[\d-]+\.db$/.test(String(name))) return null;
  const p = path.join(dbDir, name);
  return fs.existsSync(p) ? p : null;
}

export function mirroredFilesCount() {
  if (!fs.existsSync(filesDir)) return 0;
  let n = 0;
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(d, e.name)); else n += 1; } };
  walk(filesDir);
  return n;
}

/** نسخة تلقائية كل يوم: عند تشغيل الخادم إن مرّ يوم على آخر نسخة، ثم يُفحص كل ساعة */
export function scheduleBackups(log = console) {
  const check = () => {
    try {
      const last = listBackups()[0];
      if (!last || Date.now() - Date.parse(last.at) >= DAY) {
        const b = createBackup();
        log.log(`نسخة احتياطية تلقائية: ${b.name} (+${b.copiedFiles} ملف)`);
      }
    } catch (e) {
      log.error('تعذّر أخذ النسخة الاحتياطية التلقائية:', e);
    }
  };
  check();
  setInterval(check, 3600_000).unref();
}
