process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار تقارير الحالات: قراءة بيان الدور، حساب الأيام، والملفات الناتجة. التشغيل: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-cases-test-'));
process.env.DATA_DIR = dataDir;
const desk = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-cases-desk-'));
process.env.MONTHLY_DIR = desk;
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const { parseCasesWorkbook, monthReport, parseAge } = await import('../src/cases.js');
const { darReportXlsx, fillExtract, readExtractTemplate } = await import('../src/casesOut.js');
const XLSX = (await import('xlsx')).default;

const serial = (y, m, d) => Date.UTC(y, m - 1, d) / 86400000 + 25569;
const P = '2026-10';

/** ملف بيان دور تجريبي: ورقتان بأعمدة مختلفة الترتيب، كما في قوقل شيت */
function casesBook() {
  const wb = XLSX.utils.book_new();
  const mecca = [
    ['م', 'المنطقة الغربية', 'المحافظة', 'السنة', 'تاريخ الدخول', 'تاريخ الخروج', 'سبب الخروج', 'تاريخ الدخول العودة', 'تاريخ الخروج بعد العودة', 'سبب العودة', 'اسم الحالة', 'رقم الهوية / الإقامة', 'رقم البلاغ', 'سبب الدخول', 'مرتكب العنف', 'العمر', 'الجنسية', 'الحالة الاجتماعية'],
    [1, 'منطقة مكة المكرمة', 'جده', 2026, serial(2026, 9, 20), null, '', null, null, '', 'حالة أ', '', 'R-1', '', '', 10, '', 'طفلة'], // من 1 أكتوبر إلى آخره = 31
    [2, 'منطقة مكة المكرمة', 'جدة', 2026, serial(2026, 10, 5), serial(2026, 10, 5), '', null, null, '', 'حالة ب', '', 'R-2', '', '', 30, '', 'متزوجة'], // يوم واحد
    [3, 'منطقة مكة المكرمة', 'الطائف', 2026, serial(2026, 10, 10), serial(2026, 10, 12), '', serial(2026, 10, 20), null, '', 'حالة ج', '', 'R-3', '', '', '', '', 'طفل'], // عمر فارغ: 3 + 12 أيام
    [4, 'منطقة مكة المكرمة', 'جدة', 2026, 'دخوله السابق 8/1/2024', null, '', null, null, '', 'حالة د', '', 'R-4', '', '', 20, '', 'عزباء'], // تاريخ نصي
    [5, 'منطقة مكة المكرمة', 'رابغ', 2026, serial(2026, 10, 30), null, '', null, null, '', 'حالة هـ', '', 'R-5', '', '', 25, '', 'عزباء'], // مدينة غير معروفة
    [6, 'منطقة مكة المكرمة', 'جدة', 2026, serial(2026, 8, 1), serial(2026, 9, 30), '', null, null, '', 'حالة و', '', 'R-6', '', '', 9, '', 'طفل'], // خرجت قبل الشهر
  ];
  const asir = [
    ['م', 'المحافظة', 'المدينة/ المحافظة', 'السنة', 'تاريخ الدخول', 'تاريخ الخروج', 'سبب الخروج', 'تاريخ العودة', 'تاريخ الخروج بعد العودة', 'سبب العودة', 'اسم الحالة', 'رقم الهوية / الإقامة', 'رقم البلاغ', 'سبب الدخول', 'مرتكب العنف', 'العمر', 'الجنسية', 'الحالة الاجتماعية'],
    [1, 'ابها', 'بيشة', 2026, serial(2026, 10, 1), serial(2026, 11, 3), '', null, null, '', 'حالة ز', '', 'R-7', '', '', 15, '', 'عزباء'], // عمر 15 = طفل، 31 يوم
    [2, 'ابها', 'ابها', 2026, '2026-10-28', null, '', null, null, '', 'حالة ح', '', 'R-8', '', '', 40, '', 'ارملة'], // تاريخ نصي مقروء: 4 أيام
    [3, 'ابها', 'تبوك', 2026, serial(2026, 10, 1), serial(2026, 10, 3), '', serial(2026, 10, 20), serial(2026, 10, 25), '', 'حالة ط', '', 'R-9', '', '', '3 شهور', '', ''], // عودة: 3 + 6 أيام، والعمر نص
    [4, 'ابها', 'تبوك', 2026, serial(2026, 10, 28), null, '', serial(2026, 10, 28), serial(2026, 10, 31), '', 'حالة ي', '', 'R-10', '', '', 'سنة ونص', '', ''], // الأولى بلا خروج ومتداخلة: 4 أيام لا 8
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(mecca), 'منطقة مكة المكرمة');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(asir), 'منطقة عسير');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/** نموذج مستخلص Word مبسّط بنفس جداول المستخلص الأصلي */
function extractTemplate(region = 'عسير (أبها، بيشة)') {
  const tc = (t) => `<w:tc><w:tcPr><w:tcW w:w="500" w:type="pct"/></w:tcPr><w:p><w:pPr><w:bidi/><w:rPr><w:sz w:val="24"/></w:rPr></w:pPr>${t === '' ? '' : `<w:r><w:rPr><w:sz w:val="24"/></w:rPr><w:t>${t}</w:t></w:r>`}</w:p></w:tc>`;
  const tr = (...cells) => `<w:tr>${cells.map(tc).join('')}</w:tr>`;
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl>${[
    tr('المشغل', 'جمعية حماية الأسرة الأهلية', 'المنطقة', region),
    tr('رقم التقرير', '13', 'تاريخ التقرير', '1/11/2026'),
    tr('الفترة', 'من', '1/10/2026', 'الى', '31/10/2026'),
    tr('1', 'خدمة سكن دار الإيواء للبالغين', 'يوم', '66'),
    tr('2', 'خدمة سكن دار الإيواء للأطفال', 'يوم', '146'),
    tr('مدير المشروع بالجهة المشغلة', 'إيمان', 'التاريخ', '1/11/2026', 'التوقيع', ''),
  ].join('')}</w:tbl></w:body></w:document>`;
  const CFB = XLSX.CFB;
  const c = CFB.utils.cfb_new();
  CFB.utils.cfb_add(c, '[Content_Types].xml', Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'));
  CFB.utils.cfb_add(c, 'word/document.xml', Buffer.from(doc));
  return Buffer.from(CFB.write(c, { type: 'buffer', fileType: 'zip' }));
}
const docText = (buf) => {
  const c = XLSX.CFB.read(buf, { type: 'buffer' });
  const xml = Buffer.from(XLSX.CFB.find(c, '/word/document.xml').content).toString();
  return (xml.match(/<w:tr>[\s\S]*?<\/w:tr>/g) || []).map((tr) => (tr.match(/<w:tc>[\s\S]*?<\/w:tc>/g) || []).map((x) => [...x.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((m) => m[1]).join('')).join('|'));
};

test('حساب أيام الشهر: يوم الدخول والخروج يُحسبان، أقل من 18 طفل، العمر الفارغ أصفر، والعودة إقامة ثانية', () => {
  const parsed = parseCasesWorkbook(casesBook());
  const rep = monthReport(parsed, P);
  const dar = (n) => rep.dars.find((d) => d.dar === n);
  assert.deepEqual([dar('جدة').adult, dar('جدة').child], [1, 31]);
  // الطائف: عمر فارغ وحالته "طفل": 10-12 (3 أيام) + عودة 20-31 (12 يوم)
  assert.deepEqual([dar('الطائف').adult, dar('الطائف').child, dar('الطائف').yellow], [0, 15, 2]);
  // بيشة من عمود "المدينة/ المحافظة" رغم أن "المحافظة" أبها، وعمر 15 طفل، وخروج بعد الشهر يظهر "-"
  assert.deepEqual([dar('بيشة').adult, dar('بيشة').child], [0, 31]);
  assert.equal(dar('بيشة').lines[0].out, null);
  assert.deepEqual([dar('أبها').adult, dar('أبها').child], [4, 0]);
  assert.deepEqual([dar('تبوك').adult, dar('تبوك').child, dar('تبوك').yellow], [0, 3 + 6 + 4, 0]);
  assert.equal(dar('تبوك').lines.filter((l) => l.ret).length, 2);
  assert.deepEqual(rep.regions.find((r) => r.key === 'asir'), { ...rep.regions.find((r) => r.key === 'asir'), adult: 4, child: 31 });
  assert.equal(rep.regions.find((r) => r.key === 'west').child, 46);
  assert.equal(rep.unknown.length, 1);
  assert.equal(rep.unknown[0].cityRaw, 'رابغ');
  assert.equal(rep.problems.length, 1);
  assert.match(rep.problems[0].msg, /مكتوب نصاً/);
});

test('العمر يُقرأ رقماً أو نصاً', () => {
  assert.equal(parseAge(15), 15);
  assert.equal(parseAge('١٥'), 15);
  assert.equal(parseAge('15 سنة'), 15);
  assert.equal(parseAge('سنة ونص'), 1.5);
  assert.equal(parseAge('سنةو9شهور'), 1.75);
  assert.equal(parseAge('سنة واربعة اشهر'), 1.33);
  assert.equal(parseAge('خمس اشهر'), 0.42);
  assert.equal(parseAge('سنتين ونصف'), 2.5);
  assert.equal(parseAge('خمسة عشر'), 15);
  assert.equal(parseAge('رضيعة'), 0);
  assert.equal(parseAge(''), null);
  assert.equal(parseAge('غير معروف'), null);
});

test('تقرير الدار بصيغة Excel: نفس الأعمدة والمعادلات والقيم', () => {
  const rep = monthReport(parseCasesWorkbook(casesBook()), P);
  const wb = XLSX.read(darReportXlsx(rep.dars.find((d) => d.dar === 'الطائف'), P), { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  assert.match(ws.B2.v, /أكتوبر \(دار الطائف\) عام 2026/);
  assert.equal(ws.C5.v, 'الاسم');
  assert.equal(ws.C6.v, 'حالة ج');
  assert.equal(ws.G6.f, 'IF(E6="-",EOMONTH(D6,0)-D6+1,E6-D6+1)');
  assert.equal(ws.G6.v, 3);
  assert.equal(ws.E7.v, '-');
  assert.equal(ws.G7.v, 12);
  assert.equal(ws.H6.v, 'طفل');
});

test('المستخلص: يتغير الرقم والتاريخ والفترة والأيام فقط', () => {
  const tpl = extractTemplate();
  assert.deepEqual(readExtractTemplate(tpl), { reportNo: 13, period: '2026-10', region: 'عسير (أبها، بيشة)' });
  const out = docText(fillExtract(tpl, { period: '2026-11', reportNo: 14, adult: 7, child: 9 }));
  assert.equal(out[1], 'رقم التقرير|14|تاريخ التقرير|1/12/2026');
  assert.equal(out[2], 'الفترة|من|1/11/2026|الى|30/11/2026');
  assert.equal(out[3], '1|خدمة سكن دار الإيواء للبالغين|يوم|7');
  assert.equal(out[4], '2|خدمة سكن دار الإيواء للأطفال|يوم|9');
  assert.equal(out[5], 'مدير المشروع بالجهة المشغلة|إيمان|التاريخ|1/12/2026|التوقيع|');
  assert.equal(out[0], 'المشغل|جمعية حماية الأسرة الأهلية|المنطقة|عسير (أبها، بيشة)');
});

// ---------- الصفحة ----------
let server; let base; let cookie = ''; let csrf = '';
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
async function req(method, url, body, isForm = true) {
  const h = cookie ? { cookie } : {};
  let payload = body;
  if (body && isForm && !(body instanceof FormData)) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams({ _csrf: csrf, ...body }).toString();
  }
  const res = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
  for (const s of res.headers.getSetCookie?.() || []) { const [kv] = s.split(';'); if (kv.startsWith('sid=')) cookie = kv; }
  const buf = Buffer.from(await res.arrayBuffer());
  const type = res.headers.get('content-type') || '';
  const text = type.includes('text') ? buf.toString('utf8') : '';
  const m = text.match(/name="_csrf" value="([^"]+)"/);
  if (m) csrf = m[1];
  return { status: res.status, location: res.headers.get('location'), text, buf, type };
}
function form(fields, files) {
  const fd = new FormData();
  fd.append('_csrf', csrf);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files) fd.append(f.field, new Blob([f.data]), f.name);
  return fd;
}

test('صفحة تقارير الحالات: رفع، ربط مدينة، نماذج، وتنزيل الملف المضغوط', async () => {
  await req('GET', '/setup');
  let r = await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /ملف بيان الدور لشهر أكتوبر 2026/);

  r = await req('POST', '/admin/cases/upload', form({ period: P }, [{ field: 'file', data: casesBook(), name: 'بيان الدور .xlsx' }]));
  assert.equal(r.status, 302);
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /بيان الدور \.xlsx/);
  assert.match(r.text, /مدن غير مربوطة بدار/);
  assert.match(r.text, /رابغ/);

  r = await req('POST', '/admin/cases/alias', { period: P, raw: 'رابغ', dar: 'جدة' });
  assert.equal(r.status, 302);
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.doesNotMatch(r.text, /مدن غير مربوطة بدار/);

  r = await req('POST', '/admin/cases/templates', form({ period: P }, [{ field: 'files', data: extractTemplate(), name: 'مستخلص شهر أكتوبر منطقة عسير.docx' }]));
  assert.equal(r.status, 302);
  assert.equal(db.prepare('SELECT report_no, period FROM case_templates WHERE region_key = ?').get('asir').report_no, 13);

  // الرد على التنبيهات وتصحيحها
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /سطور ما انحسبت/);
  assert.match(r.text, /حالات بدون عمر/);
  const keyOf = (name) => r.text.match(new RegExp(`name="key" value="([^"]+)"><input type="hidden" name="name" value="${name}"`))[1].replace(/&#34;|&quot;/g, '"');
  r = await req('POST', '/admin/cases/fix', { period: P, key: keyOf('حالة د'), name: 'حالة د', sheet: 'منطقة مكة المكرمة', what: 'stay', stay: '1', in: '2026/10/25', out: '', note: 'صُحح من ملف الحالة' });
  assert.equal(r.status, 302);
  r = await req('GET', `/admin/cases?period=${P}`);
  r = await req('POST', '/admin/cases/fix', { period: P, key: keyOf('حالة ج'), name: 'حالة ج', sheet: 'منطقة مكة المكرمة', what: 'category', category: 'adult', note: '' });
  assert.equal(r.status, 302);
  {
    const rep = monthReport(parseCasesWorkbook(casesBook()), P);
    const dar = (n) => rep.dars.find((d) => d.dar === n);
    assert.equal(rep.problems.length, 0);
    assert.deepEqual([dar('جدة').adult, dar('جدة').child], [1 + 7 + 2, 31]); // حالة د: 25-31 أكتوبر بالغ، و"رابغ" صارت جدة: 30-31
    assert.deepEqual([dar('الطائف').adult, dar('الطائف').child, dar('الطائف').yellow], [15, 0, 0]);
  }
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /التصحيحات والردود المحفوظة \(2\)/);
  assert.match(r.text, /صُحح من ملف الحالة/);
  assert.doesNotMatch(r.text, /سطور ما انحسبت/);
  r = await req('POST', '/admin/cases/fix/clear', { period: P, key: keyOf('حالة ج'), name: 'حالة ج' });
  assert.equal(monthReport(parseCasesWorkbook(casesBook()), P).dars.find((d) => d.dar === 'الطائف').yellow, 2);

  // تعديل مستخلص عسير وملاحظاته لشهر أكتوبر
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /المستخلصات — التعديلات والملاحظات/);
  r = await req('POST', '/admin/cases/extract', { period: P, region: 'asir', adult: '٥', child: '', report_no: '', report_date: '2026/11/03', ind1: '2', ind2: '', note: 'تم استبعاد حالة مكررة\nمرفق تقرير الدار', internal_note: 'راجعته هنادي' });
  assert.equal(r.status, 302);
  r = await req('GET', `/admin/cases/extract?period=${P}&region=asir`);
  {
    const rows = docText(r.buf);
    assert.equal(rows[1], 'رقم التقرير|13|تاريخ التقرير|3/11/2026');
    assert.equal(rows[3], '1|خدمة سكن دار الإيواء للبالغين|يوم|5');
    assert.equal(rows[4].split('|').at(-1), '31'); // الأطفال: المحسوب
    const c = XLSX.CFB.read(r.buf, { type: 'buffer' });
    const xml = Buffer.from(XLSX.CFB.find(c, '/word/document.xml').content).toString();
    assert.match(xml, /ملاحظات:[\s\S]*تم استبعاد حالة مكررة[\s\S]*مرفق تقرير الدار/);
    assert.doesNotMatch(xml, /راجعته هنادي/);
  }
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /معدّل/);
  r = await req('POST', '/admin/cases/extract', { period: P, region: 'asir', clear: '1' });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM case_extracts').get().n, 0);

  // نوفمبر: رقم التقرير 14 تلقائياً
  await req('GET', '/admin/cases?period=2026-11');
  await req('POST', '/admin/cases/upload', form({ period: '2026-11' }, [{ field: 'file', data: casesBook(), name: 'بيان نوفمبر.xlsx' }]));
  r = await req('GET', '/admin/cases?period=2026-11');
  assert.match(r.text, /name="no" value="14"/);
  // تغيير رقم مستخلص نوفمبر إلى 20 لكل المناطق: ديسمبر يصير 21
  r = await req('POST', '/admin/cases/report-no', { period: '2026-11', no: '20' });
  assert.equal(r.status, 302);
  assert.deepEqual({ ...db.prepare("SELECT report_no, period FROM case_templates WHERE region_key = 'asir'").get() }, { report_no: 20, period: '2026-11' });
  r = await req('GET', '/admin/cases?period=2026-12');
  assert.match(r.text, /<td>20 \(نوفمبر 2026\)<\/td>\s*<td>21<\/td>/);
  r = await req('GET', `/admin/cases?period=${P}`);

  r = await req('GET', `/admin/cases/download?period=${P}`);
  assert.equal(r.status, 200);
  assert.match(r.type, /zip/);
  const names = [];
  for (let i = r.buf.indexOf('PK\x03\x04'); i >= 0; i = r.buf.indexOf('PK\x03\x04', i + 4)) {
    const len = r.buf.readUInt16LE(i + 26);
    names.push(r.buf.toString('utf8', i + 30, i + 30 + len));
  }
  assert.ok(names.includes('فاتورة شهر أكتوبر- جميع المدن.xlsx'), names.join(','));
  assert.ok(names.includes('تقارير بيان الحالات/تقرير بيان حالات أكتوبر (جدة).xlsx'));
  assert.ok(names.includes('المستخلصات/مستخلص شهر أكتوبر منطقة عسير.docx'));
  assert.ok(names.includes('ملاحظات.txt')); // باقي المناطق بدون نموذج
  assert.ok(!names.some((n) => n.includes('(حائل)'))); // دار بدون حالات: في الفاتورة فقط
  // منطقة بدون حالات: لا مستخلص حتى مع وجود نموذج لها
  await req('POST', '/admin/cases/templates', form({ period: P }, [{ field: 'files', data: extractTemplate(), name: 'مستخلص شهر أكتوبر منطقة حائل.docx' }]));
  r = await req('GET', `/admin/cases/download?period=${P}`);
  assert.ok(!r.buf.includes(Buffer.from('مستخلص شهر أكتوبر منطقة حائل')));
  assert.ok(r.buf.includes(Buffer.from('مستخلص شهر أكتوبر منطقة عسير')));
  r = await req('GET', `/admin/cases/extract?period=${P}&region=hail`);
  assert.equal(r.status, 302);
  assert.match((await req('GET', `/admin/cases?period=${P}`)).text, /منطقة حائل<\/b> <span class="muted small">— لا توجد حالات هذا الشهر/);

  // رئيس الفريق المشرف يبدأ من شهر لاحق: الشهر الحالي يبقى كما في النموذج
  const supRow = (b) => docText(b).find((t) => t.startsWith('مدير المشروع')) || '';
  r = await req('POST', '/admin/cases/supervisor', { period: P, region: 'asir', supervisor: 'عبدالله الصيادي', from: '2026-11' });
  assert.equal(r.status, 302);
  assert.deepEqual({ ...db.prepare("SELECT supervisor, supervisor_from FROM case_templates WHERE region_key = 'asir'").get() }, { supervisor: 'عبدالله الصيادي', supervisor_from: '2026-11' });
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /<option value="2026-11" selected>من نوفمبر 2026<\/option>/);
  assert.ok(supRow((await req('GET', `/admin/cases/extract?period=${P}&region=asir`)).buf).startsWith('مدير المشروع'));
  await req('POST', '/admin/cases/supervisor', { period: P, region: 'asir', supervisor: '', from: '' });

  // حفظ في سطح المكتب: يستخدم مجلد الشهر الموجود (10أكتوبر) وينشئ "فواتير أكتوبر" وتوضع الملفات فيه مباشرة
  fs.mkdirSync(path.join(desk, '2026', '10أكتوبر', 'رواتب أكتوبر'), { recursive: true });
  const target = path.join(desk, '2026', '10أكتوبر', 'فواتير أكتوبر');
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /حفظ في سطح المكتب \(فواتير أكتوبر\)/);
  r = await req('POST', '/admin/cases/save-desktop', { period: P });
  assert.equal(r.status, 302);
  const saved = fs.readdirSync(target);
  for (const n of ['فاتورة شهر أكتوبر- جميع المدن.xlsx', 'تقرير بيان حالات أكتوبر (جدة).xlsx', 'مستخلص شهر أكتوبر منطقة عسير.docx']) assert.ok(saved.includes(n), saved.join(','));
  // ملف المشرفة بنفس الاسم: يُستبدل وتُحفظ نسخته داخل النظام، وملفاتها الأخرى لا تُمس
  fs.writeFileSync(path.join(target, 'فاتورة شهر أكتوبر- جميع المدن.xlsx'), 'قديم');
  fs.writeFileSync(path.join(target, 'مستخلص شهر أكتوبر منطقة عسير.pdf'), 'pdf');
  await req('POST', '/admin/cases/save-desktop', { period: P });
  assert.notEqual(fs.readFileSync(path.join(target, 'فاتورة شهر أكتوبر- جميع المدن.xlsx'), 'utf8'), 'قديم');
  assert.equal(fs.readFileSync(path.join(target, 'مستخلص شهر أكتوبر منطقة عسير.pdf'), 'utf8'), 'pdf');
  // ملف حفظه النظام سابقاً ولم يعد مطلوباً يُزال (ونسخته في النظام)، والمعدَّل بعد الحفظ يُترك
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const stale = path.join(target, 'مستخلص شهر أكتوبر منطقة القصيم.docx');
  const edited = path.join(target, 'مستخلص شهر أكتوبر منطقة عرعر.docx');
  fs.writeFileSync(stale, 'قديم من النظام'); fs.writeFileSync(edited, 'عدّلته المشرفة');
  db.prepare('INSERT INTO desktop_files (path, sha256, period) VALUES (?,?,?), (?,?,?)').run(stale, sha('قديم من النظام'), P, edited, sha('نسخة النظام'), P);
  await req('POST', '/admin/cases/save-desktop', { period: P });
  assert.ok(!fs.existsSync(stale));
  assert.equal(fs.readFileSync(edited, 'utf8'), 'عدّلته المشرفة');
  assert.ok(db.prepare('SELECT 1 FROM desktop_files WHERE path = ?').get(path.join(target, 'فاتورة شهر أكتوبر- جميع المدن.xlsx')));
  const kept = path.join(dataDir, 'backups', 'desktop-replaced');
  assert.equal(fs.readFileSync(path.join(kept, fs.readdirSync(kept)[0], 'فاتورة شهر أكتوبر- جميع المدن.xlsx'), 'utf8'), 'قديم');
  // ملف مفتوح في Excel (مقفول): رسالة واضحة باسم الملف بدل "خطأ في الخادم"، ولا يُحفظ أي ملف
  if (process.platform === 'win32') {
    const invoice = path.join(target, 'فاتورة شهر أكتوبر- جميع المدن.xlsx');
    const before = fs.readFileSync(path.join(target, 'تقرير بيان حالات أكتوبر (جدة).xlsx'));
    fs.writeFileSync(path.join(target, 'تقرير بيان حالات أكتوبر (جدة).xlsx'), 'نسخة قديمة');
    const { spawn } = await import('node:child_process');
    const holder = spawn('powershell', ['-NoProfile', '-Command', '$f=[IO.File]::Open($env:LOCK_FILE,"Open","ReadWrite","None"); Start-Sleep 20; $f.Close()'], { env: { ...process.env, LOCK_FILE: invoice }, stdio: 'ignore' });
    const isBusy = () => { try { fs.closeSync(fs.openSync(invoice, 'r+')); return false; } catch { return true; } };
    for (let i = 0; i < 100 && !isBusy(); i++) await new Promise((res) => setTimeout(res, 100));
    try {
      assert.ok(isBusy(), 'الملف لم يُقفل');
      r = await req('POST', '/admin/cases/save-desktop', { period: P });
      assert.equal(r.status, 302);
      r = await req('GET', `/admin/cases?period=${P}`);
      assert.match(r.text, /هذا الملف مفتوح في Excel على الجهاز: «فاتورة شهر أكتوبر- جميع المدن\.xlsx»/);
      assert.match(r.text, /لم يُحفظ أي ملف/);
      assert.equal(fs.readFileSync(path.join(target, 'تقرير بيان حالات أكتوبر (جدة).xlsx'), 'utf8'), 'نسخة قديمة'); // لم يُكتب شيء
    } finally {
      holder.kill();
      for (let i = 0; i < 50 && isBusy(); i++) await new Promise((res) => setTimeout(res, 100));
    }
    await req('POST', '/admin/cases/save-desktop', { period: P });
    assert.deepEqual(fs.readFileSync(path.join(target, 'تقرير بيان حالات أكتوبر (جدة).xlsx')), before);
  }

  // الإيرادات: رأس الصفحة، ورفع مستخلص عسير الموقّع (Word) يعتمد أيامه
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /إجمالي إيرادات الشهر \(متوقع\)/);
  assert.match(r.text, /260,869\.57/);
  const { fillExtract: fx } = await import('../src/casesOut.js');
  const signedDoc = fx(extractTemplate(), { period: P, reportNo: 13, adult: 70, child: 146 });
  r = await req('POST', '/admin/cases/signed', form({ period: P }, [{ field: 'files', data: signedDoc, name: 'مستخلص أكتوبر منطقة عسير موقع.docx' }]));
  assert.equal(r.status, 302);
  const sg = db.prepare("SELECT * FROM case_signed WHERE region_key = 'asir' AND period = ? AND deleted_at IS NULL").get(P);
  assert.ok(sg);
  assert.equal(db.prepare("SELECT adult FROM case_extracts WHERE region_key = 'asir' AND period = ?").get(P).adult, 70);
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /<span class="tag tag-green">موقّع<\/span>/);
  r = await req('POST', '/admin/cases/signed', form({ period: P }, [{ field: 'files', data: Buffer.from('not a pdf'), name: 'x.pdf' }]));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM case_signed WHERE deleted_at IS NULL").get().n, 1);
  await req('GET', `/admin/cases?period=${P}`);
  r = await req('POST', '/admin/cases/rates', { period: P, adult: '300', child: '440', deduct: '100', fixedGross: '345000', vatPct: '15' });
  assert.match((await req('GET', `/admin/cases?period=${P}`)).text, /300,000\.00/);

  const audits = db.prepare("SELECT action FROM audit_log WHERE action LIKE 'cases_%'").all().map((a) => a.action);
  assert.deepEqual([...new Set(audits)].sort(), ['cases_alias', 'cases_download', 'cases_extract', 'cases_fix', 'cases_template', 'cases_upload']);
});

test('اختيار الشهر والسنة من قائمتين منفصلتين', async () => {
  let r = await req('GET', '/admin/cases?month=09&year=2026');
  assert.match(r.text, /تقارير الحالات — سبتمبر 2026/);
  assert.match(r.text, /<select name="month"[\s\S]*<option value="09" selected>سبتمبر<\/option>/);
  assert.match(r.text, /<select name="year"[\s\S]*<option value="2026" selected>2026<\/option>/);
  r = await req('GET', '/admin/cases?period=2026-10');
  assert.match(r.text, /تقارير الحالات — أكتوبر 2026/);
});

test('المستخلص: يُزال التوقيع المنقول من النموذج، والمؤشرات فارغة إلا بقيمة، واسم رئيس الفريق من النظام', async () => {
  const { fillExtract, templateSupervisor } = await import('../src/casesOut.js');
  const sig = '<w:r><w:drawing><wp:inline><a:graphic/></wp:inline></w:drawing></w:r>';
  const tc = (t, extra = '') => `<w:tc><w:p>${t === '' ? '' : `<w:r><w:t>${t}</w:t></w:r>`}${extra}</w:p></w:tc>`;
  const tr = (...cells) => `<w:tr>${cells.map((c) => (Array.isArray(c) ? tc(...c) : tc(c))).join('')}</w:tr>`;
  const doc = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="w"><w:body><w:tbl>${[
    tr('رقم التقرير', '13', 'تاريخ التقرير', '1/11/2026'),
    tr('الفترة', 'من', '1/10/2026', 'الى', '31/10/2026'),
    tr('1', 'للبالغين', 'يوم', '5'), tr('2', 'للأطفال', 'يوم', '6'),
    tr('1', 'بقاء الحالات بالدور', 'يوم', '0'), tr('2', 'تأخر المتعاقد', 'يوم', '0'),
    tr('مدير المشروع بالجهة المشغلة', 'إيمان', 'التاريخ', '1/11/2026', 'التوقيع', ['', sig]),
    tr('رئيس الفريق المشرف بالمنطقة', 'يحيى ع', 'التاريخ', '1/11/2026', 'التوقيع', ''),
  ].join('')}</w:tbl></w:body></w:document>`;
  const CFB = XLSX.CFB; const c = CFB.utils.cfb_new();
  CFB.utils.cfb_add(c, 'word/document.xml', Buffer.from(doc));
  const tpl = Buffer.from(CFB.write(c, { type: 'buffer', fileType: 'zip' }));
  assert.equal(templateSupervisor(tpl), 'يحيى ع');
  const xmlOf = (b) => Buffer.from(CFB.find(CFB.read(b, { type: 'buffer' }), '/word/document.xml').content).toString();
  let out = xmlOf(fillExtract(tpl, { period: '2026-11', reportNo: 14, adult: 7, child: 8, supervisor: 'يحيى عسيري' }));
  assert.ok(!out.includes('<w:drawing>'));
  assert.ok(out.includes('يحيى عسيري') && !out.includes('>يحيى ع<'));
  let rows = docText(fillExtract(tpl, { period: '2026-11', reportNo: 14, adult: 7, child: 8 }));
  assert.equal(rows.find((r) => r.includes('بقاء الحالات')), '1|بقاء الحالات بالدور|يوم|');
  assert.equal(rows.find((r) => r.includes('تأخر المتعاقد')), '2|تأخر المتعاقد|يوم|');
  assert.ok(rows.some((r) => r.startsWith('رئيس الفريق المشرف بالمنطقة|يحيى ع|'))); // بدون اسم في النظام: كما في النموذج
  rows = docText(fillExtract(tpl, { period: '2026-11', reportNo: 14, adult: 7, child: 8, ind1: 3 }));
  assert.equal(rows.find((r) => r.includes('بقاء الحالات')), '1|بقاء الحالات بالدور|يوم|3');
});

test('إيرادات الحالات: أيام × السعر − خصم المؤشرات، والإيراد الثابت بدون الضريبة', async () => {
  const { monthRevenue } = await import('../src/caseRevenue.js');
  const report = {
    regions: [{ key: 'east', title: 'الشرقية', dars: ['الدمام', 'الأحساء'], adult: 10, child: 5 }, { key: 'qassim', title: 'القصيم', dars: ['القصيم'], adult: 0, child: 0, empty: true }],
    dars: [
      { dar: 'الدمام', adult: 10, child: 0, lines: [{ key: 'a' }, { key: 'b' }] },
      { dar: 'الأحساء', adult: 0, child: 5, lines: [{ key: 'c' }] },
      { dar: 'القصيم', adult: 0, child: 0, lines: [] },
    ],
  };
  const edits = new Map([['east', { adult: 12, child: null, ind1: '2', ind2: '1' }]]);
  const rev = monthRevenue(report, edits, new Map([['east', { id: 1 }]]), { adult: 300, child: 440, deduct: 100, fixedGross: 300000, vatPct: 15 });
  assert.equal(rev.regions.length, 1); // منطقة بلا حالات: لا إيراد
  const e = rev.regions[0];
  assert.deepEqual([e.adult, e.child, e.gross, e.deductDays, e.deduct, e.net], [12, 5, 12 * 300 + 5 * 440, 3, 300, 12 * 300 + 5 * 440 - 300]);
  assert.deepEqual(e.dars.map((d) => [d.dar, d.amount]), [['الدمام', 3000], ['الأحساء', 2200]]);
  assert.equal(rev.totals.fixedNet, 260869.57);
  assert.equal(rev.totals.fixedVat, 39130.43);
  assert.equal(rev.totals.total, Math.round((5500 + 260869.57) * 100) / 100);
  assert.deepEqual([rev.totals.cases, rev.totals.signedCount, rev.totals.regionCount], [3, 1, 1]);
});

test('المستخلص الموقّع (Word): تُقرأ أيامه ومؤشراته وتُعتمد في الإيراد', async () => {
  const { readExtractValues } = await import('../src/casesOut.js');
  const tc = (t) => `<w:tc><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:tc>`;
  const tr = (...c) => `<w:tr>${c.map(tc).join('')}</w:tr>`;
  const doc = `<?xml version="1.0"?><w:document xmlns:w="w"><w:body><w:tbl>${[
    tr('1', 'للبالغين', 'يوم', '371'), tr('2', 'للأطفال', 'يوم', '٦١٧'), tr('1', 'بقاء الحالات بالدور', 'يوم', '2'), tr('2', 'تأخر المتعاقد', 'يوم', ''),
  ].join('')}</w:tbl></w:body></w:document>`;
  const c = XLSX.CFB.utils.cfb_new(); XLSX.CFB.utils.cfb_add(c, 'word/document.xml', Buffer.from(doc));
  assert.deepEqual(readExtractValues(Buffer.from(XLSX.CFB.write(c, { type: 'buffer', fileType: 'zip' }))), { adult: 371, child: 617, ind1: 2, ind2: null });
});

test('صفحة الرفع: قسم "الأنشطة" تحت المقر الرئيسي يجمع العقود والمشتريات العامة، والعهد مباشرة تحت المقر', async () => {
  await req('GET', '/admin/settings');
  await req('POST', '/admin/cities', { name: 'المقر الرئيسي' });
  const cityId = db.prepare("SELECT id FROM cities WHERE name = 'المقر الرئيسي'").get().id;
  await req('GET', '/admin/settings');
  await req('POST', '/admin/branches', { city_id: String(cityId), name: 'العهد' });
  await req('GET', '/admin/settings');
  await req('POST', '/admin/branches', { city_id: String(cityId), name: 'العقود', section: 'الأنشطة' });
  const id = (n) => db.prepare('SELECT id FROM branches WHERE city_id = ? AND name = ?').get(cityId, n).id;
  await req('GET', '/admin/settings');
  await req('POST', '/admin/branches', { city_id: String(cityId), name: 'المشتريات العامة' });
  await req('GET', '/admin/settings');
  await req('POST', `/admin/branches/${id('المشتريات العامة')}`, { city_id: String(cityId), name: 'المشتريات العامة', section: 'الأنشطة', is_active: '1' });
  assert.equal(db.prepare('SELECT section FROM branches WHERE id = ?').get(id('المشتريات العامة')).section, 'الأنشطة');
  const html = (await req('GET', '/upload')).text;
  const group = (label) => { const a = html.indexOf(`<optgroup label="${label}">`); return a < 0 ? '' : html.slice(a, html.indexOf('</optgroup>', a)); };
  assert.match(group('المقر الرئيسي'), /العهد/);
  assert.doesNotMatch(group('المقر الرئيسي'), /العقود|المشتريات العامة/);
  assert.match(group('المقر الرئيسي ← الأنشطة'), /الأنشطة ← العقود[\s\S]*الأنشطة ← المشتريات العامة/);
  assert.ok(html.indexOf('label="المقر الرئيسي"') < html.indexOf('label="المقر الرئيسي ← الأنشطة"'));
});

test('تعديل أي حالة من جدول الدار: بالغة ابتداءً من تاريخ تُقسم أيامها، وتعديل تاريخ الإقامة', async () => {
  // يعتمد على تسجيل الدخول ورفع الملف في الاختبار السابق
  let r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /data-toggle-next/);
  assert.match(r.text, /name="what" value="case"/);
  const keyOf = (name) => r.text.match(new RegExp(`name="key" value="([^"]+)"><input type="hidden" name="name" value="${name}"`))[1].replace(/&#34;|&quot;/g, '"');
  const zKey = keyOf('حالة ز');
  const lines = () => monthReport(parseCasesWorkbook(casesBook()), P).dars.flatMap((d) => d.lines).filter((l) => l.name === 'حالة ز');
  const base = { period: P, key: zKey, name: 'حالة ز', sheet: 'منطقة عسير', report_no: 'R-7', what: 'case', anchor: 'dar-بيشة', stay: '1', orig_in: '2026-10-01', orig_out: '2026-11-03', in: '2026/10/01', out: '2026/11/03', note: '' };
  assert.deepEqual(lines().map((l) => [l.days, l.child]), [[31, true]]);
  // بلغت 18 يوم 21 أكتوبر: 20 يوم طفلة و11 يوم بالغة، والسطران متتاليان
  r = await req('POST', '/admin/cases/fix', { ...base, category: 'split', adult_from: '2026/10/21', note: 'ملاحظة دار تبوك' });
  assert.equal(r.status, 302);
  assert.match(decodeURIComponent(r.location), /#dar-/);
  assert.deepEqual(lines().map((l) => [l.days, l.child, l.splitPart]), [[20, true, 1], [11, false, 2]]);
  const fix = db.prepare('SELECT * FROM case_fixes WHERE case_key = ?').get(zKey);
  assert.equal(fix.adult_from, '2026-10-21');
  assert.equal(fix.s1_in, null); // التواريخ لم تتغير فلا تُحفظ
  r = await req('GET', `/admin/cases?period=${P}`);
  assert.match(r.text, /بالغة من/);
  assert.match(r.text, /بالغة ابتداءً من 2026-10-21/);
  // تاريخ بلوغ قبل الإقامة: كلها بالغة؛ بعد الشهر: كلها طفلة
  await req('POST', '/admin/cases/fix', { ...base, category: 'split', adult_from: '2026/09/01' });
  assert.deepEqual(lines().map((l) => [l.days, l.child]), [[31, false]]);
  await req('POST', '/admin/cases/fix', { ...base, category: 'split', adult_from: '2026/12/01' });
  assert.deepEqual(lines().map((l) => [l.days, l.child]), [[31, true]]);
  // تاريخ بلوغ غير صحيح
  r = await req('POST', '/admin/cases/fix', { ...base, category: 'split', adult_from: '' });
  assert.equal(r.status, 302);
  assert.equal(db.prepare('SELECT adult_from FROM case_fixes WHERE case_key = ?').get(zKey).adult_from, '2026-12-01');
  // بالغ طوال الإقامة + تصحيح تاريخ الدخول
  await req('POST', '/admin/cases/fix', { ...base, category: 'adult', in: '2026/10/11' });
  assert.deepEqual(lines().map((l) => [l.days, l.child]), [[21, false]]);
  // رجوع لما في الشيت: الفئة من العمر (15 = طفل)
  await req('POST', '/admin/cases/fix', { ...base, category: 'sheet', orig_in: '2026-10-11', in: '2026/10/11' });
  assert.deepEqual(lines().map((l) => [l.days, l.child]), [[21, true]]);
  await req('POST', '/admin/cases/fix/clear', { period: P, key: zKey, name: 'حالة ز' });
  assert.deepEqual(lines().map((l) => [l.days, l.child]), [[31, true]]);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'cases_fix' AND summary LIKE '%بالغة ابتداءً من 2026-10-21%'").get());
});

test('صفحة الخطأ تذكر المشكلة بالضبط: ملف غير موجود على القرص', async () => {
  // يعتمد على تسجيل الدخول في الاختبار الأول
  const uid = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  const id = Number(db.prepare("INSERT INTO case_uploads (period, original_name, stored_name, size, sha256, uploaded_by, deleted_at) VALUES ('2026-01', 'قديم.xlsx', 'missing-file.xlsx', 1, 'x', ?, NULL)").run(uid).lastInsertRowid);
  try {
    const r = await req('GET', `/admin/cases/source/${id}`);
    assert.equal(r.status, 409);
    assert.match(r.text, /ملف أو مجلد غير موجود/);
    assert.match(r.text, /لم يُعثر على «missing-file\.xlsx»/);
    assert.match(r.text, /صفحة «تقارير الحالات» — فتح الصفحة/);
    assert.match(r.text, /رمز الخطأ/);
    assert.match(r.text, /التفاصيل التقنية/); // المشرفة ترى التفاصيل
    assert.doesNotMatch(r.text, /حدث خطأ غير متوقع/);
  } finally {
    db.prepare('DELETE FROM case_uploads WHERE id = ?').run(id);
  }
});
