process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار المحتوى المحلي: الفرز على الأوراق، وطرح الضريبة للفواتير الضريبية، وتعديل التصنيف، والتنزيل
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-lc-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const { localContent } = await import('../src/localContent.js');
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

test('المحتوى المحلي: فرز المصروفات وطرح الضريبة وتعديل التصنيف والتنزيل', async () => {
  await req('GET', '/setup');
  await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  await req('GET', '/admin/settings');
  await req('POST', '/admin/cities', { name: 'المقر الرئيسي' });
  const cityId = db.prepare(`SELECT id FROM cities WHERE name = 'المقر الرئيسي'`).get().id;
  await req('POST', '/admin/branches', { city_id: cityId, name: 'المصروفات' });
  const branchId = db.prepare('SELECT id FROM branches WHERE city_id = ?').get(cityId).id;
  const uid = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  const add = (amount, type, reason, payee, date) => {
    const s = db.prepare(`INSERT INTO submissions (branch_id, period, amount, uploaded_by, expense_type, expense_reason, payee, expense_date) VALUES (?,?,?,?,?,?,?,?)`)
      .run(branchId, date.slice(0, 7), amount, uid, type, reason, payee, date);
    db.prepare('INSERT INTO expense_entries (invoice_submission_id) VALUES (?)').run(s.lastInsertRowid);
    return Number(s.lastInsertRowid);
  };
  // فاتورة ضريبية مقروءة: 1150 منها ضريبة 150 ← 1000
  const taxed = add(1150, 'قيود يومية', 'صيانة المكيفات', 'مؤسسة التبريد', `${YEAR}-03-05`);
  const f = db.prepare(`INSERT INTO files (submission_id, original_name, stored_name, kind, mime, size, sha256, uploaded_by) VALUES (?,?,?,?,?,?,?,?)`)
    .run(taxed, 'فاتورة.pdf', 'x/lc1.pdf', 'pdf', 'application/pdf', 10, 'h', uid);
  db.prepare(`INSERT INTO invoice_reads (file_id, submission_id, status, items_json) VALUES (?,?,'done',?)`)
    .run(f.lastInsertRowid, taxed, JSON.stringify([{ kind: 'invoice', supplier_name: 'مؤسسة التبريد', total: 1150, vat: 150, tax: true }]));
  add(500, 'قيود يومية', 'شراء قرطاسية', 'مكتبة', `${YEAR}-04-01`); // غير ضريبية: كاملة
  add(300, 'قيود يومية', 'رسوم بلدية', 'أمانة المنطقة', `${YEAR}-05-01`); // حكومية
  add(800, 'مساعدات', 'مساعدة مالية', 'حالة 1', `${YEAR}-06-01`);

  const lc = localContent(YEAR);
  assert.deepEqual(lc.bySheet.other.map((l) => l.amount), [1000, 500]);
  assert.equal(lc.bySheet.other[0].kind, 'Service');
  assert.equal(lc.vatRemoved, 150);
  assert.equal(lc.totals.gov, 300);
  assert.equal(lc.totals.cash_aid, 800);
  assert.equal(lc.total, 2600);

  let r = await req('GET', `/admin/local-content?year=${YEAR}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /المحتوى المحلي — \d{4}/);
  r = await req('POST', '/admin/local-content/line', { year: String(YEAR), key: lc.bySheet.other[1].key, kind: 'Service', local: 'Foreign' });
  assert.equal(r.status, 302);
  const after2 = localContent(YEAR).bySheet.other[1];
  assert.deepEqual([after2.kind, after2.local, after2.edited], ['Service', 'Foreign', true]);

  // تعديل أي خانة: الاسم والمبلغ والملاحظات ونقل السطر لورقة أخرى، ثم الإرجاع للتلقائي
  const govKey = lc.bySheet.gov[0].key;
  r = await req('POST', '/admin/local-content/line', { year: String(YEAR), key: govKey, supplier: 'رسوم رخصة البلدية', date: `${YEAR}-05-02`, gross: '300', amount: '250', extra: '', notes: 'معدّل', kind: 'Service', local: 'Local', sheet: 'other' });
  assert.equal(r.status, 302);
  let moved = localContent(YEAR).lines.find((l) => l.key === govKey);
  assert.deepEqual([moved.sheet, moved.supplier, moved.date, moved.gross, moved.amount, moved.notes], ['other', 'رسوم رخصة البلدية', `${YEAR}-05-02`, 300, 250, 'معدّل']);
  assert.ok(moved.editedFields.amount && !moved.editedFields.gross, 'القيمة المساوية للتلقائي لا تُحفظ تعديلاً');
  assert.equal(localContent(YEAR).totals.gov, 0);
  r = await req('POST', '/admin/local-content/line', { year: String(YEAR), key: govKey, amount: 'abc' });
  assert.equal(localContent(YEAR).lines.find((l) => l.key === govKey).amount, 250, 'رقم غير صحيح لا يُحفظ');
  r = await req('POST', '/admin/local-content/reset', { year: String(YEAR), key: govKey, sheet: 'other' });
  moved = localContent(YEAR).lines.find((l) => l.key === govKey);
  assert.deepEqual([moved.sheet, moved.amount, moved.edited], ['gov', 300, false]);

  r = await req('GET', `/admin/local-content/excel?year=${YEAR}`);
  const wb = XLSX.read(r.buf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['السلع والخدمات الأخرى', 'دعم الايواء', 'السلع والخدمات (عهد)', 'منصة الإيجار', 'المساعدات المالية', 'المساعدات العينية', 'الخدمات التطوعية', 'المصروفات الحكومية']);
  const o = wb.Sheets['السلع والخدمات الأخرى'];
  assert.deepEqual([o.C5.v, o.F5.v, o.F6.v, o.D6.v], ['مؤسسة التبريد', 1000, 500, 'Foreign']);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'local_content_update'").get());
});

test('يوميات دعم الإيواء تدخل ورقة «دعم الايواء» في الصفحة وExcel، ولا تأخذها الحكومية ولا السلع', async () => {
  const branchId = db.prepare('SELECT id FROM branches LIMIT 1').get().id; const uid = db.prepare('SELECT id FROM users LIMIT 1').get().id;
  const before = localContent(YEAR);
  const ids = [[700, 'يوميات دعم إيواء دار تجريبية', 'موظفة أ'], [300.5, 'يوميات دعم بيشه', 'موظفة ب'], [90, 'سداد يوميات دعم الايواء', 'موظفة ج'], [40, 'دعم الرصيد في البنك', 'بنك']].map(([amount, reason, payee]) => {
    const s = db.prepare(`INSERT INTO submissions (branch_id, period, amount, uploaded_by, expense_type, expense_reason, payee, expense_date) VALUES (?,?,?,?,'قيود يومية',?,?,?)`)
      .run(branchId, `${YEAR}-07`, amount, uid, reason, payee, `${YEAR}-07-02`);
    return Number(db.prepare('INSERT INTO expense_entries (invoice_submission_id) VALUES (?)').run(s.lastInsertRowid).lastInsertRowid);
  });
  const lc = localContent(YEAR);
  assert.deepEqual(lc.bySheet.shelter.map((l) => [l.supplier, l.amount, l.kind, l.notes]), [['موظفة أ', 700, 'Service', ''], ['موظفة ب', 300.5, 'Service', ''], ['موظفة ج', 90, 'Service', '']]);
  assert.equal(lc.totals.shelter, 1090.5);
  assert.deepEqual([lc.totals.gov, Math.round((lc.totals.other - before.totals.other) * 100) / 100], [before.totals.gov, 40]);
  const r = await req('GET', `/admin/local-content?year=${YEAR}`);
  assert.match(r.text, /دعم الايواء — 1,090\.50/);
  const x = await req('GET', `/admin/local-content/excel?year=${YEAR}`);
  const sh = XLSX.read(x.buf, { type: 'buffer' }).Sheets['دعم الايواء'];
  assert.deepEqual([sh.D4.v, sh.H4.v, sh.S4.v, sh.T4.v, sh.X4.v], ['رقم الاقامة', 'يناير', 'ديسمبر', 'نهاية الخدمة المكونة', 'الاجمالي السنوي']);
  assert.deepEqual([sh.C5.v, sh.H5.v, sh.N5.v, sh.X5.v, sh.X5.f, sh.N6.v, sh.C8.v, sh.N8.v, sh.X8.v], ['موظفة أ', '-', 700, 700, 'SUM(H5:W5)', 300.5, 'الإجمالي', 1090.5, 1090.5]);
  for (const id of ids) db.prepare('DELETE FROM expense_entries WHERE id = ?').run(id);
});

test('ورقة دعم الايواء: سطر لكل موظف/ة بالشهور، والمكتوب يدوياً يغلب التقرير، ودمج الاسمين وفصلهما', async () => {
  const branchId = db.prepare('SELECT id FROM branches LIMIT 1').get().id; const uid = db.prepare('SELECT id FROM users LIMIT 1').get().id; const y = String(YEAR);
  const ids = [[100, 'نورة  أحمد التجريبية', '03'], [50, 'نوره احمد التجريبيه', '03'], [70, 'نورة أحمد التجريبية', '04'], [30, 'نورة التجريبية', '05']].map(([a, p, m]) => {
    const s = db.prepare(`INSERT INTO submissions (branch_id, period, amount, uploaded_by, expense_type, expense_reason, payee, expense_date) VALUES (?,?,?,?,'قيود يومية','يوميات دعم إيواء دار تجريبية',?,?)`).run(branchId, `${y}-${m}`, a, uid, p, `${y}-${m}-05`);
    return Number(db.prepare('INSERT INTO expense_entries (invoice_submission_id) VALUES (?)').run(s.lastInsertRowid).lastInsertRowid);
  });
  const T = () => localContent(YEAR).shelter; const row = (n) => T().rows.find((r) => r.name === n); const msg = async () => (await req('GET', `/admin/local-content?year=${y}`)).text;
  const post = (p, f) => req('POST', `/admin/local-content/shelter/${p}`, { year: y, ...f });
  assert.equal(T().rows.length, 2, 'فروق الهمزة والتاء والمسافات شخص واحد');
  const [a, b] = T().rows;
  assert.deepEqual([a.cells.m3.value, a.cells.m4.value, a.total, b.cells.m5.value], [150, 70, 220, 30]);
  // تعديل: شهر سابق، ومبلغ مساوٍ للتقرير لا يُحفظ يدوياً، ونهاية الخدمة
  await msg();
  await post('save', { key: a.key, name: a.name, nationalId: '١٠٠٠٠٠٠٠٠٣', nationality: 'سعودية', saudi: 'سعودي', gender: 'أنثى', m1: '1,000', m3: '150', m4: '0', eos: '500' });
  let x = row(a.name);
  assert.deepEqual([x.cells.m1.value, x.cells.m3.edited, x.cells.m4.value, x.cells.m4.edited, x.cells.eos.value, x.total, x.nationalId, x.gender], [1000, false, 0, true, 500, 1650, '1000000003', 'أنثى']);
  const lc = localContent(YEAR);
  assert.equal(lc.totals.shelter, 1680); assert.equal(lc.total, Math.round(Object.values(lc.totals).reduce((s, n) => s + n, 0) * 100) / 100);
  await post('save', { key: a.key, name: a.name, nationalId: '12' }); await post('save', { key: a.key, name: a.name, m1: 'x' }); await post('save', { key: a.key, name: ' ' });
  assert.equal(row(a.name).total, 1650, 'المدخل غير الصحيح لا يُحفظ');
  // الدمج: كتابة الاسم نفسه، ثم الفصل
  await post('save', { key: b.key, name: a.name, m2: '9' });
  assert.equal(T().rows.length, 1); x = T().rows[0];
  assert.deepEqual([x.cells.m5.value, x.cells.m2.value, x.total, x.merged[0].name, x.nationalId], [30, 9, 1689, b.name, '1000000003']);
  assert.match(await msg(), /فصل الاسمين/);
  await post('unmerge', { key: b.key });
  assert.equal(T().rows.length, 2); assert.equal(row(b.name).cells.m5.value, 30);
  // لا دمج إن كُتب الشهر نفسه يدوياً في السطرين
  await post('save', { key: b.key, name: a.name, m1: '5' });
  assert.equal(T().rows.length, 2); assert.match(await msg(), /لم يُدمج الاسمان/);
  // إرجاع لأرقام التقرير، وإضافة موظفة وحذفها، ولا تكرار
  await post('clear', { key: a.key });
  assert.deepEqual([row(a.name).total, row(a.name).nationalId], [220, '1000000003']);
  await post('clear', { key: b.key });
  await post('add', { name: 'موظفة جديدة', m12: '400' }); await post('add', { name: 'موظفه جديده', m12: '900' });
  assert.deepEqual([T().rows.length, row('موظفة جديدة').total, T().total], [3, 400, 650]);
  await post('clear', { key: row('موظفة جديدة').key });
  assert.equal(T().rows.length, 2);
  for (const id of ids) db.prepare('DELETE FROM expense_entries WHERE id = ?').run(id);
  db.exec('DELETE FROM local_content_shelter');
});

test('بند يدوي في المحتوى المحلي: إضافة وتعديل ونقل وحذف، ويدخل Excel ولا يدخل التقرير المالي', async () => {
  const { reportRows } = await import('../src/expenses.js');
  const logged = () => db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('local_content_add','local_content_delete')").get().n; const before = logged();
  const rep = reportRows({ year: YEAR }).length; const t0 = localContent(YEAR).total;
  const y = String(YEAR); const form = { year: y, sheet: 'kind_aid', supplier: 'متبرع تجريبي', date: `${y}-08-01`, gross: '1,150', amount: '1000', extra: 'أجهزة', notes: 'ملاحظة', kind: 'Goods', local: 'Local' };
  await req('GET', `/admin/local-content?year=${y}`);
  for (const bad of [{ supplier: ' ' }, { date: `${YEAR - 1}-08-01` }, { date: '' }, { gross: 'abc' }, { gross: '-5' }, { gross: '' }, { amount: '2000' }, { sheet: 'x' }]) await req('POST', '/admin/local-content/add', { ...form, ...bad });
  assert.equal(localContent(YEAR).lines.filter((l) => l.manual).length, 0, 'المدخل غير الصحيح لا يُحفظ');
  let r = await req('POST', '/admin/local-content/add', form);
  assert.equal(r.status, 302);
  let [l] = localContent(YEAR).lines.filter((x) => x.manual);
  assert.deepEqual([l.sheet, l.supplier, l.gross, l.amount, l.vat, l.extra, l.notes, l.edited], ['kind_aid', 'متبرع تجريبي', 1150, 1000, 150, 'أجهزة', 'ملاحظة', false]);
  assert.equal(Math.round((localContent(YEAR).total - t0) * 100) / 100, 1000);
  assert.equal(reportRows({ year: YEAR }).length, rep);
  r = await req('GET', `/admin/local-content/excel?year=${y}`);
  assert.equal(XLSX.read(r.buf, { type: 'buffer' }).Sheets['المساعدات العينية'].F5.v, 1000);
  // تعديل: مسح الملاحظات ونقله لورقة الإيواء، والمبلغ الفارغ بدون الضريبة = الكامل
  await req('GET', `/admin/local-content?year=${y}`);
  await req('POST', '/admin/local-content/line', { year: y, key: l.key, supplier: 'موظفة تجريبية', nationalId: '123', date: `${y}-08-02`, gross: '900', amount: '', extra: '', notes: '', kind: 'Service', local: 'Local', sheet: 'shelter' });
  [l] = localContent(YEAR).lines.filter((x) => x.manual);
  assert.deepEqual([l.sheet, l.supplier, l.nationalId, l.date, l.gross, l.amount, l.extra, l.notes, l.kind], ['shelter', 'موظفة تجريبية', '123', `${y}-08-02`, 900, 900, '', '', 'Service']);
  r = await req('GET', `/admin/local-content?year=${y}`);
  assert.match(r.text, />يدوي<\/span>/);
  await req('POST', `/admin/local-content/manual/${l.source.manual}/delete`, { year: y });
  assert.equal(localContent(YEAR).lines.filter((x) => x.manual).length, 0);
  assert.equal(localContent(YEAR).total, t0);
  assert.equal(logged() - before, 2);
});

test('ورقة منصة الإيجار: للمنصة فقط بلا فنادق، واسم المؤجر ورقم هويته مطلوبان', async () => {
  const branchId = db.prepare('SELECT id FROM branches LIMIT 1').get().id; const uid = db.prepare('SELECT id FROM users LIMIT 1').get().id; const y = String(YEAR);
  const add = (type, reason, payee) => { const s = db.prepare(`INSERT INTO submissions (branch_id, period, amount, uploaded_by, expense_type, expense_reason, payee, expense_date) VALUES (?,?,100,?,?,?,?,?)`).run(branchId, `${y}-09`, uid, type, reason, payee, `${y}-09-01`);
    return `expense:${db.prepare('INSERT INTO expense_entries (invoice_submission_id) VALUES (?)').run(s.lastInsertRowid).lastInsertRowid}`; };
  const hotel = add('قيود يومية', 'ايجار فندق تجريبي', 'فندق'); const aid = add('مساعدات', 'مساعدة ايجار سكن', 'حالة'); const plat = add('مساعدات', 'مساعدة', 'منصة ايجار');
  const get = (k) => localContent(YEAR).lines.find((l) => l.key === k);
  assert.deepEqual([get(hotel).sheet, get(aid).sheet, get(plat).sheet], ['other', 'cash_aid', 'rent']);
  assert.deepEqual([get(plat).missing.length, get(hotel).missing.length], [2, 0]);
  let r = await req('GET', `/admin/local-content?year=${y}`);
  assert.match(r.text, /سطر واحد ينقصه/);
  const post = (key, f) => req('POST', '/admin/local-content/line', { year: y, key, ...f });
  await post(plat, { supplier: 'مؤجر تجريبي', nationalId: '123' }); assert.equal(get(plat).edited, false, 'رقم الهوية الناقص لا يُحفظ');
  await post(hotel, { sheet: 'rent' }); assert.equal(get(hotel).sheet, 'other');
  await post(plat, { supplier: 'مؤجر تجريبي', nationalId: '١٠٠٠٠٠٠٠٠١' });
  assert.deepEqual([get(plat).supplier, get(plat).nationalId, get(plat).missing], ['مؤجر تجريبي', '1000000001', []]);
  await post(plat, { sheet: 'cash_aid' }); assert.equal(get(plat).sheet, 'cash_aid');
  const man = { year: y, sheet: 'rent', supplier: 'مؤجر آخر', date: `${y}-09-02`, gross: '50' };
  await req('POST', '/admin/local-content/add', man); assert.equal(localContent(YEAR).bySheet.rent.length, 0);
  await req('POST', '/admin/local-content/add', { ...man, nationalId: '1000000002' }); assert.equal(localContent(YEAR).bySheet.rent.length, 1);
});

test('الأصول: عمود "أصل" في التقرير المالي يُخرج المصروف من المحتوى المحلي ويُدخله جرد الأصول السنوي', async () => {
  const sub = db.prepare("SELECT id FROM submissions WHERE expense_reason = 'شراء قرطاسية'").get().id;
  const entry = db.prepare('SELECT id FROM expense_entries WHERE invoice_submission_id = ?').get(sub).id;
  await req('GET', `/admin/report?year=${YEAR}`);
  let r = await req('POST', `/admin/report/expense/${entry}/update`, { field: 'is_asset', value: '1' });
  assert.equal(r.status, 200, r.text);
  assert.equal(db.prepare('SELECT is_asset FROM expense_entries WHERE id = ?').get(entry).is_asset, 1);
  assert.ok(!localContent(YEAR).lines.some((l) => l.key === `expense:${entry}`));
  r = await req('GET', `/admin/report?year=${YEAR}`);
  assert.match(r.text, new RegExp(`data-cell="is_asset" checked`));
  r = await req('GET', `/admin/assets?year=${YEAR}`);
  assert.match(r.text, /جرد الأصول — \d{4}/);
  assert.match(r.text, /id="a\d+" class="row-warn"/);
  r = await req('POST', `/admin/assets/${entry}/count`, { year: String(YEAR), status: 'موجود', location: 'مستودع المقر', qty: '2', notes: '' });
  assert.equal(r.status, 302);
  assert.deepEqual({ ...db.prepare('SELECT status, location, qty FROM asset_counts WHERE entry_id = ? AND year = ?').get(entry, YEAR) }, { status: 'موجود', location: 'مستودع المقر', qty: 2 });
  r = await req('GET', `/admin/assets/excel?year=${YEAR}`);
  const ws = XLSX.read(r.buf, { type: 'buffer' }).Sheets[`جرد الأصول ${YEAR}`];
  assert.equal(ws.G5.v, 'موجود');
  // إلغاء التعيين يرجعه للمحتوى المحلي
  await req('GET', `/admin/report?year=${YEAR}`);
  await req('POST', `/admin/report/expense/${entry}/update`, { field: 'is_asset', value: '0' });
  assert.ok(localContent(YEAR).lines.some((l) => l.key === `expense:${entry}`));
});
