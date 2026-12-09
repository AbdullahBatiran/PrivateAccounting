process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار شامل للصلاحيات وسير العمل. التشغيل: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
// سنوات النظام حول السنة الحالية حتى يمكن الرفع أثناء الاختبار
const START = new Date().getUTCFullYear() - 1;
process.env.APP_START_YEAR = String(START);
process.env.APP_END_YEAR = String(START + 2);
// بيانات الصرف المطلوبة في كل رفع (تدخل التقرير المالي)
const EXP = { expense_reason: 'إعاشة دار الرياض', payee: 'شركة نودا للتجارة', amount: '100', expense_date: `${START + 1}-01-05` };

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const XLSX = (await import('xlsx')).default;
const { currentPeriod, shiftPeriod } = await import('../src/util.js');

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
  db.close(); // على ويندوز لا يمكن حذف ملف قاعدة بيانات مفتوح
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** عميل بسيط يحتفظ بالكوكيز */
function client() {
  let cookie = '';
  let csrf = '';
  const c = {
    async req(method, url, { form, body, headers = {}, accept } = {}) {
      const h = { ...headers };
      if (cookie) h.cookie = cookie;
      if (accept) h.accept = accept;
      let payload = body;
      if (form) {
        h['content-type'] = 'application/x-www-form-urlencoded';
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries({ _csrf: csrf, ...form })) {
          for (const item of [].concat(v)) sp.append(k, item);
        }
        payload = sp.toString();
      }
      const res = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
      const set = res.headers.getSetCookie?.() || [];
      for (const s of set) {
        const [kv] = s.split(';');
        if (kv.startsWith('sid=')) cookie = kv.endsWith('=') ? '' : kv;
      }
      const type = res.headers.get('content-type') || '';
      const isText = type.includes('text') || type.includes('json');
      const buf = Buffer.from(await res.arrayBuffer());
      const text = isText ? buf.toString('utf8') : '';
      const m = text.match(/name="_csrf" value="([^"]+)"/);
      if (m) csrf = m[1];
      return { status: res.status, location: res.headers.get('location'), text, buf, headers: res.headers };
    },
    get: (url, o) => c.req('GET', url, o),
    post: (url, form, o = {}) => c.req('POST', url, { ...o, form }),
    async upload(url, fields, files, { withCsrf = true } = {}) {
      const fd = new FormData();
      if (withCsrf) fd.append('_csrf', csrf);
      for (const [k, v] of Object.entries({ confirm_dup: '1', ...fields })) fd.append(k, v); // التكرار يُختبر وحده
      for (const f of files) fd.append(f.field || 'files', new Blob([f.data], { type: f.type || 'application/octet-stream' }), f.name);
      return c.req('POST', url, { body: fd, accept: 'application/json' });
    },
    get csrf() { return csrf; },
  };
  return c;
}

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
function xlsxBuf() {
  const ws = XLSX.utils.aoa_to_sheet([['البند', 'المبلغ'], ['مبيعات نقدية', 1500], ['مصروفات', 300]]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'ملخص');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

const admin = client();
const alice = client(); // مستخدم رفع لفرع الرياض - العليا
const bob = client(); // مستخدم رفع لفرع جدة
const ids = {};

test('الإعداد الأولي وإنشاء المشرف', async () => {
  let r = await admin.get('/');
  assert.equal(r.location, '/setup');
  r = await admin.get('/setup');
  r = await admin.post('/setup', { code: '000000', full_name: 'المشرف', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 400, 'رمز إعداد خاطئ يجب أن يُرفض');
  r = await admin.post('/setup', { code: authMod.setupCode, full_name: 'أحمد المشرف', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);
  r = await admin.get('/admin/settings');
  assert.equal(r.status, 200);
  assert.match(r.text, /المدن والفروع/);
  // بعد الإعداد لا يمكن إعادة الإعداد
  const other = client();
  r = await other.get('/setup');
  assert.equal(r.location, '/login');
});

test('إضافة مدن وفروع ومستخدمين', async () => {
  await admin.get('/admin/settings');
  await admin.post('/admin/cities', { name: 'الرياض' });
  await admin.post('/admin/cities', { name: 'جدة' });
  let r = await admin.post('/admin/cities', { name: 'الرياض' });
  const cities = db.prepare('SELECT * FROM cities ORDER BY id').all();
  assert.equal(cities.length, 2, 'اسم مدينة مكرر يجب أن يُرفض');
  await admin.post('/admin/branches', { city_id: cities[0].id, name: 'فرع العليا' });
  await admin.post('/admin/branches', { city_id: cities[0].id, name: 'فرع النخيل' });
  await admin.post('/admin/branches', { city_id: cities[1].id, name: 'فرع التحلية' });
  const branches = db.prepare('SELECT * FROM branches ORDER BY id').all();
  assert.equal(branches.length, 3);
  [ids.olaya, ids.nakheel, ids.jeddah] = branches.map((b) => b.id);

  await admin.get('/admin/users/new');
  r = await admin.post('/admin/users/new', { full_name: 'علياء', username: 'alice', role: 'uploader', password: 'Temp12345', is_active: '1', branch_ids: [String(ids.olaya)] });
  assert.equal(r.status, 302);
  r = await admin.post('/admin/users/new', { full_name: 'بدر', username: 'bob', role: 'uploader', password: 'Temp12345', is_active: '1', branch_ids: [String(ids.jeddah)] });
  assert.equal(r.status, 302);
  r = await admin.post('/admin/users/new', { full_name: 'بلا فرع', username: 'nobranch', role: 'uploader', password: 'Temp12345', is_active: '1' });
  assert.equal(r.status, 400, 'مستخدم رفع بلا فرع يجب أن يُرفض');
});

test('الدخول وإجبار تغيير كلمة المرور المؤقتة', async () => {
  for (const [c, u] of [[alice, 'alice'], [bob, 'bob']]) {
    let r = await c.post('/login', { username: u, password: 'wrong-pass' });
    assert.equal(r.status, 401);
    r = await c.post('/login', { username: u, password: 'Temp12345' });
    assert.equal(r.status, 302);
    r = await c.get('/upload');
    assert.equal(r.location, '/account/password', 'يجب تحويله لتغيير كلمة المرور');
    r = await c.get('/account/password');
    r = await c.post('/account/password', { current: 'Temp12345', password: 'MyNewPass1', password2: 'MyNewPass1' });
    assert.equal(r.status, 302);
    r = await c.get('/upload');
    assert.equal(r.status, 200);
  }
});

test('مستخدم الرفع يرفع ملفات بأسماء عربية', async () => {
  let r = await alice.get('/upload');
  assert.match(r.text, /فرع العليا/);
  assert.doesNotMatch(r.text, /فرع التحلية/, 'لا يرى فروعاً غير مسموحة');
  const period = currentPeriod();
  r = await alice.upload('/upload', { ...EXP, branch_id: String(ids.olaya), period, category_id: '1', amount: '١٬٥٠٠٫٥٠', notes: 'مبيعات الأسبوع الأول' }, [
    { name: 'فاتورة رقم ١.pdf', data: PDF, type: 'application/pdf' },
    { name: 'إيصال.png', data: PNG, type: 'image/png' },
    { name: 'ملخص المبيعات.xlsx', data: xlsxBuf() },
  ]);
  assert.equal(r.status, 200, r.text);
  const j = JSON.parse(r.text);
  assert.ok(j.ok);
  ids.subA = j.id;
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(j.id);
  assert.equal(sub.amount, 1500.5);
  const files = db.prepare('SELECT * FROM files WHERE submission_id = ? ORDER BY id').all(j.id);
  assert.deepEqual(files.map((f) => f.original_name), ['فاتورة رقم ١.pdf', 'إيصال.png', 'ملخص المبيعات.xlsx']);
  assert.deepEqual(files.map((f) => f.kind), ['pdf', 'image', 'excel']);
  ids.fileA = files.map((f) => f.id);

  // بدر يرفع لفرعه عن الشهر السابق
  r = await bob.get('/upload');
  r = await bob.upload('/upload', { ...EXP, branch_id: String(ids.jeddah), period: shiftPeriod(period, -1) }, [{ name: 'كشف.pdf', data: PDF }]);
  ids.subB = JSON.parse(r.text).id;
  ids.fileB = db.prepare('SELECT id FROM files WHERE submission_id = ?').get(ids.subB).id;
});

test('رفض الملفات غير الصالحة والفروع غير المسموحة', async () => {
  await alice.get('/upload');
  let r = await alice.upload('/upload', { ...EXP, branch_id: String(ids.olaya), period: currentPeriod() }, [{ name: 'virus.pdf', data: Buffer.from('MZ\x90\x00 not a pdf') }]);
  assert.equal(r.status, 400);
  assert.match(JSON.parse(r.text).error, /لا يطابق/);
  r = await alice.upload('/upload', { ...EXP, branch_id: String(ids.olaya), period: currentPeriod() }, [{ name: 'page.html', data: Buffer.from('<script>alert(1)</script>') }]);
  assert.equal(r.status, 400);
  r = await alice.upload('/upload', { ...EXP, branch_id: String(ids.jeddah), period: currentPeriod() }, [{ name: 'a.pdf', data: PDF }]);
  assert.equal(r.status, 400, 'لا يمكن الرفع لفرع غير مرتبط به');
  r = await alice.upload('/upload', { ...EXP, branch_id: String(ids.olaya), period: currentPeriod() }, [{ name: 'a.pdf', data: PDF }], { withCsrf: false });
  assert.equal(r.status, 403, 'بدون رمز CSRF يجب أن يُرفض');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM submissions').get().n, 2);
  assert.equal(fs.readdirSync(path.join(dataDir, 'tmp')).length, 0, 'لا تبقى ملفات مؤقتة');
});

test('مستخدم الرفع يرى ملفاته فقط ولا يعدّل ولا يحذف', async () => {
  let r = await alice.get('/my');
  assert.match(r.text, new RegExp(`#${ids.subA}`));
  assert.doesNotMatch(r.text, /كشف\.pdf/);
  r = await alice.get(`/submissions/${ids.subA}`);
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /\/edit"/, 'لا يظهر نموذج التعديل');
  r = await alice.get(`/files/${ids.fileA[0]}/raw`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  r = await alice.get(`/files/${ids.fileA[2]}/view`);
  assert.match(r.text, /مبيعات نقدية/, 'معاينة Excel');

  // ملفات الآخرين
  r = await alice.get(`/submissions/${ids.subB}`);
  assert.equal(r.status, 404);
  r = await alice.get(`/files/${ids.fileB}/raw`);
  assert.equal(r.status, 404);
  r = await alice.get(`/files/${ids.fileB}/view`);
  assert.equal(r.status, 404);

  // صفحات المشرف
  for (const u of ['/admin', '/admin/browse', '/admin/audit', '/admin/users', '/admin/export.zip']) {
    r = await alice.get(u);
    assert.equal(r.status, 403, u);
  }
  // محاولات تعديل/حذف
  r = await alice.post(`/submissions/${ids.subA}/edit`, { branch_id: String(ids.olaya), year: '2020', month: '1' });
  assert.equal(r.status, 403);
  r = await alice.post(`/submissions/${ids.subA}/delete`, {});
  assert.equal(r.status, 403);
  r = await alice.post(`/files/${ids.fileA[0]}/delete`, {});
  assert.equal(r.status, 403);
  r = await alice.post(`/files/${ids.fileA[0]}/rename`, { name: 'x.pdf' });
  assert.equal(r.status, 403);
  r = await alice.upload(`/files/${ids.fileA[0]}/replace`, {}, [{ field: 'file', name: 'b.pdf', data: PDF }]);
  assert.equal(r.status, 403);
  r = await alice.upload(`/submissions/${ids.subA}/files`, {}, [{ name: 'b.pdf', data: PDF }]);
  assert.equal(r.status, 403);
  const files = db.prepare(`SELECT COUNT(*) n FROM files WHERE submission_id = ? AND status='active'`).get(ids.subA).n;
  assert.equal(files, 3, 'لم يتغير شيء');
  assert.equal(db.prepare('SELECT period FROM submissions WHERE id = ?').get(ids.subA).period, currentPeriod());
});

test('المشرف يتصفح ويفلتر حسب الفرع والشهر', async () => {
  let r = await admin.get('/admin');
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /متابعة الرفع الشهري|آخر الرفعات|فروع لم ترفع/); // أقسام أزيلت من لوحة المتابعة
  r = await admin.get('/admin/browse');
  assert.match(r.text, /فرع العليا/);
  assert.match(r.text, /2 إرسال/);
  r = await admin.get(`/admin/browse?branch=${ids.jeddah}`);
  assert.match(r.text, /1 إرسال/);
  const [y, m] = currentPeriod().split('-');
  r = await admin.get(`/admin/browse?year=${y}&month=${Number(m)}`);
  assert.match(r.text, /1 إرسال/);
  assert.match(r.text, new RegExp(`#${ids.subA}`));
  r = await admin.get(`/admin/browse?q=${encodeURIComponent('فاتورة')}`);
  assert.match(r.text, /1 إرسال/);
  r = await admin.get(`/admin/browse?kind=excel`);
  assert.match(r.text, /1 إرسال/);
  r = await admin.get(`/files/${ids.fileB}/view`);
  assert.equal(r.status, 200);
});

test('تصفح الملفات: حذف مباشر للمشرف، وسلة المحذوفات أسفل الصفحة تسترجع خلال شهر', async () => {
  const back = '/admin/browse';
  let r = await admin.get(back);
  assert.match(r.text, new RegExp(`action="/submissions/${ids.subA}/delete"`));
  r = await admin.post(`/submissions/${ids.subA}/delete`, { back });
  assert.equal(r.status, 302);
  assert.equal(r.location, back);
  assert.ok(db.prepare('SELECT deleted_at FROM submissions WHERE id = ?').get(ids.subA).deleted_at);
  r = await admin.get(back);
  assert.match(r.text, /1 إرسال/);
  assert.match(r.text, new RegExp(`action="/submissions/${ids.subA}/restore"`));
  r = await admin.post(`/submissions/${ids.subA}/restore`, { back: `${back}#trash` });
  assert.equal(r.location, `${back}#trash`);
  assert.equal(db.prepare('SELECT deleted_at FROM submissions WHERE id = ?').get(ids.subA).deleted_at, null);
  // الموظفة لا ترى زر الحذف ولا تستطيع الحذف
  r = await bob.get('/my');
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /\/delete"/);
  r = await bob.post(`/submissions/${ids.subA}/delete`, { back });
  assert.notEqual(r.location, back);
  assert.equal(db.prepare('SELECT deleted_at FROM submissions WHERE id = ?').get(ids.subA).deleted_at, null);
});

test('المشرف يعدّل ويستبدل ويحذف ويسترجع مع تسجيل كل شيء', async () => {
  await admin.get(`/submissions/${ids.subA}`);
  let r = await admin.post(`/submissions/${ids.subA}/edit`, { branch_id: String(ids.nakheel), year: String(START), month: '12', category_id: '2', amount: '2000', notes: 'تم التصحيح' });
  assert.equal(r.status, 302);
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(ids.subA);
  assert.equal(sub.period, `${START}-12`);
  assert.equal(sub.branch_id, ids.nakheel);
  const log = db.prepare(`SELECT * FROM audit_log WHERE action = 'submission_update' AND submission_id = ?`).get(ids.subA);
  assert.ok(log);
  const d = JSON.parse(log.details);
  assert.deepEqual(d['الفرع'], ['الرياض / فرع العليا', 'الرياض / فرع النخيل']);
  assert.match(log.username, /أحمد المشرف/);

  r = await admin.upload(`/files/${ids.fileA[0]}/replace`, {}, [{ field: 'file', name: 'فاتورة مصححة.pdf', data: PDF }]);
  assert.equal(r.status, 302);
  const old = db.prepare('SELECT * FROM files WHERE id = ?').get(ids.fileA[0]);
  assert.equal(old.status, 'replaced');
  assert.ok(old.replaced_by);

  await admin.get(`/submissions/${ids.subA}`);
  r = await admin.post(`/files/${ids.fileA[1]}/delete`, {});
  assert.equal(db.prepare('SELECT status FROM files WHERE id = ?').get(ids.fileA[1]).status, 'deleted');
  // مستخدم الرفع لم يعد يرى الملف المحذوف
  r = await alice.get(`/files/${ids.fileA[1]}/raw`);
  assert.equal(r.status, 404);
  r = await admin.post(`/files/${ids.fileA[1]}/restore`, {});
  assert.equal(db.prepare('SELECT status FROM files WHERE id = ?').get(ids.fileA[1]).status, 'active');

  r = await admin.post(`/files/${ids.fileA[2]}/rename`, { name: 'ملخص ديسمبر' });
  assert.equal(db.prepare('SELECT original_name FROM files WHERE id = ?').get(ids.fileA[2]).original_name, 'ملخص ديسمبر.xlsx');

  r = await admin.get(`/submissions/${ids.subA}`);
  assert.match(r.text, /سجل التغييرات على هذا الإرسال/);
  assert.match(r.text, /استبدال ملف/);
  assert.match(r.text, /نسخة مستبدلة/);
});

test('الحذف إلى سلة المحذوفات ثم الحذف النهائي', async () => {
  await admin.get(`/submissions/${ids.subB}`);
  let r = await admin.post(`/submissions/${ids.subB}/delete`, {});
  assert.equal(r.status, 302);
  r = await bob.get(`/submissions/${ids.subB}`);
  assert.equal(r.status, 404, 'صاحب الإرسال لا يراه بعد حذفه');
  r = await admin.get('/admin/trash');
  assert.match(r.text, new RegExp(`#${ids.subB}`));
  r = await admin.post(`/submissions/${ids.subB}/restore`, {});
  r = await bob.get(`/submissions/${ids.subB}`);
  assert.equal(r.status, 200);
  await admin.get(`/submissions/${ids.subB}`);
  await admin.post(`/submissions/${ids.subB}/delete`, {});
  const stored = db.prepare('SELECT stored_name FROM files WHERE submission_id = ?').get(ids.subB).stored_name;
  assert.ok(fs.existsSync(path.join(dataDir, 'uploads', stored)));
  await admin.get('/admin/trash');
  r = await admin.post(`/submissions/${ids.subB}/purge`, {});
  assert.equal(db.prepare('SELECT COUNT(*) n FROM submissions WHERE id = ?').get(ids.subB).n, 0);
  assert.ok(!fs.existsSync(path.join(dataDir, 'uploads', stored)), 'الملف حُذف من القرص');
  assert.ok(db.prepare(`SELECT * FROM audit_log WHERE action = 'submission_purge'`).get());
});

test('التصدير ZIP و Excel', async () => {
  let r = await admin.get('/admin/export.zip');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/zip');
  assert.equal(r.buf.subarray(0, 4).toString('hex'), '504b0304');
  assert.ok(r.buf.includes(Buffer.from(`الرياض/فرع النخيل/${START}-12`)), 'مسار المجلدات داخل الملف المضغوط');
  r = await admin.get('/admin/export.xlsx');
  assert.equal(r.status, 200);
  const wb = XLSX.read(r.buf);
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 });
  assert.equal(rows.length, 2);
  assert.equal(rows[1][2], 'فرع النخيل');
});

test('سجل التغييرات للإضافة فقط ولا يمكن تعديله', async () => {
  const r = await admin.get('/admin/audit?scope=all');
  assert.equal(r.status, 200);
  assert.match(r.text, /رفع جديد/);
  assert.match(r.text, /محاولة دخول فاشلة/);
  assert.throws(() => db.exec(`UPDATE audit_log SET summary = 'x'`), /append-only/);
  assert.throws(() => db.exec(`DELETE FROM audit_log`), /append-only/);
});

test('إيقاف المستخدم يمنعه من الدخول فوراً', async () => {
  await admin.get(`/admin/users`);
  const bobId = db.prepare(`SELECT id FROM users WHERE username='bob'`).get().id;
  await admin.get(`/admin/users/${bobId}`);
  let r = await admin.post(`/admin/users/${bobId}`, { full_name: 'بدر', role: 'uploader', branch_ids: [String(ids.jeddah)] });
  assert.equal(r.status, 302);
  r = await bob.get('/upload');
  assert.equal(r.status, 302);
  assert.match(r.location, /\/login/);
  const b2 = client();
  r = await b2.post('/login', { username: 'bob', password: 'MyNewPass1' });
  assert.equal(r.status, 401);
  // لا يمكن للمشرف إيقاف نفسه
  const adminId = db.prepare(`SELECT id FROM users WHERE username='admin'`).get().id;
  await admin.get(`/admin/users/${adminId}`);
  r = await admin.post(`/admin/users/${adminId}`, { full_name: 'أحمد المشرف', role: 'uploader', is_active: '1' });
  assert.equal(r.status, 400);
});

test('حذف حساب موظف: يختفي ولا يدخل وما رفعه يبقى، ويُسترجع، والحذف النهائي للحساب غير المستخدم فقط', async () => {
  const id = (u) => db.prepare('SELECT id FROM users WHERE username = ?').get(u)?.id;
  const aliceId = id('alice');
  const subsBefore = db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE uploaded_by = ?').get(aliceId).n;
  assert.ok(subsBefore > 0);
  await admin.get(`/admin/users/${aliceId}`);
  let r = await admin.post(`/admin/users/${aliceId}/delete`, {});
  assert.equal(r.status, 302);
  r = await admin.get('/admin/users');
  assert.doesNotMatch(r.text, />alice</);
  // لا تدخل، وجلستها انتهت
  r = await alice.get('/upload');
  assert.match(r.location || '', /\/login/);
  const a2 = client();
  await a2.get('/login');
  r = await a2.post('/login', { username: 'alice', password: 'Alice12345' });
  assert.equal(r.status, 401);
  // ما رفعته باقٍ
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM submissions WHERE uploaded_by = ?').get(aliceId).n, subsBefore);
  // في السلة: استرجاع، ولا حذف نهائي لأن لها ملفات
  r = await admin.get('/admin/trash');
  assert.match(r.text, /حسابات محذوفة \(1\)/);
  assert.match(r.text, /يبقى في السجل/);
  r = await admin.post(`/admin/users/${aliceId}/purge`, {});
  assert.ok(id('alice'), 'لا يُحذف نهائياً حساب له نشاط');
  r = await admin.post(`/admin/users/${aliceId}/restore`, {});
  assert.equal(db.prepare('SELECT deleted_at, is_active FROM users WHERE id = ?').get(aliceId).is_active, 1);
  // حساب جديد لم يُستخدم: يُحذف ثم يُحذف نهائياً
  await admin.get('/admin/users/new');
  await admin.post('/admin/users/new', { full_name: 'تجربة', username: 'oops', role: 'uploader', password: 'Temp12345', is_active: '1', branch_ids: [String(ids.jeddah)] });
  const oops = id('oops');
  await admin.get(`/admin/users/${oops}`);
  await admin.post(`/admin/users/${oops}/delete`, {});
  await admin.get('/admin/trash');
  r = await admin.post(`/admin/users/${oops}/purge`, {});
  assert.equal(id('oops'), undefined);
  // لا يحذف المشرف نفسه
  const adminId = id('admin');
  await admin.get(`/admin/users/${adminId}`);
  await admin.post(`/admin/users/${adminId}/delete`, {});
  assert.equal(db.prepare('SELECT deleted_at FROM users WHERE id = ?').get(adminId).deleted_at, null);
  const acts = db.prepare(`SELECT action FROM audit_log WHERE action IN ('user_delete','user_restore','user_purge')`).all().map((x) => x.action);
  assert.deepEqual(acts, ['user_delete', 'user_restore', 'user_delete', 'user_purge']);
});
