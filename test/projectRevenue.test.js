// إيرادات المشاريع: المتاجر ربعياً، المؤسسات المانحة (قائمة قابلة للإضافة) وفواتيرها، ومنصة إحسان. بيانات مخترعة
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-projrev-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop');
process.env.APP_TZ = 'UTC';
const YEAR = 2026;
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const P = await import('../src/projectRevenue.js');

let server; let base; let cookie = ''; let csrf = '';
before(async () => {
  authMod.initSetupCode();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); try { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ويندوز */ } });
async function req(method, url, body) {
  const h = cookie ? { cookie } : {};
  let payload = body;
  if (body && !(body instanceof FormData)) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams({ _csrf: csrf, ...body }).toString(); }
  const res = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
  for (const s of res.headers.getSetCookie?.() || []) { const [kv] = s.split(';'); if (kv.startsWith('sid=')) cookie = kv; }
  const type = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  const text = type.includes('text') ? buf.toString('utf8') : '';
  const m = text.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1];
  return { status: res.status, location: res.headers.get('location'), text, buf, type };
}
function form(fields, files = []) {
  const fd = new FormData();
  fd.append('_csrf', csrf);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files) fd.append('files', new Blob([f.data]), f.name);
  return fd;
}
const PDF = Buffer.from('%PDF-1.4\n% فاتورة تجريبية\n%%EOF');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const page = (q) => req('GET', `/admin/project-revenue?${q}`);

test('الفترة: الربع والسنة', () => {
  assert.deepEqual(P.range(2026, '1'), { from: '2026-01-01', to: '2026-03-31' });
  assert.deepEqual(P.range(2026, '4'), { from: '2026-10-01', to: '2026-12-31' });
  assert.deepEqual(P.range(2024, '1'), { from: '2024-01-01', to: '2024-03-31' });
  assert.deepEqual(P.range(2026, 'all'), { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(P.quarterOf('2026-05-20'), 2);
});

test('إيرادات المشاريع: المتاجر والمانحون وإحسان', async () => {
  let r = await req('GET', '/admin/project-revenue');
  assert.equal(r.status, 302); // يحتاج تسجيل دخول
  await req('GET', '/setup');
  r = await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);

  // الصفحة في القائمة، والمؤسسات المانحة الأولى موجودة
  r = await page(`tab=stores&year=${YEAR}&quarter=1`);
  assert.equal(r.status, 200);
  assert.match(r.text, /href="\/admin\/project-revenue"[^>]*>.*إيرادات المشاريع/s);
  assert.match(r.text, /متجر زد/); assert.match(r.text, /متجر سلة/); assert.match(r.text, /متجر نمو/);
  assert.equal(P.donors().length, P.DEFAULT_DONORS.length);
  assert.equal(P.DEFAULT_DONORS.length, 34);

  // المتاجر: مشروعان لمتجر زد في الربع الأول وواحد في الثاني
  const ctx = { tab: 'stores', year: String(YEAR), quarter: '1' };
  await req('POST', '/admin/project-revenue/entry', form({ ...ctx, store: 'zid', project: 'مشروع كسوة تجريبي', amount: '1,500.50', date: `${YEAR}-02-10` }));
  await req('POST', '/admin/project-revenue/entry', form({ ...ctx, store: 'zid', project: 'مشروع سلال تجريبي', amount: '٢٠٠٠', date: `10/03/${YEAR}` }));
  r = await req('POST', '/admin/project-revenue/entry', form({ ...ctx, store: 'salla', project: 'مشروع ربع ثاني', amount: '700', date: `${YEAR}-05-01` }));
  assert.match(r.location, /quarter=2/); // التاريخ خارج الربع المعروض: يعرض ربعه
  r = await req('POST', '/admin/project-revenue/entry', form({ ...ctx, store: 'zid', project: '', amount: '10', date: `${YEAR}-01-01` }));
  r = await page(`tab=stores&year=${YEAR}&quarter=1`);
  assert.match(r.text, /اكتبي اسم المشروع/);
  await req('POST', '/admin/project-revenue/entry', form({ ...ctx, store: 'zid', project: 'تاريخ خطأ', amount: '10', date: `30/02/${YEAR}` }));
  r = await page(`tab=stores&year=${YEAR}&quarter=1`);
  assert.match(r.text, /اكتبي التاريخ يوم\/شهر\/سنة/);
  assert.match(r.text, /placeholder="يوم\/شهر\/سنة"/);
  assert.match(r.text, /value="10\/03\/2026"/); // التاريخ المحفوظ يظهر يوم/شهر/سنة
  assert.match(r.text, /متجر زد — 3,500.50/);
  assert.match(r.text, /3,500.50<\/div><div class="stat-l">إجمالي متاجر — الربع الأول/);
  assert.doesNotMatch(r.text, /مشروع ربع ثاني/);
  r = await page(`tab=stores&year=${YEAR}&quarter=all`);
  assert.match(r.text, /4,200.50<\/div><div class="stat-l">إجمالي متاجر — السنة كاملة/);
  assert.match(r.text, /مشروع ربع ثاني/);

  // تعديل وحذف سطر متجر
  const zid = db.prepare("SELECT * FROM project_revenue WHERE project = 'مشروع كسوة تجريبي'").get();
  await req('POST', `/admin/project-revenue/entry/${zid.id}`, { ...ctx, project: 'مشروع كسوة معدل', amount: '1000', date: `${YEAR}-02-11` });
  assert.equal(P.getEntry(zid.id).amount, 1000);
  assert.equal(P.getEntry(zid.id).project, 'مشروع كسوة معدل');
  await req('POST', `/admin/project-revenue/entry/${zid.id}/delete`, ctx);
  assert.equal(P.getEntry(zid.id), undefined);

  // المؤسسات المانحة: مشروع بفاتورتين
  const dctx = { tab: 'donors', year: String(YEAR), quarter: 'all' };
  const donor = P.donors()[0];
  r = await req('POST', '/admin/project-revenue/entry', form({ ...dctx, donor_id: String(donor.id), project: 'مشروع دعم تجريبي', amount: '50000', date: `${YEAR}-04-14` }, [{ name: 'فاتورة 1.pdf', data: PDF }, { name: 'فاتورة 2.png', data: PNG }]));
  assert.match(r.location, new RegExp(`#donor-${donor.id}$`));
  r = await page(`tab=donors&year=${YEAR}`);
  assert.match(r.text, /50,000.00<\/div><div class="stat-l">إجمالي مؤسسات مانحة — السنة كاملة/);
  assert.match(r.text, /فاتورة 1\.pdf/); assert.match(r.text, /فاتورة 2\.png/);
  const entry = db.prepare("SELECT * FROM project_revenue WHERE project = 'مشروع دعم تجريبي'").get();
  const files = db.prepare('SELECT * FROM project_revenue_files WHERE entry_id = ?').all(entry.id);
  assert.equal(files.length, 2);
  r = await req('GET', `/admin/project-revenue/file/${files[0].id}`);
  assert.equal(r.status, 200);
  assert.ok(r.buf.equals(PDF));
  await req('POST', `/admin/project-revenue/file/${files[1].id}/delete`, dctx);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_revenue_files WHERE entry_id = ?').get(entry.id).n, 1);
  // فاتورة ليست PDF أو صورة: تُرفض ولا يُحفظ السطر
  r = await req('POST', '/admin/project-revenue/entry', form({ ...dctx, donor_id: String(donor.id), project: 'مشروع ملف خطأ', amount: '1', date: `${YEAR}-04-14` }, [{ name: 'x.xlsx', data: Buffer.from('PK\u0003\u0004') }]));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM project_revenue WHERE project = 'مشروع ملف خطأ'").get().n, 0);
  // إرفاق فاتورة لاحقاً
  await req('POST', `/admin/project-revenue/entry/${entry.id}/files`, form(dctx, [{ name: 'فاتورة 3.pdf', data: PDF }]));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_revenue_files WHERE entry_id = ?').get(entry.id).n, 2);

  // إضافة مؤسسة جديدة، ومنع التكرار، ومنع حذف مؤسسة لها مشاريع
  r = await req('POST', '/admin/project-revenue/donor', { ...dctx, name: '  مؤسسة   تجريبية جديدة ' });
  const nd = P.donorByName('مؤسسة تجريبية جديدة');
  assert.ok(nd);
  await req('POST', '/admin/project-revenue/donor', { ...dctx, name: 'مؤسسة تجريبية جديدة' });
  assert.equal(P.donors().length, P.DEFAULT_DONORS.length + 1);
  await req('POST', `/admin/project-revenue/donor/${donor.id}/delete`, dctx);
  assert.ok(P.getDonor(donor.id));
  await req('POST', `/admin/project-revenue/donor/${nd.id}`, { ...dctx, name: 'مؤسسة تجريبية معدلة' });
  assert.equal(P.getDonor(nd.id).name, 'مؤسسة تجريبية معدلة');
  await req('POST', `/admin/project-revenue/donor/${nd.id}/delete`, dctx);
  assert.equal(P.getDonor(nd.id), undefined);
  assert.equal(P.donors().length, P.DEFAULT_DONORS.length);

  // منصة إحسان
  const ictx = { tab: 'ihsan', year: String(YEAR), quarter: 'all' };
  await req('POST', '/admin/project-revenue/entry', form({ ...ictx, project: 'مشروع مقبول في إحسان', amount: '12000', date: `${YEAR}-03-06` }, [{ name: 'فاتورة إحسان.pdf', data: PDF }]));
  r = await page(`tab=ihsan&year=${YEAR}`);
  assert.match(r.text, /مشروع مقبول في إحسان/);
  assert.match(r.text, /12,000.00<\/div><div class="stat-l">إجمالي منصة إحسان/);
  // الإجمالي العام للصفحات الثلاث: متاجر 2,700 + مانحون 50,000 + إحسان 12,000
  assert.match(r.text, /64,700.00<\/div><div class="stat-l">إجمالي إيرادات المشاريع/);

  // كل تعديل في سجل التغييرات
  const n = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'project_revenue'").get().n;
  assert.ok(n >= 10);
});
