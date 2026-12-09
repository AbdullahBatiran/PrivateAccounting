process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// بيان حراسات وعاملات الصقور: التجميع بالفئة ثم المدينة، توزيع فروق الضريبة، ترتيب المدن الثابت، بنية ملف Excel، والحفظ في مجلد الرواتب
// بيانات مخترعة بالكامل
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-guards-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const calc = await import('../src/statements/guards/calc.js');
const { buildGuardsWorkbook, fileName } = await import('../src/statements/guards/xlsx.js');
const { parseBulk, normDate } = await import('../src/statements/guards/routes.js');
const { parseInvoiceText } = await import('../src/statements/guards/pdf.js');
const XLSX = (await import('xlsx')).default;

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
  for (const f of files) fd.append(f.field, new Blob([f.data]), f.name);
  return fd;
}

// فاتورتان مخترعتان، 3 مدن، بند جزئي بكسور، وفرق تقريب ضريبة 0.01 في فاتورة الحراسات
const INV_A = {
  id: 1, no: '5001', date: '2026-03-28', type: 'حراسات أمنية', terms: 'آجل', subtotal: 15346.66, vat: 2302.01, total: 17648.67,
  lines: [
    { id: 11, cat: 'حراسة', city: 'جدة', qty: 2, amount: 7600, note: 'حارستان' },
    { id: 12, cat: 'حراسة', city: 'أبها', qty: 1, amount: 3800, note: '' },
    { id: 13, cat: 'حراسة', city: 'أبها', qty: 1, amount: 1900, note: 'حارسة من 01/03 حتى 15/03 (15 يومًا)' },
    { id: 14, cat: 'حراسة', city: 'المدينة المنورة', qty: 1, amount: 1646.66, note: 'حارسة 13 يومًا' },
    { id: 15, cat: 'حراسة', city: 'جدة', qty: 0, amount: 400, note: 'تغطيات يوم الجمعة (4 أيام × 100)' },
  ],
};
const INV_B = {
  id: 2, no: '5002', date: '2026-03-29', type: 'عاملات نظافة', terms: 'نقدًا', subtotal: 15000, vat: 2250, total: 17250,
  lines: [
    { id: 21, cat: 'نظافة', city: 'المدينة المنورة', qty: 3, amount: 9000, note: '' },
    { id: 22, cat: 'نظافة', city: 'جدة', qty: 1, amount: 3000, note: '' },
    { id: 23, cat: 'نظافة', city: 'أبها', qty: 1, amount: 3000, note: '' },
  ],
};

test('التجميع: الفئة بترتيب ثابت ثم المدينة بترتيب الظهور، ودمج نفس المدينة والفئة', () => {
  const d = calc.buildStatement([INV_A, INV_B]);
  assert.deepEqual(d.rows.map((r) => `${r.catLabel}|${r.city}|${r.qty}|${r.amount}`), [
    'حراسة أمنية|جدة|2|8000', 'حراسة أمنية|أبها|2|5700', 'حراسة أمنية|المدينة المنورة|1|1646.66',
    'عاملة نظافة|المدينة المنورة|3|9000', 'عاملة نظافة|جدة|1|3000', 'عاملة نظافة|أبها|1|3000',
  ]);
  assert.equal(d.rows[0].note, 'حارستان ؛ تغطيات يوم الجمعة (4 أيام × 100)');
  assert.equal(d.rows[0].invoiceNo, '5001');
  // فرق تقريب الضريبة 0.01 يُحمَّل على البند ذي الكسور (المدينة المنورة)
  assert.equal(d.rows[2].vat, 247.01);
  assert.equal(d.rows[0].vat, 1200);
  assert.deepEqual(d.adjustments, [{ invoice: '5001', lineId: 14, city: 'المدينة المنورة', cat: 'حراسة', diff: 0.01 }]);
  // كل فاتورة تطابق ضريبتها تماماً
  for (const inv of [INV_A, INV_B]) {
    const vat = d.rows.filter((r) => r.invoiceNo === inv.no).reduce((s, r) => s + r.vH, 0);
    assert.equal(vat, Math.round(inv.vat * 100));
  }
  assert.equal(d.match, true);
  assert.equal(d.totals.table.total, 34898.67);
  assert.deepEqual(d.warnings, []);
  // جدول المدن: أسماء موحدة وترتيب ثابت (جدة، المدينة، عسير)
  assert.deepEqual(d.cityTotals.map((c) => `${c.city}|${c.cats}|${c.qty}|${c.amount}|${c.vat}`), [
    'جدة|حراسة أمنية + عاملة نظافة|3|11000|1650', 'المدينة|حراسة أمنية + عاملة نظافة|4|10646.66|1597.01', 'عسير|حراسة أمنية + عاملة نظافة|3|8700|1305',
  ]);
  assert.deepEqual(d.cityTotals[2].raws, ['أبها']);
});

test('الفرق بدون كسور يُحمَّل على أكبر بند، والتنبيهات عند عدم المطابقة', () => {
  const inv = { id: 9, no: '7', date: '2026-01-30', subtotal: 6800, vat: 1020.02, total: 7820.02, lines: [
    { id: 1, cat: 'حراسة', city: 'تبوك', qty: 1, amount: 3800 }, { id: 2, cat: 'نظافة', city: 'تبوك', qty: 1, amount: 3000 }] };
  const d = calc.buildStatement([inv]);
  assert.equal(d.rows[0].vat, 570.02);
  assert.equal(d.match, true);
  const bad = calc.buildStatement([{ ...inv, subtotal: 6900, total: 7920.02 }]);
  assert.equal(bad.match, false);
  assert.equal(bad.rows[0].vat, 570); // البنود ناقصة: لا يُوزَّع فرق الضريبة
  assert.ok(bad.warnings.some((w) => /مجموع البنود/.test(w)));
  assert.ok(bad.warnings.some((w) => /لا يطابق إجمالي الفواتير/.test(w)));
});

test('تنبيه السعر، اللصق، التاريخ، وقراءة نص PDF', () => {
  assert.equal(calc.rateHint({ cat: 'حراسة', qty: 2, amount: 7600 }), null);
  assert.equal(calc.rateHint({ cat: 'حراسة', qty: 1, amount: 1646.66, note: '(13 يومًا)' }), null);
  assert.equal(calc.rateHint({ cat: 'حراسة', qty: 0, amount: 400, note: 'تغطيات يوم الجمعة (4 أيام × 100)' }), null);
  assert.equal(calc.rateHint({ cat: 'مراقبة', qty: 1, amount: 6500 }), null);
  assert.match(calc.rateHint({ cat: 'نظافة', qty: 2, amount: 5000 }), /2 × 3,000/);
  const b = parseBulk('جدة | 2 | 7,600\nنظافة\tأبها\t1\t3000\tملاحظة\n\nتبوك | x | 1', 'حراسة');
  assert.deepEqual(b.lines.map((l) => `${l.cat}|${l.city}|${l.qty}|${l.amount}|${l.note}`), ['حراسة|جدة|2|7600|', 'نظافة|أبها|1|3000|ملاحظة']);
  assert.equal(b.errors.length, 1);
  assert.equal(normDate('29/10/2026'), '2026-10-29');
  assert.equal(normDate('٢٠٢٦-١٠-٢٩'), '2026-10-29');
  const p = parseInvoiceText(['رقم الفاتورة: 5001', 'تاريخ الفاتورة 2026-03-28', 'الإجمالي قبل الضريبة 15,346.66', 'ضريبة القيمة المضافة 15% 2,302.01', 'الإجمالي شامل الضريبة 17,648.67', 'حراسات أمنية', 'آجل']);
  assert.deepEqual(p, { inv_no: '5001', inv_date: '2026-03-28', subtotal: 15346.66, vat: 2302.01, total: 17648.67, inv_type: 'حراسات أمنية', terms: 'آجل' });
});

test('ملف Excel: العناوين والمعادلات والدمج والفلتر وترتيب المدن', () => {
  const { name, buf, layout } = buildGuardsWorkbook({ period: '2026-04', label: 'الدفعة الأولى', invoices: [INV_A, INV_B] });
  assert.equal(name, 'بيان حراسات وعاملات الصقور لشهر إبريل 2026 (الدفعة الأولى).xlsx');
  assert.equal(fileName('2026-04', ''), 'بيان حراسات وعاملات الصقور لشهر إبريل 2026.xlsx');
  const wb = XLSX.read(buf, { type: 'buffer', cellFormula: true, cellStyles: true });
  assert.deepEqual(wb.SheetNames, ['البيان']);
  const s = wb.Sheets['البيان'];
  assert.equal(s.B2.v, 'بيان برواتب الحراسات الأمنية وعاملات النظافة لـ جمعية حماية الأسرة الخيرية عن شهر إبريل 2026 م (الدفعة الأولى)');
  assert.equal(s.B3.v, 'المورد: مؤسسة الصقور الكاسرة للحراسات الأمنية — فاتورة رقم 5001 بتاريخ 2026-03-28 ، فاتورة رقم 5002 بتاريخ 2026-03-29');
  assert.deepEqual(['B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'].map((c) => s[`${c}6`].v),
    ['م', 'المدينة', 'الفئة', 'عدد الموظفات', 'المبلغ قبل الضريبة', 'ضريبة القيمة المضافة 15%', 'الإجمالي شامل الضريبة', 'رقم الفاتورة', 'ملاحظات']);
  // البيانات: الضريبة قيمة، والإجمالي معادلة، ورقم الفاتورة نص
  assert.equal(s.C7.v, 'جدة'); assert.equal(s.D7.v, 'حراسة أمنية'); assert.equal(s.F7.v, 8000); assert.equal(s.G7.v, 1200); assert.equal(s.G7.f, undefined);
  assert.equal(s.H7.f, 'F7+G7'); assert.equal(s.I7.t, 's'); assert.equal(s.I7.v, '5001');
  assert.equal(s.G9.v, 247.01); assert.equal(s.C9.v, 'المدينة المنورة');
  assert.equal(s.D10.v, 'عاملة نظافة');
  assert.equal(layout.last, 12);
  assert.deepEqual(s['!autofilter'], { ref: 'B6:J12' });
  // صف الإجمالي بعد صف فاصل
  assert.equal(s.B14.v, 'الإجمالي (يتغير حسب الفلتر)');
  assert.equal(s.H14.f, 'SUBTOTAL(109,H7:H12)');
  assert.match(s.I14.f, /^IF\(SUBTOTAL\(103,C7:C12\)=ROWS\(C7:C12\),"جميع المدن","مدن مختارة: "/);
  // ملخص الفواتير والمطابقة
  assert.equal(s.B16.v, 'ملخص فواتير شهر إبريل 2026 م (الدفعة الأولى) (كما وردت في الفواتير)');
  assert.equal(s.D17.v, 'تاريخ الفاتورة');
  assert.equal(s.C18.v, '5001'); assert.equal(s.D18.v, '2026-03-28'); assert.equal(s.H18.v, 17648.67); assert.equal(s.I19.v, 'نقدًا'); assert.equal(s.J19.v, 'عاملات نظافة');
  assert.equal(s.B20.v, 'إجمالي الفواتير المدفوعة عن الشهر'); assert.equal(s.H20.f, 'SUM(H18:H19)'); assert.equal(s.I20.v, 'ريال سعودي');
  assert.equal(s.B21.v, 'المطابقة: مجموع جدول المدن أعلاه (بدون فلتر)'); assert.equal(s.H21.f, 'SUM(H7:H12)');
  assert.match(s.I21.f, /^IF\(ROUND\(H21-H20,2\)=0,"مطابق لإجمالي الفواتير"/);
  assert.equal(s.I21.v, 'مطابق لإجمالي الفواتير');
  // جدول المدن بترتيب ثابت وأسماء موحدة
  assert.match(s.B23.v, /^إجمالي المدفوع لكل مدينة عن شهر إبريل 2026 م/);
  assert.deepEqual([s.C25.v, s.C26.v, s.C27.v], ['جدة', 'المدينة', 'عسير']);
  assert.equal(s.D25.v, 'حراسة أمنية + عاملة نظافة');
  assert.equal(s.F25.f, 'SUMIF($C$7:$C$12,C25,$F$7:$F$12)');
  assert.equal(s.F26.f, 'SUMIF($C$7:$C$12,"المدينة المنورة",$F$7:$F$12)');
  assert.equal(s.F27.f, 'SUMIF($C$7:$C$12,"أبها",$F$7:$F$12)');
  assert.equal(s.I25.f, 'IF($F$20=0,0,F25/$F$20)');
  assert.equal(s.B28.v, 'إجمالي جميع المدن'); assert.equal(s.H28.f, 'SUM(H25:H27)');
  assert.equal(s.C30.v, 'إعداد: المحاسب'); assert.equal(s.F30.v, 'مراجعة: المدير المالي'); assert.equal(s.H30.v, 'اعتماد: المدير التنفيذي');
  assert.equal(s.C31.v, 'التوقيع: ...................');
  const merges = s['!merges'].map((m) => XLSX.utils.encode_range(m));
  for (const m of ['B2:J2', 'B3:J3', 'B4:J4', 'B14:D14', 'I14:J14', 'B16:J16', 'D17:E17', 'D18:E18', 'B20:E20', 'I20:J20', 'B21:E21', 'I21:J21', 'B23:J23', 'B28:D28']) assert.ok(merges.includes(m), m);
  // إعداد الورقة: يمين لليسار، بدون خطوط الشبكة، تجميد تحت الصف 6، أفقي، التذييل، منطقة الطباعة
  const zip = XLSX.CFB.read(buf, { type: 'buffer' });
  const sheetXml = XLSX.CFB.find(zip, '/xl/worksheets/sheet1.xml').content.toString();
  assert.match(sheetXml, /rightToLeft="1"/); assert.match(sheetXml, /showGridLines="0"/); assert.match(sheetXml, /ySplit="6"/);
  assert.match(sheetXml, /orientation="landscape"/); assert.match(sheetXml, /fitToWidth="1"/); assert.match(sheetXml, /horizontalCentered="1"/);
  assert.match(sheetXml, /صفحة &amp;P من &amp;N/);
  assert.match(sheetXml, /<row r="13" ht="5"/);
  assert.match(sheetXml, /<col min="10" max="10" width="46"/);
  const wbXml = XLSX.CFB.find(zip, '/xl/workbook.xml').content.toString();
  assert.match(wbXml, /_xlnm.Print_Area[^>]*>'البيان'!\$B\$2:\$J\$31</);
  const styles = XLSX.CFB.find(zip, '/xl/styles.xml').content.toString();
  for (const c of ['FFDDEBF7', 'FFBDD7EE', 'FF9BC2E6', 'FFF2F2F2', 'FF1F3864']) assert.match(styles, new RegExp(c));
  assert.match(styles, /style="thick"/); assert.match(styles, /#,##0.00|numFmtId="4"/); assert.match(styles, /0\.0%/);
});

test('الصفحة: دفعة وفواتير وبنود، تنزيل Excel، والحفظ في مجلد رواتب الشهر', async () => {
  await req('GET', '/setup');
  let r = await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);
  const P = `${YEAR}-04`;
  r = await req('GET', `/admin/statements/guards?period=${P}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /لا توجد دفعة لهذا الشهر بعد/);
  r = await req('POST', '/admin/statements/guards/payment', { period: P, label: 'الدفعة الأولى' });
  assert.equal(r.status, 302);
  const pay = db.prepare('SELECT * FROM guard_payments WHERE period = ?').get(P);
  assert.equal(pay.label, 'الدفعة الأولى');

  // فاتورة بملف PDF ممسوح (بدون نص): تُحفظ ويُطلب الإدخال اليدوي
  await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  r = await req('POST', '/admin/statements/guards/invoice', form({ payment_id: pay.id, inv_no: '5001', inv_date: '28/03/2026', inv_type: 'حراسات أمنية', terms: 'آجل', subtotal: '15,346.66', vat: '2302.01', total: '' },
    [{ field: 'file', name: 'فاتورة 5001.pdf', data: Buffer.from('%PDF-1.4\n%%EOF\n') }]));
  assert.equal(r.status, 302);
  const invA = db.prepare('SELECT * FROM guard_invoices WHERE inv_no = ?').get('5001');
  assert.equal(invA.inv_date, '2026-03-28'); assert.equal(invA.total, 17648.67); assert.equal(invA.file_name, 'فاتورة 5001.pdf');
  await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  r = await req('POST', '/admin/statements/guards/invoice', form({ payment_id: pay.id, inv_no: '5002', inv_date: '2026-03-29', inv_type: 'عاملات نظافة', terms: 'نقدًا', subtotal: '15000', vat: '2250', total: '17250' }));
  assert.equal(r.status, 302);
  const invB = db.prepare('SELECT * FROM guard_invoices WHERE inv_no = ?').get('5002');

  // بنود: واحد بالنموذج، والباقي لصقاً
  r = await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  r = await req('POST', `/admin/statements/guards/invoice/${invA.id}/lines`, { cat: 'حراسة', city: 'جدة', qty: '2', amount: '7600', note: 'حارستان' });
  assert.equal(r.status, 302);
  await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  r = await req('POST', `/admin/statements/guards/invoice/${invA.id}/lines`, { cat: 'حراسة', bulk: 'أبها | 1 | 3800\nأبها | 1 | 1900 | حارسة من 01/03 حتى 15/03 (15 يومًا)\nالمدينة المنورة | 1 | 1646.66 | حارسة 13 يومًا\nجدة | 0 | 400 | تغطيات يوم الجمعة (4 أيام × 100)\nتبوك | 1 | 999' });
  assert.equal(r.status, 302);
  await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  r = await req('POST', `/admin/statements/guards/invoice/${invB.id}/lines`, { cat: 'نظافة', bulk: 'المدينة المنورة\t3\t9000\nجدة\t1\t3000\nأبها\t1\t3000' });
  // البند الخاطئ ثم تصحيحه وحذفه
  const tabuk = db.prepare("SELECT * FROM guard_lines WHERE city = 'تبوك'").get();
  assert.equal(tabuk.amount, 999);
  r = await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  assert.match(r.text, /لا يطابق 1 × 3,800/);
  assert.match(r.text, /غير مطابق/);
  r = await req('POST', `/admin/statements/guards/line/${tabuk.id}`, { cat: 'حراسة', city: 'تبوك', qty: '1', amount: '3800', note: '' });
  assert.equal(db.prepare('SELECT amount FROM guard_lines WHERE id = ?').get(tabuk.id).amount, 3800);
  await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  r = await req('POST', `/admin/statements/guards/line/${tabuk.id}/delete`, {});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM guard_lines').get().n, 8);

  r = await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  assert.match(r.text, /مطابق لإجمالي الفواتير/);
  assert.match(r.text, /34,898.67/);
  assert.match(r.text, /بيان حراسات وعاملات الصقور لشهر إبريل \d{4} \(الدفعة الأولى\)\.xlsx/);
  r = await req('GET', `/admin/statements/guards/invoice/${invA.id}/file`);
  assert.equal(r.status, 200);

  r = await req('GET', `/admin/statements/guards/payment/${pay.id}/xlsx`);
  assert.equal(r.status, 200);
  const s = XLSX.read(r.buf, { type: 'buffer', cellFormula: true }).Sheets['البيان'];
  assert.equal(s.C9.v, 'المدينة المنورة'); assert.equal(s.G9.v, 247.01); assert.equal(s.I21.v, 'مطابق لإجمالي الفواتير');

  // الحفظ في سطح المكتب (المؤقت): <السنة>/<رقم الشهر><الشهر>/رواتب <الشهر>
  await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  r = await req('POST', `/admin/statements/guards/payment/${pay.id}/save`, {});
  assert.equal(r.status, 302);
  const saved = path.join(process.env.MONTHLY_DIR, String(YEAR), '4إبريل', 'رواتب إبريل', `بيان حراسات وعاملات الصقور لشهر إبريل ${YEAR} (الدفعة الأولى).xlsx`);
  assert.ok(fs.existsSync(saved), saved);
  r = await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  assert.match(r.text, /حُفظ الملف في سطح المكتب/);
  assert.match(r.text, /يوجد في المجلد الآن/);

  // حذف فاتورة ثم الدفعة
  r = await req('POST', `/admin/statements/guards/invoice/${invB.id}/delete`, {});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM guard_lines').get().n, 5);
  await req('GET', `/admin/statements/guards?period=${P}&pay=${pay.id}`);
  r = await req('POST', `/admin/statements/guards/payment/${pay.id}/delete`, {});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM guard_invoices').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM guard_lines').get().n, 0);
});
