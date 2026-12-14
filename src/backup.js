// النسخ الاحتياطي:
// 1) نسخة يومية من قاعدة البيانات + نسخة من كل ملفات البيانات: المرفوعات (لا تُحذف حتى لو حُذف الملف من النظام)،
//    والتواقيع، والبيانات المحفوظة، وملفات مجلد البيانات الأخرى. كلها في data/backups على نفس الجهاز.
// 2) نسخة خارجية مشفّرة (AES-256-GCM) في مجلد على قرص آخر أو مجلد سحابي (BACKUP_EXTERNAL_DIR) بمفتاح BACKUP_KEY،
//    ويُختبر استرجاعها بعد كل نسخة (فك تشفير قاعدة البيانات وفحص سلامتها). ملاحظة الفحص الأمني رقم 5.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { deriveKey, encryptBuffer, verifyDbFile } from './backupCrypto.js';
import { db } from './db.js';
import { config } from './config.js';

export const backupDir = path.join(config.dataDir, 'backups');
const dbDir = path.join(backupDir, 'db');
const filesDir = path.join(backupDir, 'uploads');
const otherDir = path.join(backupDir, 'files'); // التواقيع والبيانات المحفوظة وملفات مجلد البيانات الأخرى
const statusFile = path.join(backupDir, 'external-status.json');
const KEEP_DB_COPIES = Number(process.env.BACKUP_KEEP || 90);
const DAY = 24 * 3600_000;
// مجلدات البيانات التي لا تُنسخ: النسخ نفسها، والملفات المؤقتة
const SKIP_DIRS = new Set(['backups', 'tmp']);
const SKIP_ROOT_FILES = /^(app\.db(-wal|-shm)?|.*\.log)$/i;

export const externalDir = () => (process.env.BACKUP_EXTERNAL_DIR || '').trim();
const backupKey = () => process.env.BACKUP_KEY || '';

/** ينسخ ملفات مجلد إلى آخر: الجديد، وما تغيّر حجمه أو وقت تعديله. onFile(src, rel) يُرجع true إن نُسخ */
function mirror(srcDir, onFile, rel = '') {
  let n = 0;
  if (!fs.existsSync(srcDir)) return n;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, ent.name);
    const r = path.join(rel, ent.name);
    if (ent.isDirectory()) n += mirror(src, onFile, r);
    else if (ent.isFile() && onFile(src, r)) n += 1;
  }
  return n;
}
const changed = (src, dst) => {
  if (!fs.existsSync(dst)) return true;
  const a = fs.statSync(src); const b = fs.statSync(dst);
  return a.size !== b.size || a.mtimeMs > b.mtimeMs + 1000;
};
function copyIfChanged(src, dst) {
  if (!changed(src, dst)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

/** كل مصادر الملفات في مجلد البيانات: [{ src, key }] — key = المسار داخل النسخة */
function dataSources() {
  const out = [];
  for (const ent of fs.readdirSync(config.dataDir, { withFileTypes: true })) {
    if (ent.isDirectory() && !SKIP_DIRS.has(ent.name)) out.push({ dir: path.join(config.dataDir, ent.name), key: ent.name });
  }
  return out;
}
const rootFiles = () => fs.readdirSync(config.dataDir, { withFileTypes: true })
  .filter((e) => e.isFile() && !SKIP_ROOT_FILES.test(e.name)).map((e) => e.name);

/** يأخذ نسخة كاملة الآن. يُرجع { file, name, size, copiedFiles, external } */
export function createBackup() {
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T.]/g, '-').slice(0, 23);
  const name = `app-${stamp}.db`;
  const file = path.join(dbDir, name);
  db.prepare('VACUUM INTO ?').run(file); // نسخة متسقة أثناء عمل التطبيق

  // المرفوعات لا تتغير بعد حفظها (اسم فريد)، فتُنسخ مرة واحدة وتبقى ولو حُذفت من النظام
  let copiedFiles = mirror(config.uploadDir, (src, r) => {
    const dst = path.join(filesDir, r);
    if (fs.existsSync(dst)) return false;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    return true;
  });
  // باقي مجلدات البيانات (التواقيع، البيانات المحفوظة…) وملفات مجلد البيانات: الجديد وما تغيّر
  for (const s of dataSources().filter((x) => x.key !== 'uploads')) copiedFiles += mirror(s.dir, (src, r) => copyIfChanged(src, path.join(otherDir, s.key, r)));
  for (const n of rootFiles()) if (copyIfChanged(path.join(config.dataDir, n), path.join(otherDir, '_root', n))) copiedFiles += 1;

  pruneOld();
  const external = externalDir() ? externalBackup(file, name) : null;
  return { file, name, size: fs.statSync(file).size, copiedFiles, external };
}

/** النسخة الخارجية المشفرة + اختبار الاسترجاع. لا ترمي: تُسجل النتيجة في external-status.json */
export function externalBackup(dbFile, name) {
  const dir = externalDir();
  const status = { at: new Date().toISOString(), dir, ok: false, message: '', files: 0, verified: false };
  try {
    const secret = backupKey();
    if (secret.length < 16) throw new Error('النسخة الخارجية تحتاج مفتاح تشفير BACKUP_KEY في ملف .env (16 حرفاً على الأقل). لا تُحفظ نسخة غير مشفرة خارج الجهاز.');
    if (path.resolve(dir).startsWith(path.resolve(config.dataDir) + path.sep)) throw new Error('مجلد النسخة الخارجية لازم يكون خارج مجلد البيانات (قرص آخر أو مجلد سحابي).');
    fs.mkdirSync(path.join(dir, 'db'), { recursive: true });
    const salt = crypto.randomBytes(16);
    const key = deriveKey(secret, salt);
    const encDb = path.join(dir, 'db', `${name}.enc`);
    fs.writeFileSync(encDb, encryptBuffer(fs.readFileSync(dbFile), key, salt));
    // الملفات: كل ملف مشفر على حدة؛ يُعاد تشفيره فقط إن كان جديداً أو تغيّر بعد آخر نسخة
    const encFile = (src, rel) => {
      const dst = path.join(dir, 'files', `${rel}.enc`);
      if (fs.existsSync(dst) && fs.statSync(dst).mtimeMs >= fs.statSync(src).mtimeMs) return false;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, encryptBuffer(fs.readFileSync(src), key, salt));
      return true;
    };
    for (const s of dataSources()) status.files += mirror(s.dir, (src, r) => encFile(src, path.join(s.key, r)));
    for (const n of rootFiles()) if (encFile(path.join(config.dataDir, n), path.join('_root', n))) status.files += 1;
    // يحتفظ بنفس عدد نسخ قاعدة البيانات
    const olds = fs.readdirSync(path.join(dir, 'db')).filter((n) => /^app-[\d-]+\.db\.enc$/.test(n)).sort().reverse();
    for (const o of olds.slice(KEEP_DB_COPIES)) { try { fs.unlinkSync(path.join(dir, 'db', o)); } catch { /* */ } }
    fs.writeFileSync(path.join(dir, 'اقرأني.txt'), 'نسخ احتياطية مشفرة لنظام القسم المالي. لا تُفتح إلا بمفتاح BACKUP_KEY.\nالاسترجاع: node scripts/restore-backup.js --from "<هذا المجلد>" --to "<مجلد بيانات جديد>"\nاختبار الاسترجاع فقط: node scripts/restore-backup.js --from "<هذا المجلد>" --verify\n');
    // اختبار الاسترجاع: فك تشفير النسخة الجديدة وفحص سلامة قاعدة البيانات
    const v = verifyDbFile(encDb, secret);
    status.verified = v.ok;
    if (!v.ok) throw new Error(`النسخة كُتبت لكن اختبار استرجاعها فشل: ${v.message}`);
    status.ok = true;
    status.message = `حُفظت نسخة مشفرة ${name}.enc (+${status.files} ملف) واختُبر استرجاعها بنجاح`;
  } catch (e) {
    status.message = e.message;
    console.error('[النسخة الخارجية]', e.message);
  }
  try { fs.mkdirSync(backupDir, { recursive: true }); fs.writeFileSync(statusFile, JSON.stringify(status, null, 2)); } catch { /* */ }
  return status;
}

export function externalStatus() {
  try { return JSON.parse(fs.readFileSync(statusFile, 'utf8')); } catch { return null; }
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
  let n = 0;
  for (const d of [filesDir, otherDir]) mirror(d, () => { n += 1; return false; });
  return n;
}

/** نسخة تلقائية كل يوم: عند تشغيل الخادم إن مرّ يوم على آخر نسخة، ثم يُفحص كل ساعة */
export function scheduleBackups(log = console) {
  const check = () => {
    try {
      const last = listBackups()[0];
      if (!last || Date.now() - Date.parse(last.at) >= DAY) {
        const b = createBackup();
        log.log(`نسخة احتياطية تلقائية: ${b.name} (+${b.copiedFiles} ملف)${b.external ? ` — الخارجية: ${b.external.message}` : ''}`);
      }
    } catch (e) {
      log.error('تعذّر أخذ النسخة الاحتياطية التلقائية:', e);
    }
  };
  check();
  setInterval(check, 3600_000).unref();
}
