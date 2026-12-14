process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار قراءة الفواتير (بقارئ وهمي بدل Claude): فرز العهدة، والتنبيه على غير الضريبية، وتقرير الضريبة الربعي
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-inv-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
process.env.ANTHROPIC_API_KEY = 'test-key-not-used'; // القارئ الحقيقي مستبدل بقارئ وهمي
const now = new Date();
const YEAR = now.getUTCFullYear();
const CUR = `${YEAR}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const { setExtractor, isTaxInvoice } = await import('../src/invoiceReader.js');
const { whenIdle } = await import('../src/invoices.js');
const XLSX = (await import('xlsx')).default;

const D = (m, d) => `${YEAR}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const calls = [];
setExtractor(async (file) => {
  calls.push(file.name);
  return {
    model: 'mock', usage: { input: 10, output: 5 },
    items: [
      { page: 1, kind: 'expense_record', supplier_name: '', supplier_vat: '', invoice_no: '', date: D(8, 3), subtotal: 0, vat: 0, total: 200, customer_name: '', customer_vat: '', description: 'أجرة عامل صيانة', notes: '' },
      { page: 2, kind: 'invoice', supplier_name: 'شركة نودا للتجارة', supplier_vat: '310343294700003', invoice_no: 'INV1/2026/1', date: D(8, 1), subtotal: 1000, vat: 150, total: 1150, customer_name: 'جمعية حماية الأسرة الأهلية', customer_vat: '٣١٠١٨٠٥١١٣٠٠٠٠٣', description: 'إعاشة دار إيواء', notes: '' },
      { page: 3, kind: 'invoice', supplier_name: 'الجزاع هايبر ماركت', supplier_vat: '300000000000003', invoice_no: '77', date: D(8, 2), subtotal: 120.42, vat: 18.06, total: 138.48, customer_name: '', customer_vat: '', description: 'مواد غذائية', notes: 'فاتورة مبسطة' },
      { page: 4, kind: 'duplicate', supplier_name: '', supplier_vat: '', invoice_no: '', date: '', subtotal: 0, vat: 0, total: 0, customer_name: '', customer_vat: '', description: '', notes: 'مكررة من صفحة 1' },
    ],
  };
});

let server; let base;
before(async () => {
  authMod.initSetupCode();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  try { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ويندوز */ }
});

function client() {
  let cookie = ''; let csrf = '';
  const c = {
    async req(method, url, { form, body, accept } = {}) {
      const h = {};
      if (cookie) h.cookie = cookie;
      if (accept) h.accept = accept;
      let payload = body;
      if (form) {
        h['content-type'] = 'application/x-www-form-urlencoded';
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries({ _csrf: csrf, ...form })) for (const item of [].concat(v)) sp.append(k, item);
        payload = sp.toString();
      }
      const res = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
      for (const s of res.headers.getSetCookie?.() || []) { const [kv] = s.split(';'); if (kv.startsWith('sid=')) cookie = kv.endsWith('=') ? '' : kv; }
      const type = res.headers.get('content-type') || '';
      const buf = Buffer.from(await res.arrayBuffer());
      const text = type.includes('text') || type.includes('json') ? buf.toString('utf8') : '';
      const m = text.match(/name="_csrf" value="([^"]+)"/);
      if (m) csrf = m[1];
      return { status: res.status, location: res.headers.get('location'), text, buf };
    },
    get: (url) => c.req('GET', url),
    post: (url, form) => c.req('POST', url, { form }),
    async upload(fields, name, data, type) {
      const fd = new FormData();
      fd.append('_csrf', csrf);
      for (const [k, v] of Object.entries({ confirm_dup: '1', ...fields })) fd.append(k, v); // التكرار يُختبر وحده
      fd.append('files', new Blob([data], { type }), name);
      const r = await c.req('POST', '/upload', { body: fd, accept: 'application/json' });
      return { ...r, json: r.text ? JSON.parse(r.text) : null };
    },
  };
  return c;
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
const admin = client();
const dar = client();
const ids = {};

test('الفاتورة الضريبية: اسم الجمعية ورقمها الضريبي معاً', () => {
  const base = { kind: 'invoice', customer_name: 'جمعية حماية الاسرة الخيرية', customer_vat: '310180511300003', supplier_vat: '300920017100003' };
  assert.equal(isTaxInvoice({ ...base, supplier_vat: '' }), false); // مورد غير مسجل في الضريبة
  assert.equal(isTaxInvoice(base), true);
  assert.equal(isTaxInvoice({ ...base, customer_vat: '' }), false);
  assert.equal(isTaxInvoice({ ...base, customer_name: 'مؤسسة أخرى' }), false);
  assert.equal(isTaxInvoice({ ...base, kind: 'expense_record' }), false);
});

test('رفع عهدة: تُقرأ فواتيرها تلقائياً، وصفحة الفرز والإكسل', async () => {
  await admin.get('/setup');
  await admin.post('/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  // القراءة بالذكاء الاصطناعي متوقفة حتى موافقة المشرفة على إشعار الخصوصية
  let v = await admin.get('/admin/vat');
  assert.match(v.text, /إشعار الخصوصية/);
  assert.match(v.text, /تفعيل القراءة بالذكاء الاصطناعي/);
  await admin.post('/admin/vat/ai-consent', { on: '1', auto: '1' }); // بلا إقرار: يُرفض
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'ai_read_consent'").get(), undefined);
  await admin.get('/admin/vat');
  await admin.post('/admin/vat/ai-consent', { on: '1', ack: '1', auto: '1' });
  v = await admin.get('/admin/vat');
  assert.match(v.text, /مفعّلة بموافقة <b>المشرفة<\/b>/);
  assert.match(v.text, /القراءة التلقائية لكل رفع جديد: <b>تعمل<\/b>/);
  await admin.get('/admin/settings');
  await admin.post('/admin/cities', { name: 'دار حائل' });
  ids.city = db.prepare(`SELECT id FROM cities WHERE name = 'دار حائل'`).get().id;
  await admin.post('/admin/branches', { city_id: ids.city, name: 'العهد' });
  ids.branch = db.prepare('SELECT id FROM branches WHERE city_id = ?').get(ids.city).id;
  await admin.get('/admin/users/new');
  await admin.post('/admin/users/new', { full_name: 'نورة', username: 'noura', role: 'uploader', password: 'Temp12345', is_active: '1', branch_ids: [String(ids.branch)] });
  await dar.get('/login');
  await dar.post('/login', { username: 'noura', password: 'Temp12345' });
  await dar.get('/account/password');
  await dar.post('/account/password', { current: 'Temp12345', password: 'Noura12345', password2: 'Noura12345' });

  await dar.get('/upload');
  const r = await dar.upload({ branch_id: String(ids.branch), period: CUR, payee: 'منى', amount: '1500', expense_date: D(8, 1) }, 'فواتير عهدة 1500.pdf', PDF, 'application/pdf');
  assert.equal(r.status, 200, r.text);
  ids.sub = r.json.id;
  await whenIdle();
  assert.deepEqual(calls, ['فواتير عهدة 1500.pdf']);
  const read = db.prepare('SELECT * FROM invoice_reads WHERE submission_id = ?').get(ids.sub);
  assert.equal(read.status, 'done');
  ids.read = read.id;

  let page = await admin.get(`/submissions/${ids.sub}`);
  assert.match(page.text, /فرز فواتير العهدة/);
  page = await admin.get(`/admin/invoices/submission/${ids.sub}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /1,288\.48/); // الفواتير 1150 + 138.48
  assert.match(page.text, />11\.52</); // 1500 - 1288.48 - محضر 200
  assert.match(page.text, /المتبقي من العهدة/);

  const x = await admin.get(`/admin/invoices/submission/${ids.sub}/excel`);
  const wb = XLSX.read(x.buf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['الفواتير', 'ملخص العهدة']);
  const ws = wb.Sheets['الفواتير'];
  // مرتبة بالتاريخ: نودا (1) ثم الجزاع (2) ثم المحضر (3)، والمكررة لا تظهر
  assert.equal(ws.D6.v, 'شركة نودا للتجارة');
  assert.equal(ws.I6.v, 150);
  assert.equal(ws.K6.v, 'فاتورة ضريبية');
  assert.equal(ws.D7.v, 'الجزاع هايبر ماركت');
  assert.equal(ws.I7?.v ?? '', ''); // غير ضريبية: لا تُكتب الضريبة
  assert.equal(ws.K8.v, 'محضر صرف');
  assert.equal(ws.J8.v, 200);
  assert.equal(ws.J9.f, 'SUM(J6:J8)');
  const sm = wb.Sheets['ملخص العهدة'];
  assert.equal(sm.C4.v, 1500);
  assert.equal(sm.C10.f, 'C4-C9');
});

test('تقرير الضريبة الربعي: الضريبية فقط، وتنبيه على غير الضريبية حتى تُراجع', async () => {
  const qtr = 3; // أغسطس
  let page = await admin.get(`/admin/vat?year=${YEAR}&q=${qtr}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /تنبيه: فواتير غير ضريبية/);
  assert.doesNotMatch(page.text, /class="nav-badge"/); // لا رقم أحمر في القائمة
  assert.match(page.text, /لا يظهر عليها اسم الجمعية/);

  const x = await admin.get(`/admin/vat/excel?year=${YEAR}&q=${qtr}`);
  const wb = XLSX.read(x.buf, { type: 'buffer' });
  const ws = wb.Sheets['ضريبة المشتريات'];
  assert.match(ws.C2.v, /الربع الثالث/);
  assert.equal(ws.B6.v, 'INV1/2026/1');
  assert.equal(ws.E6.v, '310343294700003');
  assert.equal(ws.H6.v, 150);
  assert.equal(ws.I6.f, 'G6-H6');
  assert.equal(ws.B7.v, 'الإجمالي'); // سطر واحد فقط: المبسطة لا تدخل
  assert.equal(XLSX.utils.sheet_to_json(wb.Sheets['غير ضريبية (لا تدخل)']).length, 1);

  await admin.post(`/admin/vat/ack/${ids.read}`, { year: String(YEAR), q: String(qtr) });
  page = await admin.get(`/admin/vat?year=${YEAR}&q=${qtr}`);
  assert.doesNotMatch(page.text, /تنبيه: فواتير غير ضريبية/);
  assert.doesNotMatch(page.text, /class="nav-badge"/);
});

test('احتساب فاتورة غير ضريبية ضريبيةً بقبول المشرفة، وقائمة "تحتاج مراجعتك"', async () => {
  const items = () => JSON.parse(db.prepare('SELECT items_json FROM invoice_reads WHERE id = ?').get(ids.read).items_json);
  const act = (idx, a) => admin.post(`/admin/invoices/read/${ids.read}/item/${idx}`, { act: a, back: `/admin/invoices/submission/${ids.sub}` });
  let page = await admin.get(`/admin/invoices/submission/${ids.sub}`);
  assert.match(page.text, /احتسابها ضريبية/);
  assert.doesNotMatch(page.text, /تحتاج مراجعتك/);

  // الجزاع (مبسطة) تُقبل ضريبية: تدخل تقرير الضريبة وإكسل العهدة
  let r = await act(2, 'tax_ok');
  assert.equal(r.status, 302);
  assert.equal(items()[2].tax, true);
  assert.equal(items()[2].tax_ok, true);
  let ws = XLSX.read((await admin.get(`/admin/vat/excel?year=${YEAR}&q=3`)).buf, { type: 'buffer' }).Sheets['ضريبة المشتريات'];
  assert.equal(ws.B7.v, '77');
  assert.equal(ws.B8.v, 'الإجمالي');
  ws = XLSX.read((await admin.get(`/admin/invoices/submission/${ids.sub}/excel`)).buf, { type: 'buffer' }).Sheets['الفواتير'];
  assert.equal(ws.K7.v, 'فاتورة ضريبية (بقبول المشرفة)');
  page = await admin.get(`/admin/invoices/submission/${ids.sub}`);
  assert.match(page.text, /بقبولك/);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'invoice_edit' AND summary LIKE 'احتساب فاتورة غير ضريبية%'").get());
  // المحضر لا يُقبل ضريبياً
  await act(3, 'tax_ok');
  assert.equal(items()[3].tax, false);
  await act(2, 'tax_no');
  assert.equal(items()[2].tax, false);

  // بند علّمته القراءة للمراجعة، وبند تاريخه قبل تاريخ صرف العهدة
  await act(0, 'review');
  db.prepare('UPDATE submissions SET expense_date = ? WHERE id = ?').run(D(8, 2), ids.sub);
  page = await admin.get(`/admin/invoices/submission/${ids.sub}`);
  assert.match(page.text, /تحتاج مراجعتك \(2\)/);
  assert.match(page.text, /قبل تاريخ صرف العهدة/);
  await act(0, 'reviewed');
  await act(1, 'reviewed');
  page = await admin.get(`/admin/invoices/submission/${ids.sub}`);
  assert.doesNotMatch(page.text, /تحتاج مراجعتك/);
  db.prepare('UPDATE submissions SET expense_date = ? WHERE id = ?').run(D(8, 1), ids.sub);

  // فاتورة مصور أولها فقط: وسم "تصوير ناقص" وتظهر في "تحتاج مراجعتك" وفي ملاحظات الإكسل
  const { cleanItems } = await import('../src/invoiceReader.js');
  assert.equal(cleanItems([{ kind: 'invoice', scan: 'anything' }])[0].scan, '');
  const it = items();
  it[2] = cleanItems([{ ...it[2], scan: 'start_only', reviewed: false }])[0];
  db.prepare('UPDATE invoice_reads SET items_json = ? WHERE id = ?').run(JSON.stringify(it), ids.read);
  page = await admin.get(`/admin/invoices/submission/${ids.sub}`);
  assert.match(page.text, /تصوير ناقص/);
  assert.match(page.text, /تحتاج مراجعتك \(1\)/);
  assert.match(page.text, /مصوّر أولها فقط/);
  ws = XLSX.read((await admin.get(`/admin/invoices/submission/${ids.sub}/excel`)).buf, { type: 'buffer' }).Sheets['الفواتير'];
  assert.match(ws.N7.v, /^\[تصوير ناقص: مصوّر أولها فقط/);
  page = await admin.get(`/admin/invoices/read/${ids.read}/edit`);
  assert.match(page.text, /name="i_scan"/);
  await act(2, 'reviewed');
  page = await admin.get(`/admin/invoices/submission/${ids.sub}`);
  assert.doesNotMatch(page.text, /تحتاج مراجعتك/);
  assert.match(page.text, /تصوير ناقص/); // الوسم يبقى في الجدول
});

test('تصحيح القراءة: إضافة بيانات الجمعية تجعل الفاتورة ضريبية', async () => {
  await admin.get(`/admin/invoices/read/${ids.read}/edit`);
  const items = JSON.parse(db.prepare('SELECT items_json FROM invoice_reads WHERE id = ?').get(ids.read).items_json);
  const col = (k) => items.map((it) => String(it[k] ?? ''));
  const form = {};
  for (const k of ['kind', 'date', 'supplier_name', 'supplier_vat', 'invoice_no', 'description', 'subtotal', 'vat', 'total', 'customer_name', 'customer_vat', 'notes', 'page']) form[`i_${k}`] = col(k);
  form.i_customer_name[2] = 'جمعية حماية الأسرة الأهلية';
  form.i_customer_vat[2] = '310180511300003';
  form.i_remove = items.map((it) => (it.kind === 'duplicate' ? '1' : '0'));
  const r = await admin.post(`/admin/invoices/read/${ids.read}/edit`, form);
  assert.equal(r.status, 302);
  const after = JSON.parse(db.prepare('SELECT items_json FROM invoice_reads WHERE id = ?').get(ids.read).items_json);
  assert.equal(after.length, 3);
  assert.equal(after.filter((it) => it.tax).length, 2);
  const x = await admin.get(`/admin/vat/excel?year=${YEAR}&q=3`);
  const ws = XLSX.read(x.buf, { type: 'buffer' }).Sheets['ضريبة المشتريات'];
  assert.equal(ws.B8.v, 'الإجمالي');
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'invoice_edit'").get());
});

test('استيراد قراءة جاهزة من Excel (قراءة Claude في المحادثة)', async () => {
  const aoa = [
    ['قائمة فواتير العهدة'], [], [],
    ['م', 'اسم الشركة', 'الرقم الضريبي للمورد', 'رقم الفاتورة', 'التاريخ', 'المبلغ قبل الضريبة', 'مبلغ الضريبة', 'المبلغ الإجمالي', 'نوع الفاتورة', 'الصفحة في الملف', 'ملاحظات'],
    [1, 'محضر صرف - تعبئة غاز', '', '', '16/10/2026', 40, null, 40, 'محضر صرف', 1, 'بخط اليد'],
    [2, 'مكتبة المداد', '300875987700003', '263', '22/10/2026', 17.39, 2.61, 20, 'ضريبية', 2, ''],
    [3, 'الجزاع هايبر ماركت', '', '77', '23/10/2026', 120.42, 18.06, 138.48, 'غير ضريبية', 3, 'مبسطة'],
    ['', '', '', '', '', '', '', 198.48, 'الإجمالي'],
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'الفواتير');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  await admin.get(`/admin/invoices/submission/${ids.sub}`);
  const fileId = db.prepare('SELECT id FROM files WHERE submission_id = ?').get(ids.sub).id;
  const before = calls.length;
  const fd = new FormData();
  const page = await admin.get(`/admin/invoices/submission/${ids.sub}`);
  fd.append('_csrf', page.text.match(/name="_csrf" value="([^"]+)"/)[1]);
  fd.append('file_id', String(fileId));
  fd.append('file', new Blob([buf]), 'قراءة.xlsx');
  const r = await admin.req('POST', `/admin/invoices/submission/${ids.sub}/import`, { body: fd });
  assert.equal(r.status, 302);
  assert.equal(calls.length, before); // بدون اتصال بخدمة القراءة
  const read = db.prepare('SELECT * FROM invoice_reads WHERE submission_id = ? ORDER BY id DESC').get(ids.sub);
  assert.equal(read.model, 'استيراد Excel');
  const items = JSON.parse(read.items_json);
  assert.deepEqual(items.map((x) => [x.kind, x.tax, x.date, x.total]), [
    ['expense_record', false, '2026-10-16', 40], ['invoice', true, '2026-10-22', 20], ['invoice', false, '2026-10-23', 138.48],
  ]);
  const p = await admin.get(`/admin/invoices/submission/${ids.sub}`);
  assert.match(p.text, /158\.48/); // الفواتير 20 + 138.48
});

test('تقارير الضريبة: اختيار السنة والربع من قائمتين', async () => {
  const r = await admin.get(`/admin/vat?year=${YEAR}&q=2`);
  assert.match(r.text, /<select name="q"[\s\S]*<option value="2" selected>الربع الثاني<\/option>/);
  assert.match(r.text, new RegExp(String.raw`<select name="year"[\s\S]*<option value="${YEAR}" selected>${YEAR}</option>`));
  assert.doesNotMatch(r.text, /class="month-strip"/);
});

test('تقرير الضريبة بنفس نموذج الجمعية بعد رفعه', async () => {
  // نموذج مبسّط بثلاث أوراق كنموذج الجمعية
  const wb = XLSX.utils.book_new();
  const sales = XLSX.utils.aoa_to_sheet([[], [null, null, 'تقرير استرداد الضريبة لـ جمعية حماية الأسرة الأهلية (الربع       ) عام 202م'], [], [], [null, 'مرجع الفاتورة']]);
  const pur = XLSX.utils.aoa_to_sheet([[], [null, null, 'تقرير استرداد الضريبة لـ جمعية حماية الأسرة الأهلية (الربع       ) عام 202م'], [], [],
    [null, 'مرجع الفاتورة', 'وصف الفاتورة', 'اسم العميل', 'الرقم الضريبي للعميل', 'تاريخ الإصدار', 'مجموع الفاتورة', 'مجموع الضريبة', 'الفاتورة قبل الضريبة', 'النوع', 'ن'],
    [], [], []]);
  pur.I6 = { t: 'n', f: 'G6-H6' }; pur.G9 = { t: 'n', f: 'SUM(G6:G8)' }; pur['!ref'] = 'A1:K9';
  const ret = XLSX.utils.aoa_to_sheet([[], ['إقرار ضريبة القيمة المضافة 02-2025']]);
  XLSX.utils.book_append_sheet(wb, sales, 'ضريبة المبيعات ');
  XLSX.utils.book_append_sheet(wb, pur, 'ضريبة المشتريات');
  XLSX.utils.book_append_sheet(wb, ret, 'الضريبة ');
  const tpl = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const page = await admin.get('/admin/vat');
  assert.match(page.text, /نموذج تقرير الضريبة/);
  const fd = new FormData();
  fd.append('_csrf', page.text.match(/name="_csrf" value="([^"]+)"/)[1]);
  fd.append('file', new Blob([tpl]), 'تقرير استرداد الضريبة (مفرغ).xlsx');
  const r = await admin.req('POST', '/admin/vat/template', { body: fd });
  assert.equal(r.status, 302);
  // آخر قراءة للملف هي المستوردة (فواتير أكتوبر 2026): الربع الرابع
  const x = await admin.get('/admin/vat/excel?year=2026&q=4');
  const out = XLSX.read(x.buf, { type: 'buffer' });
  assert.deepEqual(out.SheetNames, ['ضريبة المبيعات ', 'ضريبة المشتريات', 'الضريبة ']);
  const ws = out.Sheets['ضريبة المشتريات'];
  assert.match(ws.C2.v, /\(الربع الرابع\) عام 2026م/);
  assert.match(out.Sheets['ضريبة المبيعات '].C2.v, /الربع الرابع/);
  assert.equal(out.Sheets['الضريبة '].A2.v, 'إقرار ضريبة القيمة المضافة 04-2026');
  assert.equal(ws.B6.v, '263');
  assert.equal(ws.D6.v, 'مكتبة المداد');
  assert.equal(ws.H6.v, 2.61);
});

test('العهدة: إذا زادت الفواتير على مبلغ العهدة تُستبعد فواتير غير ضريبية بأقل مجموع يغطي الزيادة', async () => {
  const { overCustody } = await import('../src/invoices.js');
  const inv = (total, tax, date = '2026-10-01') => ({ kind: 'invoice', total, tax, date });
  const items = [inv(500, true), inv(30, false), inv(47, false, '2026-10-05'), inv(25, false, '2026-10-09'), { kind: 'expense_record', total: 100 }, inv(60, false)];
  // المصروف 762 والعهدة 700: الزيادة 62، وأقل مجموع غير ضريبي يغطيها 47+25=72
  let ex = overCustody(items, 700);
  assert.deepEqual([...ex].map((x) => x.total).sort((a, b) => a - b), [25, 47]);
  assert.ok(![...ex].some((x) => x.tax || x.kind !== 'invoice'));
  assert.equal(overCustody(items, 800).size, 0); // لم يتجاوز
  assert.equal(overCustody(items, 0).size, 0); // بدون مبلغ عهدة
  // الفواتير غير الضريبية كلها لا تكفي: تُستبعد كلها
  assert.equal(overCustody(items, 300).size, 4);
});

test('سحب الموافقة على القراءة بالذكاء الاصطناعي يوقف الإرسال ويلغي المنتظر', async () => {
  const before = calls.length;
  await admin.get('/admin/vat');
  await admin.post('/admin/vat/ai-consent', { on: '0' });
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'ai_read_consent'").get(), undefined);
  const v = await admin.get('/admin/vat');
  assert.match(v.text, /متوقفة حتى توافقي/);
  await admin.get(`/admin/invoices/submission/${ids.sub}`);
  const r = await admin.post(`/admin/invoices/submission/${ids.sub}/read`, { again: '1' });
  assert.equal(r.status, 302);
  await whenIdle();
  assert.equal(calls.length, before, 'لم يُرسل أي ملف');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invoice_reads WHERE status = 'queued'").get().n, 0);
  assert.match(db.prepare("SELECT summary FROM audit_log WHERE action = 'invoice_settings' ORDER BY id DESC").get().summary, /سحب الموافقة/);
});
