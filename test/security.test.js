// ملاحظات الفحص الأمني ذات الأولوية العالية: الإعداد الأول، حدود الرفع، النسخ الخارجية المشفرة واسترجاعها، تنبيه الرفع المكرر
// بيانات وهمية فقط، ومجلد بيانات مؤقت. التشغيل: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-security-test-'));
const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-security-ext-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop');
process.env.TRUST_PROXY = 'true'; // لاختبار منع الإعداد من خارج جهاز الخادم (عنوان من X-Forwarded-For)
process.env.MAX_REQUEST_MB = '1';
process.env.MAX_SHEET_MB = '1';
process.env.BACKUP_EXTERNAL_DIR = extDir;
process.env.BACKUP_KEY = 'test-backup-key-0123456789';

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');

let server; let base;
before(async () => {
  authMod.initSetupCode();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  try { db.close(); } catch { /* */ }
  for (const d of [dataDir, extDir]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ويندوز */ } }
});

let cookie = ''; let csrf = '';
async function req(method, url, { form, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (form) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams({ _csrf: csrf, ...form }).toString();
  }
  const res = await fetch(base + url, { method, headers: h, body, redirect: 'manual' });
  for (const s of res.headers.getSetCookie?.() || []) { const [kv] = s.split(';'); if (kv.startsWith('sid=')) cookie = kv.endsWith('=') ? '' : kv; }
  const text = await res.text();
  const m = text.match(/name="_csrf" value="([^"]+)"/);
  if (m) csrf = m[1];
  return { status: res.status, location: res.headers.get('location'), text };
}
const setupForm = (code) => ({ code, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });

test('الإعداد الأول: رمز طويل، ممنوع من خارج جهاز الخادم، ويُلغى بعد 5 محاولات خاطئة', async () => {
  assert.match(authMod.setupCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  // من جهاز آخر (عبر وكيل): مرفوض حتى بالرمز الصحيح
  let r = await req('GET', '/setup', { headers: { 'x-forwarded-for': '203.0.113.7' } });
  assert.equal(r.status, 403);
  assert.match(r.text, /من جهاز الخادم نفسه فقط/);
  r = await req('POST', '/setup', { form: setupForm(authMod.setupCode), headers: { 'x-forwarded-for': '203.0.113.7' } });
  assert.equal(r.status, 403);
  // محاولات خاطئة من نفس الجهاز
  await req('GET', '/setup');
  for (let i = 1; i <= 5; i++) {
    r = await req('POST', '/setup', { form: setupForm('AAAA-BBBB-CCCC') });
    assert.equal(r.status, 400);
  }
  assert.match(r.text, /أُلغي رمز الإعداد/);
  assert.equal(authMod.setupCode, null);
  r = await req('GET', '/setup');
  assert.equal(r.status, 403);
  // إعادة التشغيل تعطي رمزاً جديداً؛ يُقبل بأحرف صغيرة وبلا شرطات
  authMod.initSetupCode();
  await req('GET', '/setup');
  r = await req('POST', '/setup', { form: setupForm(authMod.setupCode.replace(/-/g, '').toLowerCase()) });
  assert.equal(r.status, 302);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n, 1);
});

test('حدود الرفع: الطلب الأكبر من الحد الكلي يُرفض قبل استلامه، وحد خاص لملفات Excel', async () => {
  const big = Buffer.alloc(1.5 * 1024 * 1024, 65);
  const r = await req('POST', '/upload', { headers: { 'content-type': 'multipart/form-data; boundary=x', accept: 'application/json' }, body: big });
  assert.equal(r.status, 413);
  assert.match(r.text, /أكبر من المسموح/);
  const { validateAndStore, UserError } = await import('../src/files.js');
  const tmp = path.join(dataDir, 'tmp', 'big.xlsx');
  fs.writeFileSync(tmp, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(1.2 * 1024 * 1024)]));
  assert.throws(() => validateAndStore({ path: tmp, originalname: 'big.xlsx', size: fs.statSync(tmp).size }), (e) => e instanceof UserError && /لهذا النوع \(1 م.ب\)/.test(e.message));
});

test('النسخة الخارجية مشفرة، ويُختبر استرجاعها، والاسترجاع الكامل يعيد قاعدة البيانات والملفات', async () => {
  // ملف مرفوع وهمي مسجل في قاعدة البيانات
  const content = Buffer.from('%PDF-1.4 ملف تجريبي');
  const crypto = await import('node:crypto');
  fs.mkdirSync(path.join(dataDir, 'uploads', '2026', '01'), { recursive: true });
  const stored = path.join('2026', '01', 'test-file.pdf');
  fs.writeFileSync(path.join(dataDir, 'uploads', stored), content);
  fs.mkdirSync(path.join(dataDir, 'signatures'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'signatures', 'sig.png'), 'توقيع وهمي');
  const admin = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  const city = Number(db.prepare("INSERT INTO cities (name) VALUES ('مدينة تجريبية')").run().lastInsertRowid);
  const branch = Number(db.prepare('INSERT INTO branches (city_id, name) VALUES (?, ?)').run(city, 'فرع أ').lastInsertRowid);
  const sub = Number(db.prepare("INSERT INTO submissions (branch_id, period, payee, amount, expense_date, uploaded_by) VALUES (?, '2026-01', 'مورد', 10, '2026-01-05', ?)").run(branch, admin).lastInsertRowid);
  db.prepare("INSERT INTO files (submission_id, original_name, stored_name, kind, mime, size, sha256, uploaded_by) VALUES (?, 'f.pdf', ?, 'pdf', 'application/pdf', ?, ?, ?)")
    .run(sub, stored, content.length, crypto.createHash('sha256').update(content).digest('hex'), admin);

  const { createBackup, externalStatus } = await import('../src/backup.js');
  const b = createBackup();
  assert.equal(b.external.ok, true, b.external.message);
  assert.equal(b.external.verified, true);
  assert.equal(externalStatus().ok, true);
  // مشفرة: لا يظهر توقيع SQLite ولا محتوى الملفات
  const encDb = fs.readdirSync(path.join(extDir, 'db')).find((n) => n.endsWith('.db.enc'));
  assert.ok(encDb);
  assert.ok(!fs.readFileSync(path.join(extDir, 'db', encDb)).includes(Buffer.from('SQLite format')));
  const encSig = path.join(extDir, 'files', 'signatures', 'sig.png.enc');
  assert.ok(fs.existsSync(encSig), 'التواقيع ضمن النسخة');
  assert.ok(!fs.readFileSync(encSig).includes(Buffer.from('توقيع وهمي')));
  // التواقيع منسوخة محلياً أيضاً
  assert.ok(fs.existsSync(path.join(dataDir, 'backups', 'files', 'signatures', 'sig.png')));

  const { restoreBackup } = await import('../src/backupRestore.js');
  // اختبار الاسترجاع فقط
  let r = restoreBackup({ from: extDir, secret: process.env.BACKUP_KEY });
  assert.equal(r.ok, true, r.report.join('\n'));
  assert.match(r.report.join('\n'), /1 من 1 سليمة/);
  // مفتاح خاطئ
  assert.throws(() => restoreBackup({ from: extDir, secret: 'wrong-key-0123456789' }), /فك التشفير/);
  // استرجاع كامل لمجلد جديد
  const to = path.join(extDir, '..', `restore-${Date.now()}`);
  r = restoreBackup({ from: extDir, to, secret: process.env.BACKUP_KEY });
  try {
    assert.equal(r.ok, true, r.report.join('\n'));
    assert.ok(fs.existsSync(path.join(to, 'app.db')));
    assert.equal(fs.readFileSync(path.join(to, 'uploads', stored)).toString(), content.toString());
    assert.equal(fs.readFileSync(path.join(to, 'signatures', 'sig.png'), 'utf8'), 'توقيع وهمي');
    // لا يستبدل مجلداً فيه بيانات
    assert.throws(() => restoreBackup({ from: extDir, to, secret: process.env.BACKUP_KEY }), /ليس فارغاً/);
  } finally { fs.rmSync(to, { recursive: true, force: true }); }

  // بدون مفتاح: لا تُحفظ نسخة خارجية غير مشفرة
  const key = process.env.BACKUP_KEY;
  delete process.env.BACKUP_KEY;
  try {
    const b2 = createBackup();
    assert.equal(b2.external.ok, false);
    assert.match(b2.external.message, /BACKUP_KEY/);
  } finally { process.env.BACKUP_KEY = key; }
});

test('تنبيه الرفع المكرر: الموظفة لا ترى تفاصيل رفعات فرع آخر', async () => {
  const { duplicateMessage } = await import('../src/duplicates.js');
  const city = db.prepare("SELECT id FROM cities WHERE name = 'مدينة تجريبية'").get().id;
  const own = Number(db.prepare('INSERT INTO branches (city_id, name) VALUES (?, ?)').run(city, 'فرع ب').lastInsertRowid);
  const other = db.prepare("SELECT id FROM branches WHERE name = 'فرع أ'").get().id;
  const user = Number(db.prepare("INSERT INTO users (username, full_name, password_hash, role) VALUES ('emp', 'موظفة', 'x', 'uploader')").run().lastInsertRowid);
  db.prepare('INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)').run(user, own);
  const dups = [
    { id: 11, why: 'file', branch_id: other, city: 'مدينة تجريبية', branch: 'فرع أ', created_at: new Date().toISOString(), uploader: 'شخص آخر' },
    { id: 12, why: 'data', branch_id: own, city: 'مدينة تجريبية', branch: 'فرع ب', created_at: new Date().toISOString(), uploader: 'موظفة' },
  ];
  const emp = duplicateMessage(dups, { userId: user });
  assert.match(emp, /رفع سابق لفرع آخر/);
  assert.doesNotMatch(emp, /#11|فرع أ|شخص آخر/);
  assert.match(emp, /رفع #12 \(مدينة تجريبية \/ فرع ب/);
  assert.doesNotMatch(emp, /رفعه/);
  const adm = duplicateMessage(dups, { isAdmin: true });
  assert.match(adm, /رفع #11 .*فرع أ.*رفعه شخص آخر/);
});

test('الخط من داخل النظام: لا تطلب الصفحة شيئاً من الإنترنت، وكل ملفات الخط موجودة', async () => {
  const page = await fetch(`${base}/login`);
  const html = await page.text();
  assert.doesNotMatch(html, /<(link|script|img)[^>]+https?:\/\//);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /https?:/);
  assert.match(html, /\/static\/fonts\/fonts\.css/);
  const css = await (await fetch(`${base}/static/fonts/fonts.css`)).text();
  const files = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]);
  assert.equal(files.length, 12);
  for (const f of files) {
    const r = await fetch(new URL(f, `${base}/static/fonts/fonts.css`));
    assert.deepEqual([r.status, r.headers.get('content-type')], [200, 'font/woff2']);
    assert.match(r.headers.get('cache-control'), /immutable/);
    assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString(), 'wOF2');
  }
});
