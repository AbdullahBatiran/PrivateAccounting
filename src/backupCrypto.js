// تشفير النسخ الاحتياطية الخارجية وفك تشفيرها (بلا اعتماد على قاعدة البيانات العاملة، فيُستخدم في سكربت الاسترجاع أيضاً)
// الصيغة: PABK1 | ملح 16 | IV 12 | النص المشفر | وسم GCM 16 — المفتاح من BACKUP_KEY عبر scrypt
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const MAGIC = Buffer.from('PABK1');
/** مفتاح من كلمة سر النسخ (scrypt) — يُشتق مرة لكل تشغيل مع ملح عشوائي يُحفظ في رأس كل ملف */
export function deriveKey(secret, salt) { return crypto.scryptSync(secret, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }); }
export function encryptBuffer(buf, key, salt) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, body, c.getAuthTag()]);
}
const keyCache = new Map();
export function decryptBuffer(enc, secret) {
  if (!enc.subarray(0, 5).equals(MAGIC)) throw new Error('ليس ملف نسخة مشفرة من هذا النظام');
  const salt = enc.subarray(5, 21); const iv = enc.subarray(21, 33);
  const tag = enc.subarray(enc.length - 16); const body = enc.subarray(33, enc.length - 16);
  const k = `${salt.toString('hex')}:${crypto.createHash('sha256').update(String(secret)).digest('hex')}`;
  if (!keyCache.has(k)) keyCache.set(k, deriveKey(secret, salt));
  const d = crypto.createDecipheriv('aes-256-gcm', keyCache.get(k), iv);
  d.setAuthTag(tag);
  try { return Buffer.concat([d.update(body), d.final()]); } catch { throw new Error('تعذّر فك التشفير: مفتاح النسخ BACKUP_KEY غير صحيح أو الملف تالف'); }
}

/** يفك تشفير نسخة قاعدة بيانات إلى ملف مؤقت ويفحص سلامتها: { ok, message, users } */
export function verifyDbFile(encFile, secret = process.env.BACKUP_KEY || '') {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-verify-')), 'app.db');
  try {
    fs.writeFileSync(tmp, decryptBuffer(fs.readFileSync(encFile), secret));
    const t = new DatabaseSync(tmp, { readOnly: true });
    try {
      const chk = t.prepare('PRAGMA integrity_check').get();
      const users = t.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      const ok = Object.values(chk)[0] === 'ok';
      return { ok, users, message: ok ? `سليمة (${users} مستخدم)` : `فحص السلامة: ${Object.values(chk)[0]}` };
    } finally { t.close(); }
  } catch (e) {
    return { ok: false, message: e.message };
  } finally {
    try { fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); } catch { /* */ }
  }
}

