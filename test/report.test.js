process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار التقرير المالي: كل رفع يدخل التقرير تلقائياً، وأمر الصرف يرتبط بفاتورته. التشغيل: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-rep-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const now = new Date();
const YEAR = now.getUTCFullYear();
const CUR = `${YEAR}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const XLSX = (await import('xlsx')).default;

let server;
let base;
before(async () => {
  authMod.initSetupCode();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  try { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ويندوز قد يمنع حذف الملف المفتوح */ }
});

function client() {
  let cookie = '';
  let csrf = '';
  const c = {
    async req(method, url, { form, body, accept, type: bodyType } = {}) {
      const h = {};
      if (cookie) h.cookie = cookie;
      if (accept) h.accept = accept;
      if (bodyType === 'form') h['content-type'] = 'application/x-www-form-urlencoded';
      let payload = body;
      if (form) {
        h['content-type'] = 'application/x-www-form-urlencoded';
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries({ _csrf: csrf, ...form })) for (const item of [].concat(v)) sp.append(k, item);
        payload = sp.toString();
      }
      const res = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
      for (const s of res.headers.getSetCookie?.() || []) {
        const [kv] = s.split(';');
        if (kv.startsWith('sid=')) cookie = kv.endsWith('=') ? '' : kv;
      }
      const type = res.headers.get('content-type') || '';
      const buf = Buffer.from(await res.arrayBuffer());
      const text = type.includes('text') || type.includes('json') ? buf.toString('utf8') : '';
      const m = text.match(/name="_csrf" value="([^"]+)"/);
      if (m) csrf = m[1];
      return { status: res.status, location: res.headers.get('location'), text, buf };
    },
    get: (url) => c.req('GET', url),
    post: (url, form) => c.req('POST', url, { form }),
    async upload(fields, name = 'فاتورة.pdf') {
      const fd = new FormData();
      fd.append('_csrf', csrf);
      for (const [k, v] of Object.entries({ confirm_dup: '1', ...fields })) fd.append(k, v); // التكرار يُختبر وحده
      fd.append('files', new Blob([PDF], { type: 'application/pdf' }), name);
      const r = await c.req('POST', '/upload', { body: fd, accept: 'application/json' });
      return { ...r, json: r.text ? JSON.parse(r.text) : null };
    },
  };
  return c;
}

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
const admin = client();
const dar = client(); // موظفة دار الرياض
const ids = {};
const entries = () => db.prepare('SELECT * FROM expense_entries ORDER BY id').all();

test('تجهيز: مشرف، دار الرياض، وموظفة مرتبطة بها', async () => {
  await admin.get('/setup');
  let r = await admin.post('/setup', { code: authMod.setupCode, full_name: 'المشرف', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);
  await admin.get('/admin/settings');
  await admin.post('/admin/cities', { name: 'دار الرياض' });
  ids.city = db.prepare(`SELECT id FROM cities WHERE name = 'دار الرياض'`).get().id;
  await admin.post('/admin/branches', { city_id: ids.city, name: 'العهد' });
  ids.branch = db.prepare('SELECT id FROM branches WHERE city_id = ?').get(ids.city).id;
  await admin.get('/admin/users/new');
  r = await admin.post('/admin/users/new', { full_name: 'نورة', username: 'noura', role: 'uploader', password: 'Temp12345', is_active: '1', branch_ids: [String(ids.branch)] });
  assert.equal(r.status, 302);
  await dar.get('/login');
  await dar.post('/login', { username: 'noura', password: 'Temp12345' });
  await dar.get('/account/password');
  r = await dar.post('/account/password', { current: 'Temp12345', password: 'Noura12345', password2: 'Noura12345' });
  assert.equal(r.status, 302);
});

test('إنشاء مجلد أوامر الصرف مع المدن (مرة واحدة)', async () => {
  let r = await admin.get('/admin/report');
  assert.equal(r.status, 200);
  assert.match(r.text, /إنشاء مجلد أوامر الصرف/);
  r = await admin.post('/admin/report/orders-folder', {});
  assert.equal(r.status, 302);
  await admin.get('/admin/report');
  await admin.post('/admin/report/orders-folder', {});
  const cities = db.prepare(`SELECT id FROM cities WHERE name = 'أوامر الصرف'`).all();
  assert.equal(cities.length, 1);
  ids.ordersBranch = db.prepare('SELECT id FROM branches WHERE city_id = ?').get(cities[0].id).id;
  r = await admin.get('/admin/report');
  assert.doesNotMatch(r.text, /إنشاء مجلد أوامر الصرف/);
});

test('الرفع يتطلب بيانات الصرف، ولا يقبل شهراً خارج سنوات النظام', async () => {
  await dar.get('/upload');
  // فرع العهد: يُطلب اسم الشخص المحوَّل له، ومبلغ التحويل، وتاريخه (سبب الصرف غير مطلوب من الدار)
  let r = await dar.upload({ branch_id: String(ids.branch), period: CUR, amount: '100', expense_date: `${YEAR}-01-05` });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /اسم الشخص المحوَّل له/);
  r = await dar.upload({ branch_id: String(ids.branch), period: CUR, payee: 'نودا', expense_date: `${YEAR}-01-05` });
  assert.match(r.json.error, /مبلغ التحويل/);
  r = await dar.upload({ branch_id: String(ids.branch), period: CUR, payee: 'نودا', amount: '100' });
  assert.match(r.json.error, /تاريخ التحويل/);
  r = await dar.upload({ branch_id: String(ids.branch), period: `${YEAR - 1}-12`, expense_reason: 'إعاشة', payee: 'نودا', amount: '5', expense_date: `${YEAR}-01-05` });
  assert.match(r.json.error, /غير متاح/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM submissions').get().n, 0);
});

test('فاتورة الدار تدخل التقرير "بانتظار أمر الصرف"، وأمر الصرف المطابق يكملها', async () => {
  await dar.get('/upload');
  let r = await dar.upload({
    branch_id: String(ids.branch), period: CUR, payee: 'شركة نودا للتجارة', amount: '1092.5', expense_date: `${YEAR}-01-05`,
  }, 'فاتورة نودا.pdf');
  assert.equal(r.status, 200, r.text);
  ids.invoice = r.json.id;
  assert.equal(entries().length, 1);
  assert.equal(entries()[0].invoice_submission_id, ids.invoice);
  assert.equal(entries()[0].order_submission_id, null);
  r = await admin.get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /عهدة دار الرياض \(شركة نودا للتجارة\)/, 'سبب افتراضي من الفرع والدار');
  assert.match(r.text, /بانتظار أمر الصرف/);

  // أمر صرف بدون سبب الصرف يُرفض
  await admin.get('/upload');
  r = await admin.upload({ branch_id: String(ids.ordersBranch), period: CUR, payee: 'شركة نودا للتجارة', amount: '1092.5', expense_date: `${YEAR}-01-07` });
  assert.match(r.json.error, /سبب الصرف/);
  // أمر الصرف: نفس الجهة (بمسافات وتاء مختلفة) ونفس المبلغ → يرتبط بنفس السطر، وسببه هو الرسمي في التقرير
  r = await admin.upload({
    branch_id: String(ids.ordersBranch), period: CUR, expense_type: 'قيود يومية', expense_reason: 'إعاشة دار الرياض', payee: ' شركة  نودا للتجاره ',
    amount: '1,092.50', expense_date: `${YEAR}-01-07`,
  }, 'أمر صرف نودا.pdf');
  assert.equal(r.status, 200, r.text);
  ids.order = r.json.id;
  assert.equal(entries().length, 1, 'لا يُنشأ سطر جديد');
  assert.equal(entries()[0].order_submission_id, ids.order);
  r = await admin.get(`/admin/report?year=${YEAR}&status=ready`);
  assert.match(r.text, /شركة نودا للتجارة/);
  assert.match(r.text, new RegExp(`href="/submissions/${ids.invoice}"`));
  assert.match(r.text, new RegExp(`href="/submissions/${ids.order}"`));

  // أمر صرف بمبلغ مختلف → سطر جديد "بانتظار الفاتورة"
  r = await admin.upload({
    branch_id: String(ids.ordersBranch), period: CUR, expense_reason: 'فندق دار الرياض', payee: 'فندق الجوهرة',
    amount: '8400', expense_date: `${YEAR}-01-06`,
  }, 'أمر صرف فندق.pdf');
  assert.equal(entries().length, 2);
  r = await admin.get(`/admin/report?year=${YEAR}&status=no_invoice`);
  assert.match(r.text, /فندق دار الرياض \(فندق الجوهرة\)/);
  // ثم فاتورته من الدار → تكتمل
  r = await dar.upload({
    branch_id: String(ids.branch), period: CUR, payee: 'فندق الجوهرة',
    amount: '8400', expense_date: `${YEAR}-01-06`,
  }, 'فاتورة فندق.pdf');
  assert.equal(entries().length, 2);
  assert.ok(entries().every((e) => e.invoice_submission_id && e.order_submission_id));
});

test('الواجهة تعرض التقرير، والتصدير بنفس أعمدة Google Sheets', async () => {
  let r = await admin.get(`/admin?year=${YEAR}`);
  assert.match(r.text, /التقرير المالي لجمعية حماية الأسرة/);
  assert.doesNotMatch(r.text, /إعاشة دار الرياض/); // لوحة المتابعة: الأرقام فقط، والعمليات في صفحة التقرير
  r = await admin.get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /إعاشة دار الرياض/);
  r = await admin.get(`/admin/report/export.xlsx?year=${YEAR}`);
  assert.equal(r.status, 200);
  const wb = XLSX.read(r.buf, { type: 'buffer' });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets['المصروفات'], { header: 1 });
  assert.deepEqual(rows[0].slice(0, 11), ['النوع', 'اسم الصرف', 'المبلغ', 'التاريخ', 'فاتورة', 'أمر صرف', 'البنك', 'إيصال', 'الحالة', 'مرفقات إضافية', 'الشهر']);
  const noda = rows.find((x) => x[1] === 'إعاشة دار الرياض (شركة نودا للتجارة)');
  assert.equal(noda[2], 1092.5);
  assert.equal(noda[4], 'فاتورة نودا.pdf');
  assert.equal(noda[5], 'أمر صرف نودا.pdf');
  assert.equal(noda[8], 'بانتظار التقييد', 'لا تكتمل قبل التقييد');
  assert.equal(noda[10], 'يناير');
  assert.equal(rows.at(-1)[2], 1092.5 + 8400, 'سطر الإجمالي');
});

test('حذف الفاتورة يُظهر السطر ناقصاً، والموظفة لا ترى التقرير', async () => {
  await admin.get(`/submissions/${ids.invoice}`);
  let r = await admin.post(`/submissions/${ids.invoice}/delete`, {});
  assert.equal(r.status, 302);
  r = await admin.get(`/admin/report?year=${YEAR}&status=no_invoice`);
  assert.match(r.text, /إعاشة دار الرياض/);
  r = await dar.get('/admin/report');
  assert.equal(r.status, 403);
  r = await dar.get('/admin/report/export.xlsx');
  assert.equal(r.status, 403);
});

test('قراءة بيانات أمر الصرف من نص الملف', async () => {
  const { parseOrderLines, parseDate, parseMoney } = await import('../src/orderReader.js');
  const lines = ['اعتماد أمر صرف', 'برجاء التكرم لمن يلزم بصرف المبلغ من حساب الجمعية بعد اعتمادنا لما ورد أدناه:',
    'اسم الجهة عمر الشمري', 'قسم الصرف الإدارة', 'سبب الصرف عهدة دار حفر الباطن', 'المبلغ ٣٠٠٠ ريال', 'طريقة الدفع حوالة', 'تاريخ العملية ٢٠٢٦/٨/٢٧'];
  assert.deepEqual(parseOrderLines(lines), { payee: 'عمر الشمري', expense_reason: 'عهدة دار حفر الباطن', amount: 3000, expense_date: '2026-08-27' });
  assert.equal(parseDate('27/8/2026'), '2026-08-27');
  assert.equal(parseDate('2026/2/30'), '');
  assert.equal(parseMoney('١٢٬٥٠٠٫٥ ريال'), 12500.5);
  // "لا" و"الله" المقلوبة من بعض ملفات PDF، والنص السليم لا يتغير
  const { fixLamAlef } = await import('../src/orderReader.js');
  assert.equal(fixLamAlef('نجالء أحمد'), 'نجلاء أحمد');
  assert.equal(fixLamAlef('وفاء عبدهللا'), 'وفاء عبدالله');
  assert.equal(fixLamAlef('راتب طباخه االحساء'), 'راتب طباخه الأحساء');
  assert.equal(fixLamAlef('الخدمات االجتماعية األمنية'), 'الخدمات الاجتماعية الأمنية');
  for (const ok of ['خالد صالح الحربي', 'عبدالله', 'نجلاء', 'الأحساء', 'سالم العلي', 'الإشراف']) assert.equal(fixLamAlef(ok), ok);
  // ملف PDF بلا نص (ممسوح) أو ليس PDF: ترجع رسالة لكتابة البيانات يدوياً ولا يُحفظ شيء
  await admin.get('/upload');
  const before = db.prepare('SELECT COUNT(*) n FROM submissions').get().n;
  for (const [name, data, re] of [['أمر.pdf', PDF, /يدوياً/], ['صورة.png', Buffer.from('iVBORw0KGgo=', 'base64'), /ليس PDF/]]) {
    const fd = new FormData();
    fd.append('_csrf', (await admin.get('/upload')).text.match(/name="_csrf" value="([^"]+)"/)[1]);
    fd.append('file', new Blob([data]), name);
    const r = await admin.req('POST', '/upload/extract', { body: fd, accept: 'application/json' });
    assert.equal(r.status, 200, r.text);
    const j = JSON.parse(r.text);
    assert.equal(j.ok, true);
    assert.equal(j.found, 0);
    assert.match(j.message, re);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM submissions').get().n, before);
  const fd = new FormData();
  fd.append('file', new Blob([PDF]), 'x.pdf');
  const r = await admin.req('POST', '/upload/extract', { body: fd, accept: 'application/json' });
  assert.equal(r.status, 403, 'بدون CSRF يُرفض');
});

test('التقييد في قيود يجعل العملية مكتملة، والأعمدة اليدوية تُحفظ وتُسجَّل', async () => {
  const entry = db.prepare('SELECT id FROM expense_entries WHERE order_submission_id = ?').get(ids.order).id;
  const csrf = (await admin.get(`/admin/report?year=${YEAR}`)).text.match(/data-report-csrf value="([^"]+)"/)[1];
  const upd = async (entity, id, field, value) => {
    const r = await admin.req('POST', `/admin/report/${entity}/${id}/update`, { body: new URLSearchParams({ _csrf: csrf, field, value }).toString(), accept: 'application/json', type: 'form' });
    return JSON.parse(r.text);
  };
  let j = await upd('expense', entry, 'bank', 'البلاد');
  assert.equal(j.ok, true);
  await upd('expense', entry, 'receipt', 'شيك رقم 3499');
  await upd('expense', entry, 'notes', 'تمت المراجعة');
  await upd('expense', entry, 'posted_ref', 'JE-0012');
  j = await upd('expense', entry, 'posted', '1');
  assert.equal(j.status.key, 'complete');
  assert.equal(j.status.label, 'مكتمل (مقيّد)');
  j = await upd('expense', entry, 'nope', 'x');
  assert.equal(j.ok, false, 'حقل غير مسموح');
  const e = db.prepare('SELECT * FROM expense_entries WHERE id = ?').get(entry);
  assert.equal(e.bank, 'البلاد');
  assert.equal(e.receipt, 'شيك رقم 3499');
  assert.equal(e.posted_ref, 'JE-0012');
  assert.ok(e.posted_at);
  const acts = db.prepare(`SELECT action FROM audit_log WHERE entity_type = 'expense' AND entity_id = ?`).all(entry).map((x) => x.action);
  assert.ok(acts.includes('expense_posted') && acts.includes('report_update'));
  const r = await admin.get(`/admin/report?year=${YEAR}&status=complete`);
  assert.match(r.text, /إعاشة دار الرياض/);
  assert.match(r.text, /value="JE-0012"/);
});

test('الإيرادات والخدمات التطوعية: إضافة وتعديل ومرفقات وحذف، والتصدير بثلاث أوراق', async () => {
  await admin.get(`/admin/report?tab=revenues&year=${YEAR}`);
  let r = await admin.post('/admin/report/revenue/new', { back: `/admin/report?tab=revenues&year=${YEAR}` });
  assert.equal(r.status, 302);
  const rev = db.prepare('SELECT id FROM revenues ORDER BY id DESC').get().id;
  assert.match(r.location, new RegExp(`#revenue-${rev}$`));
  const page = await admin.get(`/admin/report?tab=revenues&year=${YEAR}`);
  const csrf = page.text.match(/data-report-csrf value="([^"]+)"/)[1];
  const upd = async (entity, id, field, value) => JSON.parse((await admin.req('POST', `/admin/report/${entity}/${id}/update`, { body: new URLSearchParams({ _csrf: csrf, field, value }).toString(), accept: 'application/json', type: 'form' })).text);
  assert.equal((await upd('revenue', rev, 'name', 'تبرع شركة الخير')).ok, true);
  assert.equal((await upd('revenue', rev, 'amount', '٥٠٬٠٠٠')).value, 50000);
  const d = await upd('revenue', rev, 'date', `${YEAR}-03-10`);
  assert.equal(d.month, 'مارس');
  assert.equal((await upd('revenue', rev, 'date', '2027-13-40')).ok, false);
  await upd('revenue', rev, 'status', 'مكتمل');

  // مرفق إيصال للإيراد
  const fd = new FormData();
  fd.append('_csrf', csrf); fd.append('back', `/admin/report?tab=revenues&year=${YEAR}`);
  fd.append('entity', 'revenue'); fd.append('id', String(rev)); fd.append('field', 'receipt');
  fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'إيصال تبرع.pdf');
  r = await admin.req('POST', '/admin/report/files', { body: fd });
  assert.equal(r.status, 302);
  const file = db.prepare(`SELECT * FROM report_files WHERE entity_type = 'revenue' AND entity_id = ?`).get(rev);
  assert.equal(file.original_name, 'إيصال تبرع.pdf');
  r = await admin.get(`/admin/report/files/${file.id}`);
  assert.equal(r.status, 200);
  r = await dar.get(`/admin/report/files/${file.id}`);
  assert.equal(r.status, 403, 'الموظفة لا ترى مرفقات التقرير');

  // خدمة تطوعية
  await admin.get(`/admin/report?tab=volunteers&year=${YEAR}`);
  await admin.post('/admin/report/volunteer/new', { back: '/admin/report?tab=volunteers' });
  const vol = db.prepare('SELECT id FROM volunteer_services ORDER BY id DESC').get().id;
  await upd('volunteer', vol, 'volunteer', 'متطوعة تجربة');
  await upd('volunteer', vol, 'financial_return', '12000');
  await upd('volunteer', vol, 'hours', '120');
  await upd('volunteer', vol, 'date', `${YEAR}-06-30`);
  await upd('volunteer', vol, 'department', 'قسم المالية');
  // لوحة المتابعة: إجمالي الإيرادات والعائد المالي من التطوع لنفس السنة
  r = await admin.get(`/admin?year=${YEAR}`);
  assert.match(r.text, /50,000\.00<\/div><div class="stat-l">إجمالي الإيرادات/);
  assert.match(r.text, /12,000\.00<\/div><div class="stat-l">إجمالي العائد المالي من التطوع/);

  r = await admin.get(`/admin/report/export.xlsx?year=${YEAR}`);
  const wb = XLSX.read(r.buf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['المصروفات', 'الإيرادات', 'الخدمات التطوعية']);
  const revRows = XLSX.utils.sheet_to_json(wb.Sheets['الإيرادات'], { header: 1 });
  assert.deepEqual(revRows[0], ['اسم الإيراد', 'المبلغ', 'التاريخ', 'البنك', 'إيصال', 'الحالة', 'الشهر', 'ملاحظات', 'مرفقات إضافية', 'التقييد', 'رقم القيد']);
  assert.equal(revRows[1][0], 'تبرع شركة الخير');
  assert.equal(revRows[1][1], 50000);
  assert.match(revRows[1][4], /إيصال تبرع\.pdf/);
  const volRows = XLSX.utils.sheet_to_json(wb.Sheets['الخدمات التطوعية'], { header: 1 });
  assert.equal(volRows[1][0], 'متطوعة تجربة');
  assert.equal(volRows[1][2], 12000);
  assert.equal(volRows[1][9], 'يونيو');

  // حذف سطر الإيراد
  await admin.get(`/admin/report?tab=revenues&year=${YEAR}`);
  r = await admin.post(`/admin/report/revenue/${rev}/delete`, { back: '/admin/report?tab=revenues' });
  assert.equal(r.status, 302);
  assert.ok(db.prepare('SELECT deleted_at FROM revenues WHERE id = ?').get(rev).deleted_at);
  r = await dar.req('POST', `/admin/report/volunteer/${vol}/update`, { body: new URLSearchParams({ field: 'notes', value: 'x' }).toString(), type: 'form' });
  assert.notEqual(r.status, 200, 'الموظفة لا تعدّل التقرير');
  assert.equal(db.prepare('SELECT notes FROM volunteer_services WHERE id = ?').get(vol).notes, null);
});

test('أوامر الصرف: ترفعها الموظفة المخوّلة فقط، ولا يطّلع عليها إلا المشرفون، وPDF فقط', async () => {
  // موظفة غير مرتبطة بأوامر الصرف لا تستطيع الرفع فيها
  let r = await dar.get('/upload');
  assert.doesNotMatch(r.text, /data-kind="order"/);
  r = await dar.upload({ branch_id: String(ids.ordersBranch), period: CUR, expense_reason: 'x', payee: 'y', amount: '5', expense_date: `${YEAR}-01-05` });
  assert.equal(r.status, 400);
  // المشرف يربطها بفرع أوامر الصرف → تستطيع الرفع
  db.prepare('INSERT INTO user_branches (user_id, branch_id) VALUES ((SELECT id FROM users WHERE username = ?), ?)').run('noura', ids.ordersBranch);
  r = await dar.get('/upload');
  assert.match(r.text, /data-kind="order"/);
  r = await dar.upload({ branch_id: String(ids.ordersBranch), period: CUR, expense_reason: 'صيانة دار الرياض', payee: 'مؤسسة الصيانة', amount: '750', expense_date: `${YEAR}-01-09` }, 'أمر صرف صيانة.pdf');
  assert.equal(r.status, 200, r.text);
  const orderId = r.json.id;
  const fileId = db.prepare('SELECT id FROM files WHERE submission_id = ?').get(orderId).id;
  // ...لكنها لا تطّلع عليه بعد الرفع
  r = await dar.get(`/submissions/${orderId}`);
  assert.equal(r.status, 404);
  r = await dar.get(`/files/${fileId}/raw`);
  assert.equal(r.status, 404);
  r = await dar.get('/my');
  assert.doesNotMatch(r.text, /صيانة دار الرياض|أمر صرف صيانة/);
  r = await dar.get(`/uploaded/${orderId}`);
  assert.doesNotMatch(r.text, /أمر صرف صيانة\.pdf/);
  // المشرف يطّلع عليه
  r = await admin.get(`/submissions/${orderId}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /أمر صرف صيانة\.pdf/);
  // صورة بدل PDF تُرفض
  const fd = new FormData();
  fd.append('_csrf', (await admin.get('/upload')).text.match(/name="_csrf" value="([^"]+)"/)[1]);
  for (const [k, v] of Object.entries({ branch_id: String(ids.ordersBranch), period: CUR, expense_reason: 'x', payee: 'y', amount: '5', expense_date: `${YEAR}-01-05` })) fd.append(k, v);
  fd.append('files', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')], { type: 'image/png' }), 'أمر.png');
  r = await admin.req('POST', '/upload', { body: fd, accept: 'application/json' });
  assert.equal(r.status, 400);
  assert.match(JSON.parse(r.text).error, /PDF/);
  // صفحة المشرف الرئيسية = التقرير المالي
  r = await admin.get('/');
  assert.equal(r.location, '/admin/report');
});

test('عدة أوامر صرف في رفعة واحدة: كل ملف إرسال مستقل، وتنبيه البيانات المكررة', async () => {
  const pdfN = (n) => Buffer.concat([PDF, Buffer.from(`\n%${n}`)]);
  const token = async () => (await admin.get('/upload')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  const send = async (fields, files) => {
    const fd = new FormData();
    fd.append('_csrf', await token());
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    for (const [name, data] of files) fd.append('files', new Blob([data], { type: 'application/pdf' }), name);
    const r = await admin.req('POST', '/upload', { body: fd, accept: 'application/json' });
    return { ...r, json: JSON.parse(r.text) };
  };
  const count = () => db.prepare('SELECT COUNT(*) n FROM submissions').get().n;
  const base = { branch_id: String(ids.ordersBranch), period: CUR };
  const orders = [
    { expense_reason: 'راتب مراقبة الأحساء', payee: 'نجلاء أحمد', amount: '2,760', expense_date: `${YEAR}-02-01` },
    { expense_reason: 'اعاشة الأحساء', payee: 'شركة عبدالله للتجارة', amount: '4719', expense_date: `${YEAR}-02-02` },
  ];
  const two = [['أمر1.pdf', pdfN(1)], ['أمر2.pdf', pdfN(2)]];
  const start = count();
  let r = await send({ ...base, orders_json: JSON.stringify(orders.slice(0, 1)) }, two);
  assert.equal(r.status, 400);
  assert.match(r.json.error, /عدد الملفات/);
  r = await send({ ...base, orders_json: JSON.stringify([orders[0], { ...orders[1], payee: '' }]) }, two);
  assert.match(r.json.error, /أمر الصرف رقم 2/);
  assert.equal(count(), start);

  r = await send({ ...base, orders_json: JSON.stringify(orders) }, two);
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.redirect, /more=1/);
  const subs = db.prepare('SELECT * FROM submissions WHERE id >= ? ORDER BY id').all(r.json.id);
  assert.deepEqual(subs.map((s) => [s.payee, s.amount, s.expense_date]), [['نجلاء أحمد', 2760, `${YEAR}-02-01`], ['شركة عبدالله للتجارة', 4719, `${YEAR}-02-02`]]);
  for (const s of subs) assert.equal(db.prepare(`SELECT COUNT(*) n FROM files WHERE submission_id = ?`).get(s.id).n, 1);
  let page = await admin.get(r.json.redirect);
  assert.match(page.text, /رُفع <b>2<\/b> أوامر صرف/);
  const firstId = subs[0].id;

  // نفس الاسم (حتى لو كُتب "نجالء") والمبلغ والتاريخ بملف آخر → تنبيه أنها مكررة، ولا يُحفظ شيء
  const again = { ...base, expense_reason: 'راتب', payee: 'نجالء  أحمد', amount: '2760', expense_date: `${YEAR}-02-01` };
  r = await send(again, [['جديد.pdf', pdfN(3)]]);
  assert.equal(r.status, 409);
  assert.equal(r.json.duplicate, true);
  assert.match(r.json.error, /مكررة/);
  assert.match(r.json.error, new RegExp(`نفس الاسم والمبلغ والتاريخ في رفع #${firstId}`));
  // نفس الملف ببيانات أخرى → مكرر أيضاً
  r = await send({ ...base, expense_reason: 'x', payee: 'جهة أخرى', amount: '10', expense_date: `${YEAR}-02-03` }, [['نسخة.pdf', pdfN(1)]]);
  assert.equal(r.status, 409);
  assert.match(r.json.error, /نفس الملف/);
  // سطران متطابقان في نفس الرفعة
  const same = { expense_reason: 'صيانة', payee: 'مؤسسة الصيانة الحديثة', amount: '300', expense_date: `${YEAR}-02-05` };
  r = await send({ ...base, orders_json: JSON.stringify([same, same]) }, [['ص1.pdf', pdfN(4)], ['ص2.pdf', pdfN(5)]]);
  assert.equal(r.status, 409);
  assert.match(r.json.error, /أمر الصرف رقم 2: مكرر مع أمر الصرف رقم 1 في نفس الرفعة/);
  assert.equal(count(), start + 2);
  // صفحة الرفع تُظهر خيار الرفع رغم التكرار
  page = await admin.get('/upload');
  assert.match(page.text, /name="confirm_dup"/);
  // الرفع رغم التكرار يُحفظ ويُكتب "مكرر" في ملاحظاته
  r = await send({ ...again, confirm_dup: '1' }, [['جديد.pdf', pdfN(3)]]);
  assert.equal(r.status, 200, r.text);
  assert.match(db.prepare('SELECT notes FROM submissions WHERE id = ?').get(r.json.id).notes, new RegExp(`مكرر مع رفع #${firstId}`));
  // قراءة الملف قبل الرفع تنبه مبكراً إذا كان الملف نفسه سبق رفعه
  const fd = new FormData();
  fd.append('_csrf', await token());
  fd.append('kind', 'order');
  fd.append('file', new Blob([pdfN(2)]), 'أمر2.pdf');
  r = await admin.req('POST', '/upload/extract', { body: fd, accept: 'application/json' });
  assert.match(JSON.parse(r.text).duplicate, /نفس الملف/);
});

test('مصروف يدوي، والكتابة في أي عمود، والحذف إلى السلة ثم الاسترجاع', async () => {
  const page = await admin.get(`/admin/report?year=${YEAR}`);
  const csrf = page.text.match(/data-report-csrf value="([^"]+)"/)[1];
  const upd = async (entity, id, field, value) => JSON.parse((await admin.req('POST', `/admin/report/${entity}/${id}/update`, { body: new URLSearchParams({ _csrf: csrf, field, value }).toString(), accept: 'application/json', type: 'form' })).text);

  // مصروف يدوي
  let r = await admin.post('/admin/report/expense/new', { back: `/admin/report?year=${YEAR}` });
  assert.equal(r.status, 302);
  const manual = db.prepare('SELECT id FROM expense_entries WHERE manual = 1 ORDER BY id DESC').get().id;
  assert.equal((await upd('expense', manual, 'type', 'قيود يومية')).ok, true);
  assert.equal((await upd('expense', manual, 'name', 'سداد الرواتب')).value, 'سداد الرواتب');
  assert.equal((await upd('expense', manual, 'amount', '443573')).value, 443573);
  const d = await upd('expense', manual, 'date', `${YEAR}-01-25`);
  assert.equal(d.month, 'يناير');
  assert.equal(d.status.key, 'no_docs');
  await upd('expense', manual, 'city', 'المقر الرئيسي');
  r = await admin.get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /value="سداد الرواتب"/);

  // لا يحتاج فاتورة: يدوياً لأي مصروف، وتلقائياً ليوميات دعم الإيواء
  let n = await upd('expense', manual, 'no_invoice', '1');
  assert.equal(n.value, true);
  assert.equal(n.status.key, 'no_order'); // ينتظر أمر الصرف فقط
  n = await upd('expense', manual, 'no_invoice', '0');
  assert.equal(n.status.key, 'no_docs');
  await admin.post('/admin/report/expense/new', { back: `/admin/report?year=${YEAR}` });
  const shelter = db.prepare('SELECT id FROM expense_entries WHERE manual = 1 ORDER BY id DESC').get().id;
  n = await upd('expense', shelter, 'type', 'يوميات دعم إيواء');
  assert.equal(n.status.key, 'no_order', 'يوميات دعم الإيواء لا تنتظر فاتورة');
  n = await upd('expense', shelter, 'no_invoice', '0'); // المشرفة تلغي التلقائي
  assert.equal(n.status.key, 'no_docs');
  assert.equal(n.value, false);
  n = await upd('expense', shelter, 'no_invoice', '1');
  assert.equal(n.status.key, 'no_order');
  r = await admin.get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /data-cell="no_invoice" checked/);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE summary LIKE '%لا يحتاج فاتورة%'").get());
  await admin.get(`/admin/report?year=${YEAR}`);
  await admin.post(`/admin/report/expense/${shelter}/delete`, { back: `/admin/report?year=${YEAR}` });

  // الكتابة فوق قيمة تلقائية ثم مسحها يرجع التلقائي
  const auto = db.prepare('SELECT id FROM expense_entries WHERE order_submission_id = ?').get(ids.order).id;
  let j = await upd('expense', auto, 'name', 'إعاشة دار الرياض - يناير');
  assert.equal(j.value, 'إعاشة دار الرياض - يناير');
  assert.equal(j.edited, true);
  j = await upd('expense', auto, 'amount', '1100');
  assert.equal(j.value, 1100);
  j = await upd('expense', auto, 'name', '');
  assert.match(j.value, /^إعاشة دار الرياض \(شركة نودا للتجار/, 'رجعت القيمة التلقائية');
  assert.equal(j.edited, false);
  j = await upd('expense', auto, 'month', 'فبراير');
  assert.equal(j.value, 'فبراير');
  // الأصل في الملف المرفوع لم يتغير
  assert.equal(db.prepare('SELECT amount FROM submissions WHERE id = ?').get(ids.order).amount, 1092.5);

  // الحذف ينقل للسلة، والاسترجاع يرجعه
  await admin.get(`/admin/report?year=${YEAR}`);
  r = await admin.post(`/admin/report/expense/${manual}/delete`, { back: `/admin/report?year=${YEAR}` });
  r = await admin.get(`/admin/report?year=${YEAR}`);
  assert.doesNotMatch(r.text, /value="سداد الرواتب"/);
  r = await admin.get('/admin/trash');
  assert.match(r.text, /سداد الرواتب/);
  r = await admin.post(`/admin/report/expense/${manual}/restore`, {});
  assert.equal(r.location, '/admin/trash');
  r = await admin.get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /value="سداد الرواتب"/);
  // استرجاع إيراد محذوف أيضاً
  const rev = db.prepare('SELECT id FROM revenues WHERE deleted_at IS NOT NULL').get().id;
  await admin.get('/admin/trash');
  await admin.post(`/admin/report/revenue/${rev}/restore`, {});
  assert.equal(db.prepare('SELECT deleted_at FROM revenues WHERE id = ?').get(rev).deleted_at, null);
  const acts = db.prepare(`SELECT action FROM audit_log WHERE action IN ('report_row_delete','report_row_restore')`).all().map((x) => x.action);
  assert.ok(acts.includes('report_row_restore'));
});

test('الورقة تُعرض صفحات (200 سطر)، والسطر الجديد يفتح على صفحته', async () => {
  const ins = db.prepare(`INSERT INTO revenues (name, amount, date, created_by) VALUES (?, ?, ?, 1)`);
  for (let i = 0; i < 450; i++) ins.run(`إيراد صفحات ${i}`, 10, `${YEAR}-01-15`);
  let r = await admin.get(`/admin/report?tab=revenues&year=${YEAR}`);
  assert.equal((r.text.match(/data-entity="revenue"/g) || []).length, 200);
  assert.match(r.text, /class="pager"/);
  assert.doesNotMatch(r.text, /<form method="post" action="\/admin\/report\/files"[^>]*class="inline/, 'لا نموذج إرفاق داخل كل خلية');
  r = await admin.get(`/admin/report?tab=revenues&year=${YEAR}&page=3`);
  assert.ok((r.text.match(/data-entity="revenue"/g) || []).length >= 50);
  // سطر جديد (بلا تاريخ، في آخر الورقة): التحويل يحمل رقمه فتُفتح صفحته
  r = await admin.post('/admin/report/revenue/new', { back: `/admin/report?tab=revenues&year=${YEAR}` });
  const id = db.prepare('SELECT MAX(id) AS id FROM revenues').get().id;
  assert.match(r.location, new RegExp(`row=${id}#revenue-${id}$`));
  r = await admin.get(r.location.replace(/#.*/, ''));
  assert.match(r.text, new RegExp(`id="revenue-${id}"`));
  db.prepare("UPDATE revenues SET deleted_at = 'x' WHERE name LIKE 'إيراد صفحات%' OR id = ?").run(id);
});

test('النسخ الاحتياطية: نسخة لقاعدة البيانات ونسخة من كل ملف مرفوع', async () => {
  let r = await admin.get('/admin/backups');
  assert.equal(r.status, 200);
  r = await admin.post('/admin/backups', {});
  assert.equal(r.status, 302);
  const { listBackups, mirroredFilesCount } = await import('../src/backup.js');
  const list = listBackups();
  assert.equal(list.length, 1);
  assert.ok(list[0].size > 0);
  assert.ok(mirroredFilesCount() >= db.prepare('SELECT COUNT(*) n FROM files').get().n);
  r = await admin.get(`/admin/backups/${list[0].name}`);
  assert.equal(r.status, 200);
  r = await admin.get('/admin/backups/..%2Fapp.db');
  assert.equal(r.status, 404);
  r = await dar.get('/admin/backups');
  assert.equal(r.status, 403);
});

test('مخزون الجمعية: استلام وتسليم التبرع العيني سطر واحد في التقرير المالي (نفس التاريخ والقيمة)', async () => {
  await admin.get('/admin/settings');
  await admin.post('/admin/cities', { name: 'مخزون الجمعية' });
  const cityId = db.prepare(`SELECT id FROM cities WHERE name = 'مخزون الجمعية'`).get().id;
  await admin.post('/admin/branches', { city_id: cityId, name: 'استلام تبرع' });
  await admin.post('/admin/branches', { city_id: cityId, name: 'تسليم تبرع' });
  const inId = db.prepare(`SELECT id FROM branches WHERE city_id = ? AND name = 'استلام تبرع'`).get(cityId).id;
  const outId = db.prepare(`SELECT id FROM branches WHERE city_id = ? AND name = 'تسليم تبرع'`).get(cityId).id;
  const before = entries().length;
  await admin.get('/upload');
  let r = await admin.upload({ branch_id: String(inId), period: CUR, payee: 'مزارع الغربية', expense_date: `${YEAR}-01-15` }, 'محضر استلام.pdf');
  assert.equal(r.status, 400); // القيمة مطلوبة
  r = await admin.upload({ branch_id: String(inId), period: CUR, payee: 'مزارع الغربية', amount: '1450', expense_date: `${YEAR}-01-15` }, 'محضر استلام وتسعير.pdf');
  assert.equal(r.status, 200, r.text);
  const recv = r.json.id;
  assert.equal(entries().length, before + 1);
  let e = entries().at(-1);
  assert.equal(e.invoice_submission_id, recv);
  assert.equal(e.bank, 'عيني');
  assert.equal(db.prepare('SELECT expense_type FROM submissions WHERE id = ?').get(recv).expense_type, 'المخزون');
  // تسليم بنفس التاريخ والقيمة يكمل نفس السطر
  r = await admin.upload({ branch_id: String(outId), period: CUR, payee: 'دار جدة', amount: '1450', expense_date: `${YEAR}-01-15` }, 'محضر تسليم.pdf');
  assert.equal(r.status, 200, r.text);
  assert.equal(entries().length, before + 1);
  e = entries().at(-1);
  assert.equal(e.order_submission_id, r.json.id);
});

test('الخدمات التطوعية: الرفع يدخل ورقة الخدمات التطوعية بالعائد المالي، والعقد في خانته', async () => {
  await admin.get('/admin/settings');
  await admin.post('/admin/cities', { name: 'الخدمات التطوعية' });
  const cityId = db.prepare(`SELECT id FROM cities WHERE name = 'الخدمات التطوعية'`).get().id;
  await admin.post('/admin/branches', { city_id: cityId, name: 'الخدمات التطوعية' });
  const branchId = db.prepare('SELECT id FROM branches WHERE city_id = ?').get(cityId).id;
  const before = entries().length;
  await admin.get('/upload');
  const r = await admin.upload({ branch_id: String(branchId), period: CUR, payee: 'ريم الزهراني', amount: '1000', expense_date: `${YEAR}-01-20`, national_id: '1000000099', hours: '10', department: 'قسم المشاريع' }, 'عقد تطوع ريم.pdf');
  assert.equal(r.status, 200, r.text);
  assert.equal(entries().length, before); // ليس مصروفاً
  const v = db.prepare('SELECT * FROM volunteer_services WHERE submission_id = ?').get(r.json.id);
  assert.deepEqual([v.volunteer, v.financial_return, v.hours, v.department, v.national_id, v.date], ['ريم الزهراني', 1000, 10, 'قسم المشاريع', '1000000099', `${YEAR}-01-20`]);
  const f = db.prepare("SELECT field, original_name FROM report_files WHERE entity_type = 'volunteer' AND entity_id = ?").get(v.id);
  assert.deepEqual([f.field, f.original_name], ['contract', 'عقد تطوع ريم.pdf']);
  const page = await admin.get('/admin/report?tab=volunteers');
  assert.match(page.text, /ريم الزهراني/);
  // عقد وحده بلا اسم ولا عائد مالي: يدخل التقرير باسم من اسم الملف، والعائد يُكمَّل لاحقاً
  await admin.get('/upload');
  const r2 = await admin.upload({ branch_id: String(branchId), period: CUR, payee: '', amount: '', expense_date: `${YEAR}-01-21` }, 'عقد تطوع سلمى العتيبي (2).pdf');
  assert.equal(r2.status, 200, r2.text);
  const v2 = db.prepare('SELECT * FROM volunteer_services WHERE submission_id = ?').get(r2.json.id);
  assert.deepEqual([v2.volunteer, v2.financial_return], ['سلمى العتيبي', null]);
  assert.equal(db.prepare("SELECT field FROM report_files WHERE entity_type = 'volunteer' AND entity_id = ?").get(v2.id).field, 'contract');
});

test('قراءة الفواتير بدقة: الحروف المتباعدة والأرقام المقسومة، والإجمالي والتاريخ واسم المورد', async () => {
  const { buildLine, parseInvoiceLines, findTotal, findSeller, normArabic } = await import('../src/orderReader.js');
  // رقم مقسوم في الملف ("471" يسار "9") يُقرأ 4719، وحروف عربية متلاصقة تُجمع كلمة
  assert.equal(buildLine([{ x: 200, w: 30, size: 10, str: 'المبلغ' }, { x: 120, w: 15, size: 10, str: '471' }, { x: 135, w: 5, size: 10, str: '9' }]), 'المبلغ 4719');
  assert.equal(buildLine([{ x: 30, w: 5, size: 10, str: 'ب' }, { x: 35, w: 5, size: 10, str: 'ر' }, { x: 40, w: 5, size: 10, str: 'ع' }]), 'عرب');
  assert.equal(normArabic('الضریبة الھندسیة'), 'الضريبة الهندسية');
  const lines = [
    'برج الأعمال للوحدات الفندقيه برج الأعمال للوحدات الفندقيه',
    'الرقم الضريبي VAT No. 300955822600003 السجل التجاري CR No. 5851873923',
    'فاتورة ضريبية Tax Invoice', 'رقم الفاتورة Invoice No 31864',
    'تاريخ الفاتورة Invoice date 16/04/2026 (28/10/1447)',
    'الشركة جمعية حماية الأسرة الخيرية Corporate',
    'الوصف الكمية السعر الإجمالي الفرعي الخصم الإجمالي نسبة الضريبة مبلغ الضريبة الإجمالي الكلي',
    'Grand Total Tax Amount Tax Rate Total Discount Sub Total Price QTY Description',
    '207.00 27.00 15.00 180.00 0.00 180.00 180.00 1',
    'المبالغ الخاضعة للضريبة Total subject to VAT 251.30',
    'ضريبة القيمة المضافة )15%( VAT (15%) 37.70',
    'الإجمالي الكلي )شامل ضريبة القيمة المضافة( Grand Total (Including VAT) 289.00',
  ];
  assert.deepEqual(parseInvoiceLines(lines), { payee: 'برج الأعمال للوحدات الفندقيه', amount: 289, expense_date: '2026-04-16' });
  // الإجمالي في السطر التالي للعنوان، والإجمالي قبل الضريبة لا يُؤخذ
  assert.equal(findTotal(['الإجمالي', '4,043.48', 'الضريبة 15 %', '606.52', 'الإجمالي النهائي', '4,650.00', 'Net Total']), 4650);
  assert.equal(findTotal(['الإجمالي قبل الضريبة 1,157.37', 'الإجمالي بعد الضريبة 1,330.00']), 1330);
  // اسم المورد لا يكون الجمعية ولا العنوان
  assert.equal(findSeller(['التقدم العربية لتقنية المعلومات', 'سجل 5950137261', 'الرقم الضريبي: 312002313700003', 'نجران - حي الضيافة - مجمع تلي مول']), 'التقدم العربية لتقنية المعلومات');
  assert.equal(findSeller(['العميل جمعية حماية الاسرة الخيرية Customer', 'الرقم الضريبي 310180511300003 VAT Number']), null);
});

test('النوع: أربعة خيارات، يُستنتج تلقائياً عند رفع أمر الصرف (عهدة/مساعدات/قيود يومية)، ويُعدَّل من التقرير', async () => {
  const { canonType, inferType } = await import('../src/expenses.js');
  assert.deepEqual(['مساعدات إجتماعية', 'عهد', 'عهدة', 'المخزون', 'قيود يومية', 'أصول'].map(canonType), ['المساعدات', 'العهد', 'العهد', 'المخزون', 'قيود يومية', 'أصول']);
  assert.equal(inferType('order', 'صيانة معهد التدريب'), 'قيود يومية', '«معهد» ليست عهدة');
  assert.equal(inferType('custody', 'مشتريات'), 'العهد');
  assert.equal(inferType('donation_in', ''), 'المخزون');

  const pdfN = (n) => Buffer.concat([PDF, Buffer.from(`\n%type${n}`)]);
  const fd = new FormData();
  fd.append('_csrf', (await admin.get('/upload')).text.match(/name="_csrf" value="([^"]+)"/)[1]);
  fd.append('branch_id', String(ids.ordersBranch)); fd.append('period', CUR); fd.append('expense_type', '');
  fd.append('orders_json', JSON.stringify([
    { expense_reason: 'عهدة دار الرياض', payee: 'سارة محمد', amount: '1500', expense_date: `${YEAR}-03-01` },
    { expense_reason: 'مساعدة مالية للحالات', payee: 'حالة تجريبية', amount: '900', expense_date: `${YEAR}-03-02` },
    { expense_reason: 'صيانة معهد التدريب', payee: 'مؤسسة الصيانة', amount: '410', expense_date: `${YEAR}-03-03` },
  ]));
  for (let i = 1; i <= 3; i++) fd.append('files', new Blob([pdfN(i)], { type: 'application/pdf' }), `نوع${i}.pdf`);
  let r = await admin.req('POST', '/upload', { body: fd, accept: 'application/json' });
  assert.equal(r.status, 200, r.text);
  const subs = db.prepare('SELECT id, expense_type FROM submissions WHERE id >= ? ORDER BY id').all(JSON.parse(r.text).id);
  assert.deepEqual(subs.map((s) => s.expense_type), ['العهد', 'المساعدات', 'قيود يومية']);

  // صفحة التقرير: قائمة بالأنواع الأربعة، والنوع التلقائي مختار
  const entry = db.prepare('SELECT id FROM expense_entries WHERE order_submission_id = ?').get(subs[0].id).id;
  const page = await admin.get(`/admin/report?year=${YEAR}&q=${encodeURIComponent('سارة محمد')}`);
  assert.match(page.text, /<select data-cell="type"[^>]*><option value="">تلقائي \(العهد\)<\/option><option value="قيود يومية">قيود يومية<\/option><option value="المساعدات">المساعدات<\/option><option value="العهد" selected>العهد<\/option><option value="المخزون">المخزون<\/option><\/select>/);
  // التعديل اليدوي ثم الرجوع للتلقائي
  r = await admin.req('POST', `/admin/report/expense/${entry}/update`, { form: { field: 'type', value: 'المخزون' }, accept: 'application/json' });
  assert.deepEqual([JSON.parse(r.text).value, JSON.parse(r.text).edited], ['المخزون', true]);
  r = await admin.req('POST', `/admin/report/expense/${entry}/update`, { form: { field: 'type', value: '' }, accept: 'application/json' });
  assert.deepEqual([JSON.parse(r.text).value, JSON.parse(r.text).edited], ['العهد', false]);

  // الدار تُكتب تلقائياً من سبب الصرف في أمر الصرف (بلا فاتورة)
  const { reportRows, cityGuesser } = await import('../src/expenses.js');
  const row = reportRows({}).find((x) => x.id === entry);
  assert.deepEqual([row.city, row.cityFromOrder], ['دار الرياض', true]);
  const g = cityGuesser();
  assert.equal(g('اعاشة الرياض')?.name, 'دار الرياض');
  assert.equal(g('عهدة دار الري اض')?.name, 'دار الرياض', 'كلمة مقطوعة من PDF');
  assert.equal(g('تذكرة سفر الى الرياض'), null);
  assert.equal(g('بنزين'), null);
});

test('تنسيق الخلايا: حفظ، وعرض، ونقل إلى Excel، وإزالة', async () => {
  await admin.post('/admin/report/revenue/new', { back: '/admin/report?tab=revenues' });
  const id = db.prepare('SELECT MAX(id) AS id FROM revenues').get().id;
  const page = `/admin/report?tab=revenues&year=${YEAR}`;
  await admin.get(page);
  await admin.post(`/admin/report/revenue/${id}/update`, { field: 'name', value: 'إيراد منسّق' });
  const send = (changes, entity = 'revenue') => admin.post(`/admin/report/${entity}/format`, { changes: typeof changes === 'string' ? changes : JSON.stringify(changes) });
  const saved = () => db.prepare("SELECT col, fmt FROM report_formats WHERE entity = 'revenue' AND entity_id = ? ORDER BY col").all(id).map((x) => [x.col, JSON.parse(x.fmt)]);

  // القيم غير الصالحة تُسقط ولا تُحفظ
  let r = await send([{ id, cells: { name: { b: 1, c: 'c00000', f: 'FFF2A8', a: 'center', x: 'url(x)' }, amount: { f: 'red;}', a: 'justify' } } }]);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(saved(), [['name', { b: 1, c: 'C00000', f: 'FFF2A8', a: 'center' }]]);
  assert.match((await admin.get(page)).text, /data-fx-bar/);
  assert.match((await admin.get(page)).text, /data-fmt="[^"]*FFF2A8/);

  // نفس التنسيق في ملف Excel على خلية الاسم
  r = await admin.get(`/admin/report/export.xlsx?year=${YEAR}`);
  const ws = XLSX.read(r.buf, { type: 'buffer', cellStyles: true }).Sheets['الإيرادات'];
  const at = Object.keys(ws).find((k) => ws[k]?.v === 'إيراد منسّق');
  assert.equal(ws[at].s.fgColor.rgb, 'FFF2A8');
  assert.equal(ws.A1.s?.fgColor, undefined, 'العناوين بلا تظليل');

  // الرفض: عمود أو سطر أو ورقة غير معروفة، أو طلب تالف، ولا يُحفظ شيء من الطلب المرفوض
  assert.equal((await send([{ id, cells: { amount: { b: 1 }, posted_at: { b: 1 } } }])).status, 400);
  assert.equal((await send([{ id: 999999, cells: { name: { b: 1 } } }])).status, 400);
  assert.equal((await send([{ id, cells: { name: { b: 1 } } }], 'constructor')).status, 400);
  assert.equal((await send('{')).status, 400);
  assert.equal(saved().length, 1);

  // الموظفة لا تنسّق، والإزالة تحذف السطر، والحذف النهائي للإيراد يحذف تنسيقه
  await dar.get('/');
  assert.equal((await dar.post('/admin/report/revenue/format', { changes: JSON.stringify([{ id, cells: { name: null } }]) })).status, 403);
  await send([{ id, cells: { name: null, notes: { i: 1 } } }]);
  assert.deepEqual(saved(), [['notes', { i: 1 }]]);
  db.prepare('DELETE FROM revenues WHERE id = ?').run(id);
  assert.deepEqual(saved(), []);
});
