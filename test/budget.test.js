// اختبار الموازنة التقديرية: البنود لكل برنامج، والمقارنة بالفعلي من التقرير المالي، والتنزيل
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-budget-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const { budgetSummary } = await import('../src/budget.js');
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

test('الموازنة: بنود لكل برنامج، ومقارنة بالفعلي، ونسخ للسنة التالية', async () => {
  await req('GET', '/setup');
  await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  await req('GET', '/admin/settings');
  await req('POST', '/admin/cities', { name: 'دار جدة' });
  const cityId = db.prepare(`SELECT id FROM cities WHERE name = 'دار جدة'`).get().id;
  await req('POST', '/admin/branches', { city_id: cityId, name: 'العهد' });
  const branchId = db.prepare('SELECT id FROM branches WHERE city_id = ?').get(cityId).id;
  const uid = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  // مصروف فعلي في التقرير المالي (رفع عهدة) في الربع الثاني
  const s = db.prepare(`INSERT INTO submissions (branch_id, period, amount, uploaded_by, expense_type, expense_reason, payee, expense_date) VALUES (?,?,?,?,?,?,?,?)`)
    .run(branchId, `${YEAR}-05`, 900, uid, 'قيود يومية', 'عهدة دار جدة', 'منى', `${YEAR}-05-10`);
  db.prepare('INSERT INTO expense_entries (invoice_submission_id) VALUES (?)').run(s.lastInsertRowid);

  let r = await req('GET', `/admin/budget?year=${YEAR}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /الموازنة التقديرية — \d{4}/);
  assert.match(r.text, /دار جدة/);
  r = await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(cityId), category: 'الإعاشة والكسوة', item: 'إعاشة الدار', amount: '1,000', notes: '' });
  assert.equal(r.status, 302);
  await req('GET', `/admin/budget?year=${YEAR}`);
  r = await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'revenue', category: 'تبرعات', item: 'تبرعات عامة', amount: '5000' });
  const sum = budgetSummary(YEAR);
  const p = sum.programs.find((x) => x.id === cityId);
  assert.deepEqual([p.budget, p.actual, p.remaining, p.pct, p.near], [1000, 900, 100, 90, true]);
  assert.deepEqual(p.q, [0, 900, 0, 0]);
  assert.equal(sum.totals.revBudget, 5000);

  r = await req('GET', `/admin/budget/excel?year=${YEAR}`);
  const wb = XLSX.read(r.buf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['الملخص', 'البنود']);
  assert.deepEqual([wb.Sheets['البنود'].E3.v, wb.Sheets['البنود'].F3.v, wb.Sheets['البنود'].E4.v, wb.Sheets['البنود'].F4.v], ['تبرعات عامة', 5000, 'إعاشة الدار', 1000]);

  await req('GET', `/admin/budget?year=${YEAR + 1}`);
  r = await req('POST', '/admin/budget/copy', { year: String(YEAR + 1), pct: '10' });
  assert.equal(r.status, 302);
  const next = budgetSummary(YEAR + 1);
  assert.equal(next.programs.find((x) => x.id === cityId).budget, 1100);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'budget_update'").get());
});

test('الموازنة: برامج وأنشطة المقر الرئيسي كل واحد سطر مستقل', async () => {
  await req('GET', '/admin/settings');
  await req('POST', '/admin/cities', { name: 'المقر الرئيسي' });
  const hq = db.prepare("SELECT id FROM cities WHERE name = 'المقر الرئيسي'").get().id;
  let r = await req('GET', `/admin/budget?year=${YEAR}`);
  assert.match(r.text, /إضافة برنامج أو نشاط/);
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), sub_kind: 'برنامج', sub: 'برنامج التوعية', item: 'مطبوعات', amount: '2000' });
  await req('GET', `/admin/budget?year=${YEAR}`);
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), sub_kind: 'نشاط', sub: 'اليوم العالمي للطفل', item: 'ضيافة', amount: '500' });
  await req('GET', `/admin/budget?year=${YEAR}`);
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), sub_kind: 'برنامج', sub: 'برنامج التوعية', item: 'إعلانات', amount: '1000' });
  await req('GET', `/admin/budget?year=${YEAR}`);
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), item: 'قرطاسية المقر', amount: '300' });
  const p = budgetSummary(YEAR).programs.find((x) => x.id === hq);
  assert.equal(p.budget, 3800);
  assert.deepEqual(p.subs.map((g) => [g.kind, g.name, g.budget]), [['', '', 300], ['برنامج', 'برنامج التوعية', 3000], ['نشاط', 'اليوم العالمي للطفل', 500]]);
  r = await req('GET', `/admin/budget?year=${YEAR}`);
  assert.match(r.text, /— برنامج: برنامج التوعية<\/td><td>3,000\.00/);
  r = await req('GET', `/admin/budget/excel?year=${YEAR}`);
  const ls = XLSX.read(r.buf, { type: 'buffer' }).Sheets['البنود'];
  const progCol = Object.keys(ls).filter((k) => /^C\d+$/.test(k)).map((k) => ls[k].v);
  assert.ok(progCol.includes('المقر الرئيسي — نشاط: اليوم العالمي للطفل'));
});
