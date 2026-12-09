process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار إشعارات الموظفة: تجاوز حد العهدة، وتذكير الجرد آخر الشهر
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-notices-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const nt = await import('../src/notices.js');
const XLSX = (await import('xlsx')).default;

let server; let base; let cookie = ''; let csrf = '';
before(async () => {
  authMod.initSetupCode();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); try { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ويندوز */ } });
async function req(method, url, form) {
  const h = cookie ? { cookie } : {};
  let body;
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams({ _csrf: csrf, ...form }).toString(); }
  const res = await fetch(base + url, { method, headers: h, body, redirect: 'manual' });
  for (const s of res.headers.getSetCookie?.() || []) { const [kv] = s.split(';'); if (kv.startsWith('sid=')) cookie = kv; }
  const type = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  const text = type.includes('text') ? buf.toString('utf8') : '';
  const m = text.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1];
  return { status: res.status, text, buf };
}

test('إشعارات الموظفة: عهدة تجاوزت 5,000، وتذكير الجرد في آخر 5 أيام من الشهر فقط', async () => {
  const city = db.prepare("INSERT INTO cities (name) VALUES ('دار جده')").run().lastInsertRowid;
  const br = db.prepare("INSERT INTO branches (city_id, name) VALUES (?, 'العهد')").run(city).lastInsertRowid;
  const uid = db.prepare("INSERT INTO users (username, full_name, password_hash, role) VALUES ('emp', 'موظفة', 'x', 'uploader')").run().lastInsertRowid;
  db.prepare('INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)').run(uid, br);
  const user = { id: Number(uid), isAdmin: false };
  const { currentPeriod } = await import('../src/util.js');
  const sub = db.prepare("INSERT INTO submissions (branch_id, period, amount, uploaded_by, expense_type, payee, expense_date) VALUES (?,?,5000,?,'قيود يومية','موظفة',?)")
    .run(br, currentPeriod(), uid, `${currentPeriod()}-02`).lastInsertRowid;
  const f = db.prepare("INSERT INTO files (submission_id, original_name, stored_name, kind, mime, size, sha256, uploaded_by) VALUES (?, 'عهدة.pdf', 'x/n1.pdf', 'pdf', 'application/pdf', 1, 'h', ?)").run(sub, uid).lastInsertRowid;
  const items = [{ kind: 'invoice', total: 4900, vat: 0, tax: false }, { kind: 'invoice', total: 146.3, vat: 0, tax: false }, { kind: 'expense_record', total: 0.01 }];
  db.prepare("INSERT INTO invoice_reads (file_id, submission_id, status, items_json) VALUES (?,?,'done',?)").run(f, sub, JSON.stringify(items));
  const over = nt.custodyOverLimit(user.id);
  assert.equal(over.length, 1);
  assert.equal(over[0].over, 46.31); // قبل استبعاد غير الضريبية
  const msgs = nt.userNotices(user).map((n) => n.message);
  assert.ok(msgs.some((m) => /تجاوزت مبلغ العهدة المحوَّل 5,000\.00 ريال بـ 46\.31/.test(m)));
  assert.deepEqual(nt.custodyOver(sub), { spent: 5046.31, limit: 5000, over: 46.31 }); // لخانة الملاحظات في التقرير المالي
  assert.equal(nt.userNotices({ ...user, isAdmin: true }).length, 0); // المشرفة تراه في التقرير المالي لا أعلى الصفحات
  // حد العهدة = مبلغ أمر الصرف المربوط بها: أمر صرف بـ 10,000 لا يعتبر 5,046.31 تجاوزاً
  const ord = db.prepare("INSERT INTO submissions (branch_id, period, amount, uploaded_by, expense_type, payee, expense_date) VALUES (?,?,10000,?,'قيود يومية','موظفة',?)")
    .run(br, currentPeriod(), uid, `${currentPeriod()}-01`).lastInsertRowid;
  db.prepare('INSERT INTO expense_entries (invoice_submission_id, order_submission_id) VALUES (?, ?)').run(sub, ord);
  assert.equal(nt.custodyLimit({ id: sub, amount: 5000 }), 10000);
  assert.equal(nt.custodyOverLimit(user.id).length, 0);
  // الجرد: يوم 20 لا تذكير، يوم 27 من شهر 30 يوماً تذكير
  const at = (iso) => new Date(`${iso}T09:00:00Z`);
  assert.equal(nt.inventoryDue(user, at('2026-11-20')).length, 0);
  const due = nt.inventoryDue(user, at('2026-11-27'));
  assert.deepEqual(due.map((d) => [d.city.name, d.period, d.daysLeft]), [['دار جده', '2026-11', 3]]);
  // بعد تسليم الجرد لا تذكير
  db.prepare("INSERT INTO inventory_counts (city_id, period, count_date, employee_name, submitted_by) VALUES (?, '2026-11', '2026-11-27', 'موظفة', ?)").run(city, uid);
  assert.equal(nt.inventoryDue(user, at('2026-11-28')).length, 0);
  assert.equal(nt.inventoryDue({ ...user, isAdmin: true }, at('2026-12-28')).length, 0); // المشرفة لا تُذكَّر
});
