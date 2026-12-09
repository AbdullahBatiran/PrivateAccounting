process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار جرد المخزون: الصلاحيات، القفل بعد الإرسال، السنة، الملخص، إعادة الفتح. التشغيل: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-inv-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
// نختبر على السنة الحالية حتى تكون بعض الأشهر مفتوحة (يجب ضبطها قبل تحميل أي وحدة من التطبيق)
const now = new Date();
const YEAR = String(now.getUTCFullYear());
const CUR = `${YEAR}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
process.env.APP_START_YEAR = YEAR;
process.env.APP_END_YEAR = YEAR;
const { shiftPeriod } = await import('../src/util.js');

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
    async req(method, url, { form, fd } = {}) {
      const h = {};
      if (cookie) h.cookie = cookie;
      let body;
      if (form) {
        h['content-type'] = 'application/x-www-form-urlencoded';
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries({ _csrf: csrf, ...form })) for (const item of [].concat(v)) sp.append(k, item);
        body = sp.toString();
      }
      if (fd) { fd.append('_csrf', csrf); body = fd; }
      const res = await fetch(base + url, { method, headers: h, body, redirect: 'manual' });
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
  };
  return c;
}

const admin = client();
const sara = client(); // موظفة دار التجربة
const ids = {};

function countForm(cityId, period, lines, extra = {}) {
  return {
    city_id: String(cityId), period, count_date: `${period}-28`, employee_name: 'سارة', cases_count: '3', confirm: '1',
    l_grp: lines.map((l) => l[0]), l_name: lines.map((l) => l[1]), l_unit: lines.map((l) => l[2]),
    l_open: lines.map((l) => l[3]), l_buy: lines.map((l) => l[4]), l_used: lines.map((l) => l[5]),
    l_rem: lines.map((l) => l[6]), l_notes: lines.map(() => ''),
    ...extra,
  };
}

test('تجهيز: مشرف، داران، وموظفة مرتبطة بدار واحدة', async () => {
  await admin.get('/setup');
  let r = await admin.post('/setup', { code: authMod.setupCode, full_name: 'المشرف', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);
  await admin.get('/admin/settings');
  await admin.post('/admin/cities', { name: 'دار التجربة' });
  await admin.post('/admin/cities', { name: 'دار أخرى' });
  const cities = db.prepare('SELECT id, name FROM cities ORDER BY id').all();
  ids.city = cities[0].id;
  ids.other = cities[1].id;
  await admin.post('/admin/branches', { city_id: ids.city, name: 'العهد' });
  await admin.post('/admin/branches', { city_id: ids.other, name: 'العهد' });
  const branch = db.prepare('SELECT id FROM branches WHERE city_id = ?').get(ids.city).id;
  await admin.get('/admin/users/new');
  r = await admin.post('/admin/users/new', { full_name: 'سارة', username: 'sara', password: 'TempPass123', role: 'uploader', is_active: '1', branch_ids: [String(branch)] });
  assert.equal(r.status, 302);
  await sara.get('/login');
  r = await sara.post('/login', { username: 'sara', password: 'TempPass123' });
  assert.equal(r.status, 302);
  await sara.get('/account/password');
  r = await sara.post('/account/password', { current: 'TempPass123', password: 'SaraPass123', password2: 'SaraPass123' });
  assert.equal(r.status, 302);
});

test('الموظفة ترى دارها فقط، ولا تدخل جرد دار أخرى أو خارج السنة', async () => {
  let r = await sara.get('/inventory');
  assert.equal(r.status, 200);
  assert.match(r.text, /دار التجربة/);
  assert.doesNotMatch(r.text, /دار أخرى/);
  r = await sara.get(`/inventory/new?city=${ids.other}&period=${CUR}`);
  assert.equal(r.status, 403);
  r = await sara.get(`/inventory/new?city=${ids.city}&period=${Number(YEAR) + 1}-01`);
  assert.equal(r.status, 400, 'شهر خارج سنة الجرد يُرفض');
  r = await sara.get(`/inventory/new?city=${ids.city}&period=${Number(YEAR) - 1}-12`);
  assert.equal(r.status, 400);
  if (CUR.slice(5) !== '12') {
    r = await sara.get(`/inventory/new?city=${ids.city}&period=${shiftPeriod(CUR, 1)}`);
    assert.equal(r.status, 400, 'شهر لم يبدأ يُرفض');
  }
  r = await sara.get('/admin/inventory');
  assert.equal(r.status, 403);
});

test('التحقق من الكميات، ثم الإرسال، ثم منع التعديل والإرسال الثاني', async () => {
  const period = `${YEAR}-01`;
  let r = await sara.get(`/inventory/new?city=${ids.city}&period=${period}`);
  assert.equal(r.status, 200);
  // كمية ناقصة وكمية نصية
  r = await sara.post('/inventory', countForm(ids.city, period, [
    ['معلبات', 'تونة', 'كرتون', '3', '', '2', '1'],
    ['', 'سكر', 'كيس', 'نص', '1', '0', '1'],
  ]));
  assert.equal(r.status, 400);
  assert.match(r.text, /أدخل الكمية المشتراة/);
  assert.match(r.text, /يجب أن تكون رقماً/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM inventory_counts').get().n, 0);
  // بدون تأكيد
  r = await sara.post('/inventory', countForm(ids.city, period, [['', 'تونة', 'كرتون', '3', '0', '2', '1']], { confirm: '' }));
  assert.equal(r.status, 400);

  r = await sara.post('/inventory', countForm(ids.city, period, [
    ['معلبات', 'تونة', 'كرتون', '3', '0', '2', '1'],
    ['معلبات', 'قشطة', 'كرتون', '1/2', '2', '٢', '0'], // 0.5 + 2 − 2 = 0.5 لكن المتبقي 0 → فرق
    ['', 'سكر', 'كيس', '1', '1', '2', '0'],
    ['', '', '', '', '', '', ''], // سطر فارغ يُتجاهل
  ]));
  assert.equal(r.status, 302);
  ids.count1 = Number(r.location.split('/').pop());
  const lines = db.prepare('SELECT * FROM inventory_lines WHERE count_id = ? ORDER BY sort').all(ids.count1);
  assert.equal(lines.length, 3);
  assert.equal(lines[1].opening, 0.5);
  assert.equal(lines[1].used, 2);

  r = await sara.get(`/inventory/${ids.count1}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /نهائي ولا يمكن تعديله/);
  assert.doesNotMatch(r.text, /إعادة فتح الجرد/, 'الموظفة لا ترى زر إعادة الفتح');

  // إرسال ثانٍ لنفس الشهر
  r = await sara.post('/inventory', countForm(ids.city, period, [['', 'تونة', 'كرتون', '9', '0', '0', '9']]));
  assert.equal(r.status, 400);
  assert.match(r.text, /مسبقاً/);
  r = await sara.get(`/inventory/new?city=${ids.city}&period=${period}`);
  assert.equal(r.location, `/inventory/${ids.count1}`);
  // لا يوجد مسار للتعديل، وقاعدة البيانات نفسها تمنعه
  r = await sara.post(`/admin/inventory/${ids.count1}/reopen`, { reason: 'x' });
  assert.equal(r.status, 403);
  assert.throws(() => db.exec(`UPDATE inventory_lines SET remaining = 99`), /locked/);
  assert.throws(() => db.exec(`DELETE FROM inventory_lines`), /locked/);
  assert.throws(() => db.exec(`UPDATE inventory_counts SET employee_name = 'x'`), /locked/);
  assert.throws(() => db.exec(`DELETE FROM inventory_counts`), /locked/);
});

test('جرد الشهر التالي يبدأ بأصناف الشهر السابق ومتبقيه', async (t) => {
  if (CUR.slice(5) === '01') return t.skip('يحتاج شهرين مفتوحين');
  const r = await sara.get(`/inventory/new?city=${ids.city}&period=${YEAR}-02`);
  assert.equal(r.status, 200);
  assert.match(r.text, /value="تونة"/);
  assert.match(r.text, /name="l_open" value="1"/);
  assert.match(r.text, /مأخوذة من جرد/);
});

test('المشرف يرى المتابعة والملخص ويصدّر Excel', async () => {
  let r = await admin.get(`/admin/inventory?period=${YEAR}-01`);
  assert.equal(r.status, 200);
  assert.match(r.text, /1 \/ 2 أرسلت/);
  assert.match(r.text, /href="\/inventory\/\d+"/);
  r = await admin.get('/admin/inventory/export.xlsx');
  assert.equal(r.status, 200);
  const wb = XLSX.read(r.buf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['الملخص', 'التفاصيل']);
  const summary = XLSX.utils.sheet_to_json(wb.Sheets['الملخص'], { header: 1 });
  const row = summary.find((x) => x[0] === 'دار التجربة' && x[2] === 'مُرسل');
  assert.ok(row);
  assert.equal(row[6], 3); // أصناف
  assert.equal(row[7], 2); // نافدة (قشطة وسكر)
  assert.equal(row[8], 1); // فيها فرق: القشطة فقط (0.5 + 2 − 2 = 0.5 والمتبقي 0)
  const details = XLSX.utils.sheet_to_json(wb.Sheets['التفاصيل'], { header: 1 });
  assert.equal(details.length, 4);
});

test('إعادة الفتح تحتاج سبباً، تحفظ القديم، وتسمح بإدخال جديد', async () => {
  await admin.get(`/inventory/${ids.count1}`);
  let r = await admin.post(`/admin/inventory/${ids.count1}/reopen`, { reason: '' });
  assert.equal(db.prepare('SELECT reopened_at FROM inventory_counts WHERE id = ?').get(ids.count1).reopened_at, null);
  r = await admin.post(`/admin/inventory/${ids.count1}/reopen`, { reason: 'خطأ في كمية التونة' });
  assert.equal(r.status, 302);
  r = await sara.get(`/inventory/${ids.count1}`);
  assert.match(r.text, /أُعيد فتحه/);
  assert.throws(() => db.exec(`UPDATE inventory_counts SET reopened_at = NULL WHERE id = ${ids.count1}`), /locked/);
  r = await sara.get(`/inventory/new?city=${ids.city}&period=${YEAR}-01`);
  assert.equal(r.status, 200);
  r = await sara.post('/inventory', countForm(ids.city, `${YEAR}-01`, [['', 'تونة', 'كرتون', '3', '0', '2', '1']]));
  assert.equal(r.status, 302);
  const audit = db.prepare(`SELECT action FROM audit_log WHERE action LIKE 'inventory_%'`).all().map((x) => x.action);
  assert.deepEqual(audit.filter((a) => a !== 'inventory_export'), ['inventory_submit', 'inventory_reopen', 'inventory_submit']);
});

test('المشرف يعدّل الجرد المرسل ويحذفه ويسترجعه، والنسخ القديمة محفوظة، والموظفة لا تستطيع', async () => {
  const live = () => db.prepare(`SELECT * FROM inventory_counts WHERE city_id = ? AND period = ? AND reopened_at IS NULL`).get(ids.city, `${YEAR}-01`);
  const first = live();
  // الموظفة لا تعدّل ولا تحذف
  await sara.get(`/inventory/${first.id}`);
  let r = await sara.post(`/admin/inventory/${first.id}/delete`, {});
  assert.notEqual(r.status, 302);
  assert.equal(live().id, first.id);
  // التعديل: صفحة معبأة بالأصناف، والحفظ يُنشئ نسخة جديدة ويغلق القديمة
  r = await admin.get(`/admin/inventory/${first.id}/edit`);
  assert.equal(r.status, 200);
  assert.match(r.text, /حفظ التعديل/);
  assert.match(r.text, /value="تونة"/);
  r = await admin.post(`/admin/inventory/${first.id}/edit`, countForm(ids.city, `${YEAR}-01`, [['', 'تونة', 'كرتون', '3', '0', '2', '1'], ['', 'رز', 'كيس', '5', '0', '1', '4']]));
  assert.equal(r.status, 302);
  const edited = live();
  assert.notEqual(edited.id, first.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inventory_lines WHERE count_id = ?').get(edited.id).n, 2);
  assert.equal(db.prepare('SELECT closed_kind FROM inventory_counts WHERE id = ?').get(first.id).closed_kind, 'edit');
  // الحذف إلى السلة، ثم الاسترجاع بنسخة مطابقة
  await admin.get(`/inventory/${edited.id}`);
  r = await admin.post(`/admin/inventory/${edited.id}/delete`, {});
  assert.equal(r.status, 302);
  assert.equal(live(), undefined);
  r = await admin.get('/admin/trash');
  assert.match(r.text, /جرد مخزون محذوف \(1\)/);
  r = await admin.post(`/admin/inventory/${edited.id}/restore`, {});
  assert.equal(r.status, 302);
  const restored = live();
  assert.ok(restored && restored.id !== edited.id);
  assert.deepEqual(db.prepare('SELECT name, remaining FROM inventory_lines WHERE count_id = ? ORDER BY sort').all(restored.id).map((x) => [x.name, x.remaining]), [['تونة', 1], ['رز', 4]]);
  // البيانات المرسلة نفسها لا تتغير أبداً
  assert.throws(() => db.exec(`UPDATE inventory_counts SET notes = 'x' WHERE id = ${edited.id}`), /locked/);
  const acts = db.prepare(`SELECT action FROM audit_log WHERE action IN ('inventory_edit','inventory_delete','inventory_restore')`).all().map((x) => x.action);
  assert.deepEqual(acts, ['inventory_edit', 'inventory_delete', 'inventory_restore']);
});

test('قائمة أصناف الدار تُلصق من Google Sheets وتظهر في أول جرد', async () => {
  await admin.get(`/admin/inventory/items?city=${ids.other}`);
  const pasted = 'م\tاسم الصنف\tالكمية الموجودة بداية الشهر\nمعلبات\t1\tتونة الخير\t3 كراتين\n\t2\tقشطة حلا\t2 كرتون\nألبان\t3\tلبنه بالكيلو\t2 كيلو';
  let r = await admin.post('/admin/inventory/items', { city_id: String(ids.other), items: pasted });
  assert.equal(r.status, 302);
  const tpl = db.prepare('SELECT grp, name, unit FROM inventory_templates WHERE city_id = ? ORDER BY sort').all(ids.other);
  assert.deepEqual(tpl.map((x) => [x.grp, x.name, x.unit]), [['معلبات', 'تونة الخير', 'كرتون'], ['معلبات', 'قشطة حلا', 'كرتون'], ['ألبان', 'لبنه بالكيلو', 'كيلو']]);
  r = await admin.get(`/inventory/new?city=${ids.other}&period=${YEAR}-01`);
  assert.equal(r.status, 200);
  assert.match(r.text, /value="لبنه بالكيلو"/);
  r = await sara.get(`/admin/inventory/items?city=${ids.other}`);
  assert.equal(r.status, 403);
});

test('المشرفة ترفع جرد دار من ملف Excel: يُعبّأ النموذج للمراجعة ثم يُرسل', async () => {
  const P = `${YEAR}-02`;
  const xlsx = (aoa) => new Blob([XLSX.write((() => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'جرد'); return wb; })(), { type: 'buffer', bookType: 'xlsx' })]);
  const send = (aoa, city = ids.other, period = P) => { const fd = new FormData(); fd.append('city_id', String(city)); fd.append('period', period); fd.append('file', xlsx(aoa), 'جرد الدار.xlsx'); return admin.req('POST', '/admin/inventory/upload', { fd }); };
  let r = await admin.get('/admin/inventory');
  assert.match(r.text, /رفع جرد دار من ملف Excel/);
  // ملف فيه الكمية الموجودة فقط: بداية الشهر = المتبقي، المشتراة والمستخدمة 0
  r = await send([['جرد دار أخرى'], ['المجموعة', 'اسم الصنف', 'الوحدة', 'الكمية الموجودة', 'ملاحظات'], ['معلبات', 'تونة الخير', 'كرتون', 2, ''], ['', 'قشطة حلا', 'كرتون', '1/2', 'قريبة الانتهاء'], ['الإجمالي', '', '', 2.5, '']]);
  assert.equal(r.status, 200);
  assert.match(r.text, /قُرئ <b>2<\/b> صنف/);
  assert.match(r.text, /الملف ليس فيه: <b>بداية الشهر، المشتراة، المستخدمة<\/b>/);
  assert.match(r.text, /value="قشطة حلا"/);
  assert.equal((r.text.match(/name="l_grp" value="معلبات"/g) || []).length, 2); // خلية المجموعة المدمجة
  assert.equal(db.prepare('SELECT COUNT(*) n FROM inventory_counts WHERE city_id = ? AND period = ?').get(ids.other, P).n, 0); // لم يُحفظ شيء
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'inventory_upload'").get());
  // كل الأعمدة موجودة: تُقرأ كما هي، ثم يُرسل الجرد
  r = await send([['الصنف', 'الوحدة', 'بداية الشهر', 'المشتراة', 'المستخدمة', 'المتبقية'], ['رز', 'كيس', 5, 2, 3, 4]]);
  assert.match(r.text, /name="l_open" value="5"/);
  assert.match(r.text, /name="l_rem" value="4"/);
  r = await admin.post('/inventory', countForm(ids.other, P, [['', 'رز', 'كيس', '5', '2', '3', '4']], { employee_name: 'المشرفة' }));
  assert.equal(r.status, 302);
  // جرد مُرسل للشهر نفسه: لا يُعبّأ نموذج جديد
  r = await send([['اسم الصنف', 'المتبقية'], ['رز', 1]]);
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/inventory\/\d+$/);
  // ملف بلا عمود الصنف
  r = await send([['شيء', 'آخر'], [1, 2]], ids.other, `${YEAR}-03`);
  assert.equal(r.status, 302);
  assert.match(r.location, /\/admin\/inventory/);
  // الموظفة لا تستطيع
  const fd = new FormData(); fd.append('city_id', String(ids.city)); fd.append('period', P);
  r = await sara.req('POST', '/admin/inventory/upload', { fd });
  assert.equal(r.status, 403);
});

test('حساب الدار يرفع جرد داره من ملف Excel، ولا يرفع لدار أخرى', async (t) => {
  if (CUR.slice(5) < '02') return t.skip('يحتاج شهرين مفتوحين');
  const P = `${YEAR}-02`;
  const xlsx = () => new Blob([XLSX.write((() => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['اسم الصنف', 'الوحدة', 'المتبقية'], ['عدس', 'كيس', 3]]), 'جرد'); return wb; })(), { type: 'buffer', bookType: 'xlsx' })]);
  const send = (city) => { const fd = new FormData(); fd.append('city_id', String(city)); fd.append('period', P); fd.append('file', xlsx(), 'جرد.xlsx'); return sara.req('POST', '/inventory/upload', { fd }); };
  let r = await sara.get('/inventory');
  assert.match(r.text, /رفع جرد من ملف Excel/);
  assert.match(r.text, new RegExp(`name="city_id" value="${ids.city}"`));
  r = await send(ids.city);
  assert.equal(r.status, 200);
  assert.match(r.text, /قُرئ <b>1<\/b> صنف/);
  assert.match(r.text, /value="عدس"/);
  assert.match(r.text, /action="\/inventory"/);
  r = await send(ids.other);
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/inventory/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM inventory_counts WHERE city_id = ? AND period = ?').get(ids.other, P).n, 1); // جرد المشرفة فقط
});

test('المتبقي يترحّل تلقائياً إلى بداية الشهر التالي، ويتحدّث لو عُدّل الشهر السابق بعده', async (t) => {
  if (CUR.slice(5) < '03') return t.skip('يحتاج ثلاثة أشهر مفتوحة');
  const live = (p) => db.prepare('SELECT * FROM inventory_counts WHERE city_id = ? AND period = ? AND reopened_at IS NULL').get(ids.other, p);
  const opening = (p, name) => db.prepare('SELECT opening FROM inventory_lines WHERE count_id = ? AND name = ?').get(live(p).id, name)?.opening;
  // جرد فبراير للدار الأخرى: رز متبقيه 4. جرد مارس يكتب بداية خاطئة (9) وصنفاً جديداً (سكر)
  await admin.get(`/inventory/new?city=${ids.other}&period=${YEAR}-03`);
  let r = await admin.post('/inventory', countForm(ids.other, `${YEAR}-03`, [['', 'رز', 'كيس', '9', '1', '2', '3'], ['', 'سكر', 'كيس', '2', '0', '0', '2']], { employee_name: 'المشرفة' }));
  assert.equal(r.status, 302);
  assert.equal(opening(`${YEAR}-03`, 'رز'), 4); // من متبقي فبراير لا مما كُتب
  assert.equal(opening(`${YEAR}-03`, 'سكر'), 2); // صنف جديد: كما كُتب
  // نموذج التعديل: بداية الرز مقفلة
  r = await admin.get(`/admin/inventory/${live(`${YEAR}-03`).id}/edit`);
  assert.match(r.text, /name="l_open" value="4" class="w-qty carried"[^>]*readonly/);
  assert.match(r.text, /تُرحَّل تلقائياً من المتبقي في جرد/);
  // تعديل فبراير (المتبقي 6) يحدّث بداية مارس تلقائياً
  const feb = live(`${YEAR}-02`);
  await admin.get(`/admin/inventory/${feb.id}/edit`);
  r = await admin.post(`/admin/inventory/${feb.id}/edit`, countForm(ids.other, `${YEAR}-02`, [['', 'رز', 'كيس', '5', '4', '3', '6']], { employee_name: 'المشرفة' }));
  assert.equal(r.status, 302);
  assert.equal(opening(`${YEAR}-03`, 'رز'), 6);
  assert.equal(opening(`${YEAR}-03`, 'سكر'), 2);
  const log = db.prepare("SELECT summary, details FROM audit_log WHERE action = 'inventory_carry' ORDER BY id DESC").get();
  assert.match(log.summary, /ترحيل المتبقي إلى بداية الشهر .* \(1 صنف\)/);
  assert.match(log.details, /رز/);
});

test('تحليل الاستهلاك حسب عدد الحالات: معدل الحالة شهرياً ومقارنته بمتوسط الدور', async () => {
  const { consumptionAnalysis, caseDarsOf } = await import('../src/inventoryAnalysis.js');
  assert.deepEqual(caseDarsOf('دار جده'), ['جدة']);
  assert.deepEqual(caseDarsOf('دار عسير'), ['أبها', 'بيشة']); // دار عسير = أبها وبيشة في تقرير الحالات
  assert.deepEqual(caseDarsOf('دار سكاكا'), ['سكاكا']);
  // شهر خارج بقية الاختبارات: دار التجربة حالتان، والدار الأخرى 6 حالات (العدد الذي كتبته الدار)
  const P = `${Number(YEAR) - 1}-06`;
  const uid = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  const addCount = (city, cases, lines) => {
    const id = Number(db.prepare('INSERT INTO inventory_counts (city_id, period, count_date, employee_name, cases_count, submitted_by) VALUES (?,?,?,?,?,?)').run(city, P, `${P}-28`, 'اختبار', cases, uid).lastInsertRowid);
    lines.forEach(([name, unit, used], i) => db.prepare('INSERT INTO inventory_lines (count_id, sort, name, unit, opening, purchased, used, remaining) VALUES (?,?,?,?,?,?,?,?)').run(id, i, name, unit, 20, 5, used, 25 - used));
  };
  addCount(ids.city, 2, [['حليب', 'علبة', 12], ['سكر', 'كيس', 2], ['زيت', 'لتر', 3]]);
  addCount(ids.other, 6, [['حليب', 'علبة', 6], ['سكر', 'كيس', 6]]);
  const a = consumptionAnalysis({ from: P, to: P, caseStats: () => null });
  const test1 = a.dars.find((d) => d.cityId === ids.city);
  const other = a.dars.find((d) => d.cityId === ids.other);
  const it = (d, n) => d.items.find((x) => x.name === n);
  // حليب: 12 ÷ 2 = 6 للحالة، و 6 ÷ 6 = 1، والمتوسط (12+6) ÷ (2+6) = 2.25
  assert.deepEqual([it(test1, 'حليب').rate, it(other, 'حليب').rate, it(test1, 'حليب').avg], [6, 1, 2.25]);
  assert.deepEqual([it(test1, 'حليب').status, it(other, 'حليب').status], ['high', 'low']);
  assert.equal(it(test1, 'سكر').status, 'normal'); // 1 للحالة عند الدارين
  assert.equal(it(test1, 'زيت').status, null); // صنف عند دار واحدة: بلا تقييم
  assert.deepEqual([test1.caseMonths, test1.source, test1.high.length, other.low.length], [2, 'dar', 1, 1]);
  assert.equal(a.top[0].name, 'حليب');
  // الصفحة والتنزيل
  let r = await admin.get(`/admin/inventory/analysis?year=${YEAR}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /تحليل استهلاك المخزون حسب عدد الحالات/);
  r = await admin.get(`/admin/inventory?year=${YEAR}`);
  assert.match(r.text, /href="\/admin\/inventory\/analysis\?year=\d{4}"/);
  r = await admin.get(`/admin/inventory/analysis.xlsx?year=${YEAR}`);
  assert.equal(r.status, 200);
  assert.deepEqual(XLSX.read(r.buf, { type: 'buffer' }).SheetNames, ['ملخص الدور', 'تفاصيل الأصناف']);
  r = await sara.get(`/admin/inventory/analysis?year=${YEAR}`);
  assert.notEqual(r.status, 200); // للمشرفات فقط
});
