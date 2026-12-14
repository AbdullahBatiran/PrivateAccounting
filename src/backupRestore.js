// استرجاع النسخة الخارجية المشفرة إلى مجلد بيانات جديد، أو اختبار ذلك في مجلد مؤقت (--verify)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { decryptBuffer } from './backupCrypto.js';

function walk(dir, rel = '', out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) walk(path.join(dir, e.name), r, out);
    else if (e.isFile() && e.name.endsWith('.enc')) out.push(r);
  }
  return out;
}

/**
 * { from, to, dbName, secret } → { ok, report: [سطور], dir }
 * to فارغ = اختبار فقط في مجلد مؤقت يُحذف بعده.
 */
export function restoreBackup({ from, to = null, dbName = null, secret }) {
  if (!secret || secret.length < 16) throw new Error('مفتاح النسخ BACKUP_KEY غير موجود (ضعيه في .env أو في متغير البيئة)');
  const dbs = fs.existsSync(path.join(from, 'db')) ? fs.readdirSync(path.join(from, 'db')).filter((n) => /^app-[\d-]+\.db\.enc$/.test(n)).sort().reverse() : [];
  if (!dbs.length) throw new Error(`لا توجد نسخ قاعدة بيانات مشفرة في ${path.join(from, 'db')}`);
  const pick = dbName ? dbs.find((n) => n === dbName || n === `${dbName}.enc`) : dbs[0];
  if (!pick) throw new Error(`النسخة ${dbName} غير موجودة. المتوفر: ${dbs.slice(0, 5).join('، ')}`);

  const testOnly = !to;
  const dir = testOnly ? fs.mkdtempSync(path.join(os.tmpdir(), 'pa-restore-')) : path.resolve(to);
  if (!testOnly && fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`المجلد ${dir} ليس فارغاً. الاسترجاع يكون في مجلد جديد فارغ فقط.`);
  const report = [`النسخة: ${pick}${testOnly ? ' (اختبار استرجاع في مجلد مؤقت)' : ` ← ${dir}`}`];
  let ok = true;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'app.db');
    fs.writeFileSync(dbFile, decryptBuffer(fs.readFileSync(path.join(from, 'db', pick)), secret));
    // الملفات: files/<مجلد>/<مسار>.enc ← <مجلد البيانات>/<مجلد>/<مسار>، و_root ← جذر مجلد البيانات
    const encs = walk(path.join(from, 'files'));
    for (const r of encs) {
      const plain = r.slice(0, -4);
      const parts = plain.split(path.sep);
      const dst = parts[0] === '_root' ? path.join(dir, ...parts.slice(1)) : path.join(dir, plain);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, decryptBuffer(fs.readFileSync(path.join(from, 'files', r)), secret));
    }
    report.push(`فُك تشفير ${encs.length} ملف`);

    const t = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const chk = Object.values(t.prepare('PRAGMA integrity_check').get())[0];
      if (chk !== 'ok') { ok = false; report.push(`✗ سلامة قاعدة البيانات: ${chk}`); } else report.push('✓ قاعدة البيانات سليمة');
      const users = t.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      report.push(`المستخدمون: ${users}`);
      // كل ملف مرفوع نشط في قاعدة البيانات موجود وبصمته مطابقة
      const rows = t.prepare("SELECT stored_name, sha256 FROM files WHERE status = 'active'").all();
      let missing = 0; let bad = 0;
      for (const f of rows) {
        const p = path.join(dir, 'uploads', f.stored_name);
        if (!fs.existsSync(p)) { missing += 1; continue; }
        if (crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') !== f.sha256) bad += 1;
      }
      if (missing || bad) ok = false;
      report.push(`${missing || bad ? '✗' : '✓'} الملفات المرفوعة: ${rows.length - missing - bad} من ${rows.length} سليمة${missing ? `، ${missing} ناقصة` : ''}${bad ? `، ${bad} بصمتها مختلفة` : ''}`);
    } finally { t.close(); }
  } finally {
    if (testOnly) fs.rmSync(dir, { recursive: true, force: true });
  }
  report.push(ok ? (testOnly ? 'نجح اختبار الاسترجاع.' : 'تم الاسترجاع. شغّلي الخادم مع DATA_DIR على هذا المجلد بعد مراجعته.') : 'الاسترجاع فيه مشكلات (انظري أعلاه).');
  return { ok, report, dir: testOnly ? null : dir };
}
