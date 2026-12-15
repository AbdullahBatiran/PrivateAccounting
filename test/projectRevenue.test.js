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
const page = (q) => req('GET', `/project-revenue?${q}`);

test('الفترة: الربع والسنة', () => {
  assert.deepEqual(P.range(2026, '1'), { from: '2026-01-01', to: '2026-03-31' });
  assert.deepEqual(P.range(2026, '4'), { from: '2026-10-01', to: '2026-12-31' });
  assert.deepEqual(P.range(2024, '1'), { from: '2024-01-01', to: '2024-03-31' });
  assert.deepEqual(P.range(2026, 'all'), { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(P.quarterOf('2026-05-20'), 2);
});

test('إيرادات المشاريع: المتاجر والمانحون وإحسان', async () => {
  let r = await req('GET', '/project-revenue');
  assert.equal(r.status, 302); // يحتاج تسجيل دخول
  await req('GET', '/setup');
  r = await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);

  // الصفحة في القائمة، والمؤسسات المانحة الأولى موجودة
  r = await page(`tab=stores&year=${YEAR}&quarter=1`);
  assert.equal(r.status, 200);
  assert.match(r.text, /href="\/project-revenue"[^>]*>.*إيرادات المشاريع/s);
  assert.match(r.text, /متجر زد/); assert.match(r.text, /متجر سلة/); assert.match(r.text, /متجر نمو/);
  assert.equal(P.donors().length, P.DEFAULT_DONORS.length);
  assert.equal(P.DEFAULT_DONORS.length, 34);

  // المتاجر: مشروعان لمتجر زد في الربع الأول وواحد في الثاني
  const ctx = { tab: 'stores', year: String(YEAR), quarter: '1' };
  await req('POST', '/project-revenue/entry', form({ ...ctx, store: 'zid', project: 'مشروع كسوة تجريبي', amount: '1,500.50', date: `${YEAR}-02-10` }));
  await req('POST', '/project-revenue/entry', form({ ...ctx, store: 'zid', project: 'مشروع سلال تجريبي', amount: '٢٠٠٠', date: `10/03/${YEAR}` }));
  r = await req('POST', '/project-revenue/entry', form({ ...ctx, store: 'salla', project: 'مشروع ربع ثاني', amount: '700', date: `${YEAR}-05-01` }));
  assert.match(r.location, /quarter=2/); // التاريخ خارج الربع المعروض: يعرض ربعه
  r = await req('POST', '/project-revenue/entry', form({ ...ctx, store: 'zid', project: '', amount: '10', date: `${YEAR}-01-01` }));
  r = await page(`tab=stores&year=${YEAR}&quarter=1`);
  assert.match(r.text, /اكتبي اسم المشروع/);
  await req('POST', '/project-revenue/entry', form({ ...ctx, store: 'zid', project: 'تاريخ خطأ', amount: '10', date: `30/02/${YEAR}` }));
  r = await page(`tab=stores&year=${YEAR}&quarter=1`);
  assert.match(r.text, /اكتبي التاريخ يوم\/شهر\/سنة/);
  assert.match(r.text, /placeholder="يوم\/شهر\/سنة"/);
  assert.match(r.text, /<td dir="ltr">10\/03\/2026<\/td>/); // التاريخ المحفوظ يظهر يوم/شهر/سنة
  // السطر يُعرض نصاً مع أيقونة تعديل؛ الضغط عليها يفتح السطر للتعديل
  const sal = db.prepare("SELECT id FROM project_revenue WHERE project = 'مشروع سلال تجريبي'").get().id;
  assert.match(r.text, new RegExp(`href="/project-revenue\\?tab=stores&amp;year=${YEAR}&amp;quarter=1&edit=${sal}#row-${sal}" title="تعديل المشروع"`));
  assert.doesNotMatch(r.text, /name="project" form="e-/);
  const ed = await page(`tab=stores&year=${YEAR}&quarter=1&edit=${sal}`);
  assert.match(ed.text, new RegExp(`<tr id="row-${sal}" class="pr-editing">`));
  assert.match(ed.text, /name="date" form="e-\d+" value="10\/03\/2026"/);
  assert.match(r.text, /متجر زد — 3,500.50/);
  assert.match(r.text, /3,500.50<\/div><div class="stat-l">إجمالي متاجر — الربع الأول/);
  assert.doesNotMatch(r.text, /مشروع ربع ثاني/);
  r = await page(`tab=stores&year=${YEAR}&quarter=all`);
  assert.match(r.text, /4,200.50<\/div><div class="stat-l">إجمالي متاجر — السنة كاملة/);
  assert.match(r.text, /مشروع ربع ثاني/);

  // تعديل وحذف سطر متجر
  const zid = db.prepare("SELECT * FROM project_revenue WHERE project = 'مشروع كسوة تجريبي'").get();
  await req('POST', `/project-revenue/entry/${zid.id}`, { ...ctx, project: 'مشروع كسوة معدل', amount: '1000', date: `${YEAR}-02-11` });
  assert.equal(P.getEntry(zid.id).amount, 1000);
  assert.equal(P.getEntry(zid.id).project, 'مشروع كسوة معدل');
  await req('POST', `/project-revenue/entry/${zid.id}/delete`, ctx);
  assert.equal(P.getEntry(zid.id), undefined);

  // المؤسسات المانحة: مشروع بفاتورتين
  const dctx = { tab: 'donors', year: String(YEAR), quarter: 'all' };
  const donor = P.donors()[0];
  r = await req('POST', '/project-revenue/entry', form({ ...dctx, donor_id: String(donor.id), project: 'مشروع دعم تجريبي', amount: '50000', date: `${YEAR}-04-14` }, [{ name: 'فاتورة 1.pdf', data: PDF }, { name: 'فاتورة 2.png', data: PNG }]));
  assert.match(r.location, new RegExp(`#donor-${donor.id}$`));
  r = await page(`tab=donors&year=${YEAR}`);
  assert.match(r.text, /50,000.00<\/div><div class="stat-l">إجمالي مؤسسات مانحة — السنة كاملة/);
  assert.match(r.text, /فاتورة 1\.pdf/); assert.match(r.text, /فاتورة 2\.png/);
  const entry = db.prepare("SELECT * FROM project_revenue WHERE project = 'مشروع دعم تجريبي'").get();
  const files = db.prepare('SELECT * FROM project_revenue_files WHERE entry_id = ?').all(entry.id);
  assert.equal(files.length, 2);
  r = await req('GET', `/project-revenue/file/${files[0].id}`);
  assert.equal(r.status, 200);
  assert.ok(r.buf.equals(PDF));
  await req('POST', `/project-revenue/file/${files[1].id}/delete`, dctx);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_revenue_files WHERE entry_id = ?').get(entry.id).n, 1);
  // فاتورة ليست PDF أو صورة: تُرفض ولا يُحفظ السطر
  r = await req('POST', '/project-revenue/entry', form({ ...dctx, donor_id: String(donor.id), project: 'مشروع ملف خطأ', amount: '1', date: `${YEAR}-04-14` }, [{ name: 'x.xlsx', data: Buffer.from('PK\u0003\u0004') }]));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM project_revenue WHERE project = 'مشروع ملف خطأ'").get().n, 0);
  // إرفاق فاتورة لاحقاً
  await req('POST', `/project-revenue/entry/${entry.id}/files`, form(dctx, [{ name: 'فاتورة 3.pdf', data: PDF }]));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_revenue_files WHERE entry_id = ?').get(entry.id).n, 2);

  // إضافة مؤسسة جديدة، ومنع التكرار، ومنع حذف مؤسسة لها مشاريع
  r = await req('POST', '/project-revenue/donor', { ...dctx, name: '  مؤسسة   تجريبية جديدة ' });
  const nd = P.donorByName('مؤسسة تجريبية جديدة');
  assert.ok(nd);
  await req('POST', '/project-revenue/donor', { ...dctx, name: 'مؤسسة تجريبية جديدة' });
  assert.equal(P.donors().length, P.DEFAULT_DONORS.length + 1);
  await req('POST', `/project-revenue/donor/${donor.id}/delete`, dctx);
  assert.ok(P.getDonor(donor.id));
  await req('POST', `/project-revenue/donor/${nd.id}`, { ...dctx, name: 'مؤسسة تجريبية معدلة' });
  assert.equal(P.getDonor(nd.id).name, 'مؤسسة تجريبية معدلة');
  await req('POST', `/project-revenue/donor/${nd.id}/delete`, dctx);
  assert.equal(P.getDonor(nd.id), undefined);
  assert.equal(P.donors().length, P.DEFAULT_DONORS.length);

  // منصة إحسان
  const ictx = { tab: 'ihsan', year: String(YEAR), quarter: 'all' };
  await req('POST', '/project-revenue/entry', form({ ...ictx, project: 'مشروع مقبول في إحسان', amount: '12000', date: `${YEAR}-03-06` }, [{ name: 'فاتورة إحسان.pdf', data: PDF }]));
  r = await page(`tab=ihsan&year=${YEAR}`);
  assert.match(r.text, /مشروع مقبول في إحسان/);
  assert.match(r.text, /12,000.00<\/div><div class="stat-l">إجمالي منصة إحسان/);
  // الإجمالي العام للصفحات الثلاث: متاجر 2,700 + مانحون 50,000 + إحسان 12,000
  assert.match(r.text, /64,700.00<\/div><div class="stat-l">إجمالي إيرادات المشاريع/);

  // الأفراد: اسم المتبرع اختياري، والتعديل والفواتير مثل باقي الصفحات، وتدخل في الإجمالي العام
  const pctx = { tab: 'persons', year: String(YEAR), quarter: 'all' };
  r = await req('POST', '/project-revenue/entry', form({ ...pctx, person: 'متبرعة تجريبية', project: 'كفالة تجريبية', amount: '١٬٥٠٠', date: `${YEAR}-04-02` }, [{ name: 'سند.pdf', data: PDF }]));
  assert.match(r.location, /tab=persons/);
  await req('POST', '/project-revenue/entry', form({ ...pctx, project: 'سقيا تجريبية', amount: '90', date: `${YEAR}-04-03` }));
  r = await page(`tab=persons&year=${YEAR}`);
  assert.match(r.text, /<h1>.*إيرادات المشاريع — أفراد/s);
  assert.match(r.text, /متبرعة تجريبية/); assert.match(r.text, /سند\.pdf/); assert.match(r.text, /بلا فاتورة/);
  assert.match(r.text, /1,590.00<\/div><div class="stat-l">إجمالي أفراد/);
  assert.match(r.text, /66,290.00<\/div><div class="stat-l">إجمالي إيرادات المشاريع/);
  const pe = db.prepare("SELECT * FROM project_revenue WHERE project = 'سقيا تجريبية'").get();
  assert.deepEqual([pe.section, pe.person], ['person', null]);
  await req('POST', `/project-revenue/entry/${pe.id}`, { ...pctx, person: 'متبرع ثانٍ', project: 'سقيا تجريبية', amount: '100', date: `${YEAR}-04-03` });
  assert.deepEqual([P.getEntry(pe.id).person, P.getEntry(pe.id).amount], ['متبرع ثانٍ', 100]);
  assert.match(db.prepare("SELECT summary FROM audit_log WHERE action = 'project_revenue' ORDER BY id DESC").get().summary, /أفراد.*المتبرع: — ← متبرع ثانٍ/);
  // الاسم لا يظهر في الصفحات الأخرى
  assert.doesNotMatch((await page(`tab=ihsan&year=${YEAR}`)).text, /اسم المتبرع/);

  // كل تعديل في سجل التغييرات
  const n = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'project_revenue'").get().n;
  assert.ok(n >= 10);
});

test('فلترة المؤسسات المانحة، وتصدير Excel بإجماليات كل صفحة، والرابط القديم', async () => {
  const XLSX = (await import('xlsx')).default;
  const donor = P.donors()[0];
  const other = P.donors()[1];
  let r = await page(`tab=donors&year=${YEAR}&quarter=all&donor=${donor.id}`);
  assert.match(r.text, /فلترة باسم المؤسسة/);
  assert.match(r.text, new RegExp(`<option value="${donor.id}" selected>`));
  assert.match(r.text, new RegExp(`id="donor-${donor.id}"`));
  assert.doesNotMatch(r.text, new RegExp(`id="donor-${other.id}"`));
  assert.match(r.text, /إلغاء الفلترة/);
  // الإضافة من صفحة مفلترة ترجع لنفس الفلترة
  r = await req('POST', '/project-revenue/entry', form({ tab: 'donors', year: String(YEAR), quarter: 'all', donor: String(donor.id), donor_id: String(donor.id), project: 'مشروع ثان', amount: '5000', date: `${YEAR}-06-01` }));
  assert.match(r.location, new RegExp(`donor=${donor.id}#donor-${donor.id}$`));
  // بدون فلترة: كل المؤسسات
  r = await page(`tab=donors&year=${YEAR}&quarter=all`);
  assert.match(r.text, new RegExp(`id="donor-${other.id}"`));

  r = await req('GET', `/project-revenue/excel?year=${YEAR}&quarter=all`);
  assert.equal(r.status, 200);
  assert.match(r.type, /spreadsheetml/);
  const wb = XLSX.read(r.buf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['الملخص', 'متاجر', 'مؤسسات مانحة', 'منصة إحسان', 'أفراد']);
  const text = (n) => XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1 }).flat().filter((x) => x !== undefined && x !== '');
  const sm = text('الملخص');
  assert.ok(sm.includes('إجمالي إيرادات المشاريع'));
  assert.ok(sm.includes(55000), 'إجمالي المؤسسات المانحة');
  assert.ok(sm.includes(71300), 'الإجمالي العام');
  assert.ok(sm.includes(donor.name));
  const dn = text('مؤسسات مانحة');
  assert.ok(dn.includes(`إجمالي ${donor.name}`));
  assert.ok(dn.includes('مشروع دعم تجريبي') && dn.includes('مشروع ثان'));
  assert.ok(text('متاجر').includes('إجمالي متجر زد'));
  assert.ok(text('منصة إحسان').includes('مشروع مقبول في إحسان'));
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'export_excel' AND summary LIKE '%إيرادات المشاريع%'").get().n >= 1);

  // ورقة الأفراد: اسم المتبرع لكل سطر، والإجمالي بمعادلة
  const pn = text('أفراد');
  for (const x of ['اسم المتبرع', 'متبرعة تجريبية', 'كفالة تجريبية', 'الإجمالي العام', 1600]) assert.ok(pn.includes(x), String(x));
  const smRows = XLSX.utils.sheet_to_json(wb.Sheets['الملخص'], { header: 1 }).map((x) => x.filter((y) => y !== undefined && y !== ''));
  assert.deepEqual(smRows.find((x) => x[0] === 'أفراد'), ['أفراد', 2, 1600]);
  assert.equal(wb.Sheets['الملخص'].D15.f, 'SUM(D11:D14)'); // الصفحات الأربع (القالب يزيح الصفوف للترويسة)

  // الرابط القديم تحت /admin يحوّل للجديد
  r = await req('GET', `/admin/project-revenue?tab=ihsan`);
  assert.equal(r.status, 301);
  assert.equal(r.location, '/project-revenue?tab=ihsan');
});

test('إيرادات المشاريع مستقلة: لا تدخل في الإيرادات ولا التقرير المالي ولا البنك ولا أي جزء آخر', async () => {
  const { default: fsm } = await import('node:fs');
  const { default: pathm } = await import('node:path');
  // الإضافة والتعديل والحذف لا تغيّر أي جدول غير جداولها وسجل التغييرات والجلسة
  const own = new Set(['project_revenue', 'project_revenue_files', 'project_donors', 'audit_log', 'sessions', 'sqlite_sequence']);
  const snap = () => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((x) => x.name).filter((n) => !own.has(n)).map((n) => [n, JSON.stringify(db.prepare(`SELECT * FROM "${n}"`).all())]));
  const before_ = snap();
  const ctx = { year: String(YEAR), quarter: 'all' };
  for (const extra of [{ tab: 'stores', store: 'zid' }, { tab: 'donors', donor_id: String(P.donors()[0].id) }, { tab: 'ihsan' }, { tab: 'persons', person: 'متبرع' }]) {
    await req('POST', '/project-revenue/entry', form({ ...ctx, ...extra, project: 'مشروع مستقل تجريبي', amount: '987654.32', date: `${YEAR}-05-05` }));
  }
  const added = db.prepare("SELECT id, section FROM project_revenue WHERE project = 'مشروع مستقل تجريبي'").all();
  assert.deepEqual(added.map((x) => x.section), ['store', 'donor', 'ihsan', 'person']);
  assert.deepEqual(snap(), before_);
  await page(`tab=persons&year=${YEAR}`); // رسائل «أُضيف مشروع» تظهر مرة واحدة هنا
  for (const u of [`/admin/report?year=${YEAR}`, '/admin', `/admin/income?year=${YEAR}`, `/admin/budget?year=${YEAR}`]) assert.doesNotMatch((await req('GET', u)).text, /987,654|مشروع مستقل تجريبي/, u);
  for (const x of added) await req('POST', `/project-revenue/entry/${x.id}/delete`, { ...ctx });
  // ولا ملف آخر في النظام يقرأ جداولها أو يستورد حساباتها
  const allowed = new Set(['src/projectRevenue.js', 'src/projectRevenueOut.js', 'src/routes/projectRevenue.js']);
  for (const f of fsm.readdirSync('src', { recursive: true })) {
    const rel = `src/${String(f).split(pathm.sep).join('/')}`;
    if (!rel.endsWith('.js') || allowed.has(rel)) continue;
    assert.doesNotMatch(fsm.readFileSync(rel, 'utf8'), /\b(FROM|JOIN|INTO|UPDATE)\s+(project_revenue|project_donors)|projectRevenue(Out)?\.js/, rel);
  }
});

test('حساب «تنمية الموارد»: يفتح إيرادات المشاريع فقط', async () => {
  // مستخدمة بصلاحية إيرادات المشاريع (بدون فروع)، وأخرى بدونها
  await req('GET', '/admin/users/new');
  let r = await req('POST', '/admin/users/new', { full_name: 'تنمية الموارد', username: 'tanmia-test', role: 'uploader', password: 'Temp12345', is_active: '1', can_project_revenue: '1' });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const u = db.prepare("SELECT * FROM users WHERE username = 'tanmia-test'").get();
  assert.equal(u.can_project_revenue, 1);
  assert.match(db.prepare("SELECT details FROM audit_log WHERE action = 'user_create' ORDER BY id DESC").get()?.details || '', /إيرادات المشاريع/);
  // بدون فروع ولا صلاحية: مرفوض كما كان
  await req('GET', '/admin/users/new');
  r = await req('POST', '/admin/users/new', { full_name: 'بلا صلاحية', username: 'nobody-test', role: 'uploader', password: 'Temp12345', is_active: '1' });
  assert.equal(r.status, 400);

  cookie = ''; csrf = '';
  await req('GET', '/login');
  r = await req('POST', '/login', { username: 'tanmia-test', password: 'Temp12345' });
  await req('GET', '/account/password');
  await req('POST', '/account/password', { current: 'Temp12345', password: 'Tanmia12345', password2: 'Tanmia12345' });
  r = await req('GET', '/');
  assert.equal(r.location, '/project-revenue');
  r = await page(`tab=donors&year=${YEAR}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /href="\/project-revenue"[^>]*>.*إيرادات المشاريع/s);
  assert.doesNotMatch(r.text, /href="\/admin\/report"/);
  r = await req('GET', `/project-revenue/excel?year=${YEAR}`);
  assert.equal(r.status, 200);
  // تضيف وتعدّل
  r = await req('POST', '/project-revenue/entry', form({ tab: 'ihsan', year: String(YEAR), quarter: 'all', project: 'مشروع من تنمية الموارد', amount: '300', date: `${YEAR}-07-01` }));
  assert.equal(r.status, 302);
  assert.ok(db.prepare("SELECT id FROM project_revenue WHERE project = 'مشروع من تنمية الموارد'").get());
  // باقي صفحات الإدارة ممنوعة
  for (const u2 of ['/admin/report', '/admin/users', '/admin/backups']) assert.equal((await req('GET', u2)).status, 403, u2);
});
