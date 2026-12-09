process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار صفحة «أمر صرف»: الكتابة، الرفع التلقائي لأوامر الصرف والتقرير المالي كملف وورد، التعديل، الحذف،
// وخصوصية التواقيع (لا يراها ولا يستخدمها إلا من رفعها). كل الأسماء هنا مخترعة للاختبار.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-po-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop');
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const XLSX = (await import('xlsx')).default;
const { amountText, dateText, imageInfo } = await import('../src/paymentOrders.js');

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
  return { status: res.status, location: res.headers.get('location'), text, buf, headers: res.headers };
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const docXml = (buf) => {
  const cfb = XLSX.CFB.read(buf, { type: 'buffer' });
  const i = cfb.FullPaths.findIndex((p) => p.endsWith('word/document.xml'));
  return { xml: Buffer.from(cfb.FileIndex[i].content).toString('utf8'), media: cfb.FullPaths.filter((p) => /word\/media\/image/.test(p)) };
};

test('أدوات أمر الصرف: المبلغ والتاريخ بالأرقام العربية وأبعاد الصور', () => {
  assert.equal(amountText(5000), '٥٠٠٠ ريال');
  assert.equal(amountText(88909.92), '٨٨٬٩٠٩٫٩٢ ريال');
  assert.equal(dateText('2026-11-26'), '٢٠٢٦/١١/٢٦');
  assert.deepEqual(imageInfo(PNG), { mime: 'image/png', ext: 'png', width: 1, height: 1 });
  assert.equal(imageInfo(Buffer.from('not an image')), null);
});

test('صفحة أمر صرف: الكتابة والرفع التلقائي والتواقيع الخاصة', async () => {
  await req('GET', '/setup');
  let r = await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة الأولى', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);
  // مجلد أوامر الصرف
  const city = Number(db.prepare("INSERT INTO cities (name) VALUES ('أوامر الصرف')").run().lastInsertRowid);
  const branch = Number(db.prepare('INSERT INTO branches (city_id, name) VALUES (?, ?)').run(city, 'أوامر الصرف').lastInsertRowid);
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('payment_orders_city_id', ?)").run(String(city));
  db.prepare("INSERT INTO users (username, full_name, password_hash, role) SELECT 'admin2', 'المشرفة الثانية', password_hash, 'admin' FROM users WHERE username = 'admin'").run();
  db.prepare("INSERT INTO users (username, full_name, password_hash, role) SELECT 'up', 'موظفة رفع', password_hash, 'uploader' FROM users WHERE username = 'admin'").run();
  const loginAs = async (u) => {
    cookie = ''; await req('GET', '/login');
    const x = await req('POST', '/login', { username: u, password: 'Admin12345' });
    assert.equal(x.status, 302);
  };

  r = await req('GET', '/payment-orders');
  assert.equal(r.status, 200);
  assert.match(r.text, /تواقيعي/);

  // إضافة توقيع: صورة غير صالحة تُرفض، ثم PNG صحيحة
  const sigForm = (label, buf, name) => { const fd = new FormData(); fd.append('_csrf', csrf); fd.append('label', label); fd.append('file', new Blob([buf]), name); return fd; };
  r = await req('POST', '/payment-orders/signatures', sigForm('مديرة تجريبية', Buffer.from('hello'), 'x.png'));
  assert.equal(r.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM signatures').get().n, 0);
  r = await req('POST', '/payment-orders/signatures', sigForm('مديرة تجريبية', PNG, 'sig.png'));
  assert.equal(r.status, 302);
  const sig = db.prepare('SELECT * FROM signatures').get();
  assert.equal(sig.label, 'مديرة تجريبية');
  // ملف التوقيع خارج مجلد الرفعات
  assert.ok(fs.existsSync(path.join(dataDir, 'signatures', sig.stored_name)));
  r = await req('GET', `/payment-orders/signatures/${sig.id}/image`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');

  // النموذج يقترح التوقيع المطابق لاسم الموقّعة من آخر أمر — أول أمر: بلا أسماء
  r = await req('GET', '/payment-orders/new');
  assert.match(r.text, /مديرة الجمعية/);
  assert.match(r.text, /<option value="\d+" >مديرة تجريبية<\/option>|<option value="\d+">مديرة تجريبية<\/option>|مديرة تجريبية<\/option>/);

  const date = `${YEAR}-01-15`;
  const body = {
    addressee_gender: 'f', addressee_name: 'مديرة مالية تجريبية', addressee_title: 'المدير المالي لجمعية حماية الأسرة',
    payee: 'جهة تجريبية للصرف', reason: 'عهدة دار تجريبية', amount: '5000', method: 'حوالة', date,
    signer_title_0: 'مديرة الجمعية', signer_name_0: 'مديرة تجريبية', signer_sig_0: String(sig.id),
    signer_title_1: 'رئيسة مجلس الإدارة', signer_name_1: 'رئيسة تجريبية', signer_sig_1: '',
    signer_title_2: '', signer_name_2: '', signer_sig_2: '',
  };
  // خطأ: بلا اسم الجهة
  r = await req('POST', '/payment-orders/new', { ...body, payee: '' });
  assert.equal(r.status, 400);
  assert.match(r.text, /اكتبي اسم الجهة/);

  const p = new URLSearchParams({ _csrf: csrf, ...body });
  p.append('sections', 'دار الايواء'); p.append('sections', 'قسم غير موجود');
  let res = await fetch(base + '/payment-orders/new', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: p.toString(), redirect: 'manual' });
  assert.equal(res.status, 302);
  const id = Number(res.headers.get('location').split('/').pop());
  const o = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(id);
  assert.deepEqual(JSON.parse(o.sections), ['دار الايواء']);
  // رُفع إلى أوامر الصرف ودخل التقرير المالي
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(o.submission_id);
  assert.equal(sub.branch_id, branch);
  assert.equal(sub.period, `${YEAR}-01`);
  assert.equal(sub.payee, 'جهة تجريبية للصرف');
  assert.equal(sub.amount, 5000);
  assert.equal(sub.expense_type, 'العهد');
  assert.ok(db.prepare('SELECT id FROM expense_entries WHERE order_submission_id = ?').get(sub.id));
  const file = db.prepare('SELECT * FROM files WHERE id = ?').get(o.file_id);
  assert.equal(file.kind, 'word');
  assert.match(file.original_name, /^أمر صرف جهة تجريبية للصرف 15 يناير\.docx$/);

  // ملف الوورد: النص والتوقيع المختار والأرقام العربية
  r = await req('GET', `/payment-orders/${id}/word`);
  assert.equal(r.status, 200);
  assert.equal(r.buf.subarray(0, 2).toString(), 'PK');
  let d = docXml(r.buf);
  assert.match(d.xml, /اعتماد أمر صرف/);
  assert.match(d.xml, /جهة تجريبية للصرف/);
  assert.match(d.xml, /٥٠٠٠ ريال/);
  assert.match(d.xml, /الأستاذة\/ مديرة مالية تجريبية/);
  assert.match(d.xml, /رئيسة تجريبية/);
  assert.doesNotMatch(d.xml, /الأوقاف/);
  assert.equal(d.media.length, 2); // الشعار + توقيع واحد

  // صفحة العرض: صورة التوقيع لصاحبتها
  r = await req('GET', `/payment-orders/${id}`);
  assert.match(r.text, new RegExp(`/payment-orders/signatures/${sig.id}/image`));
  r = await req('GET', `/submissions/${sub.id}`);
  assert.match(r.text, new RegExp(`/payment-orders/${id}"`));

  // مشرفة أخرى: ترى الأمر لكن لا تصل للتوقيع ولا تستخدمه ولا تعدّل الأمر
  await loginAs('admin2');
  // أول أمر لمشرفة أخرى: تأخذ أسماء الموقّعات الثابتة من آخر أمر في النظام، بدون توقيع غيرها، والقسم مطوي
  r = await req('GET', '/payment-orders/new');
  assert.match(r.text, /value="مديرة تجريبية"/);
  assert.match(r.text, /value="رئيسة تجريبية"/);
  assert.match(r.text, /<details class="po-signers-box" >/);
  assert.match(r.text, /تعديل الموقّعين/);
  assert.doesNotMatch(r.text, new RegExp(`option value="${sig.id}"`));
  r = await req('GET', `/payment-orders/signatures/${sig.id}/image`);
  assert.equal(r.status, 404);
  r = await req('GET', `/payment-orders/${id}`);
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /signatures\/\d+\/image/);
  assert.match(r.text, /موقّع/);
  r = await req('GET', '/payment-orders');
  assert.doesNotMatch(r.text, /مديرة تجريبية<\/b>/); // قائمة تواقيعها فارغة
  r = await req('GET', `/payment-orders/${id}/edit`);
  assert.equal(r.status, 404);
  r = await req('POST', `/payment-orders/${id}/delete`, {});
  assert.equal(r.status, 404);
  r = await req('POST', `/payment-orders/signatures/${sig.id}/delete`, {});
  assert.equal(r.status, 404);
  // تحاول استخدام توقيع غيرها في أمر جديد: يُتجاهل
  r = await req('POST', '/payment-orders/new', { ...body, payee: 'جهة ثانية', signer_sig_0: String(sig.id) });
  assert.equal(r.status, 302);
  const id2 = Number(r.location.split('/').pop());
  assert.equal(JSON.parse(db.prepare('SELECT signers FROM payment_orders WHERE id = ?').get(id2).signers)[0].signature_id, '');
  r = await req('GET', `/payment-orders/${id2}/word`);
  assert.equal(docXml(r.buf).media.length, 1); // الشعار فقط

  // موظفة رفع: لا تصل للصفحة
  await loginAs('up');
  r = await req('GET', '/payment-orders');
  assert.equal(r.status, 403);
  r = await req('GET', `/payment-orders/signatures/${sig.id}/image`);
  assert.equal(r.status, 403);

  // صاحبة الأمر: التعديل يحدّث الإرسال ويستبدل الملف، والتكرار يُنبَّه عليه
  await loginAs('admin');
  r = await req('GET', `/payment-orders/${id}/edit`);
  assert.equal(r.status, 200);
  r = await req('POST', '/payment-orders/new', { ...body });
  assert.equal(r.status, 409);
  assert.match(r.text, /أريد حفظه رغم التكرار/);
  r = await req('POST', `/payment-orders/${id}/edit`, { ...body, amount: '6000', sections: 'الأوقاف' });
  assert.equal(r.status, 302);
  const o2 = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(id);
  assert.equal(o2.submission_id, o.submission_id);
  assert.notEqual(o2.file_id, o.file_id);
  assert.equal(db.prepare('SELECT amount FROM submissions WHERE id = ?').get(o.submission_id).amount, 6000);
  assert.equal(db.prepare('SELECT status FROM files WHERE id = ?').get(o.file_id).status, 'replaced');
  r = await req('GET', `/payment-orders/${id}/word`);
  d = docXml(r.buf);
  assert.match(d.xml, /٦٠٠٠ ريال/);
  assert.match(d.xml, /الأوقاف/);

  // النموذج الجديد يتذكر المخاطَبة والموقّعات من آخر أمر
  r = await req('GET', '/payment-orders/new');
  assert.match(r.text, /value="مديرة مالية تجريبية"/);
  assert.match(r.text, /value="رئيسة تجريبية"/);

  // حذف التوقيع يحذف ملفه، والحذف ينقل الإرسال للسلة
  r = await req('POST', `/payment-orders/signatures/${sig.id}/delete`, {});
  assert.equal(r.status, 302);
  assert.ok(!fs.existsSync(path.join(dataDir, 'signatures', sig.stored_name)));
  r = await req('POST', `/payment-orders/${id}/delete`, {});
  assert.equal(r.status, 302);
  assert.ok(db.prepare('SELECT deleted_at FROM submissions WHERE id = ?').get(o.submission_id).deleted_at);
  const acts = db.prepare("SELECT action FROM audit_log WHERE action LIKE 'payment_order_%' OR action LIKE 'signature_%'").all().map((x) => x.action);
  for (const a of ['signature_add', 'payment_order_create', 'payment_order_update', 'signature_delete', 'payment_order_delete']) assert.ok(acts.includes(a), a);
});
