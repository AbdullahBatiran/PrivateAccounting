process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار التسويات البنكية: قراءة كشف بنك البلاد (عناصر نص PDF) وكشف قيود، تصنيف الإيرادات، مطابقة المصروفات، الاختلافات، النسخ، وملف Excel
// كل البيانات هنا مخترعة للاختبار.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-bank-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const XLSX = (await import('xlsx')).default;
const { parseAlbiladItems, fixItemText, counterparty } = await import('../src/statements/bank/bankPdf.js');
const { parseQoyodStatement, diffVersions, qNum, shortDesc, beneficiary } = await import('../src/statements/bank/qoyod.js');
const { reconcile, compareRuns, classifyCredit, tokens } = await import('../src/statements/bank/reconcile.js');
const { bankRecXlsx, fileNameFor } = await import('../src/statements/bank/excel.js');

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
function form(fields, files) {
  const fd = new FormData();
  fd.append('_csrf', csrf);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files) fd.append(f.field, new Blob([f.data]), f.name);
  return fd;
}

const P = `${YEAR}-03`;
const d = (day) => `${String(day).padStart(2, '0')}/03/${YEAR}`;
const iso = (day) => `${YEAR}-03-${String(day).padStart(2, '0')}`;
const money = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// نص عربي بأشكال العرض (كما يخرج من ملفات البنك) بالترتيب المنطقي، ونفسه معكوساً (ترتيب مرئي)
const PRES_IN = 'ﺣﻮﺍﻟﻪ ﻭﺍﺭﺩﻩ - ﺑﻨﻮﻙ ﻣﺤﻠﻴﻪ';
const PRES_OUT_VISUAL = [...'ﺣﻮﺍﻟﺔ ﻓﻮﺭﻳﺔ ﺻﺎﺩﺭﺓ'].reverse().join('');

/** عمليات الكشف التجريبي بالترتيب الزمني: [يوم، دائن، مدين، سطور التفاصيل، الوصف، المرجع] */
const BANK_TX = [
  [1, 20000, 0, ['/SA0000000000000000000099#Moya', 'sar Financial', 'Company#SA#Riyadh'], PRES_IN, 'FT001'],
  [2, 0, 5000, ['SARA ALI#سارة علي الحربي'], 'تحويل من حساب لحساب', 'FT002'],
  [3, 0, 2500, ['IPS OUTGOING REMMITANCES', 'PAYAABLE'], PRES_OUT_VISUAL, 'FT003'],
  [4, 7500, 0, ['#خالد سعيد العمري'], 'تحويل لجمعية خيرية', 'FT004'],
  [5, 300, 0, ['#منى فهد'], 'تحويل لجمعية خيرية', 'FT005'],
  [5, 1000, 0, ['#زكاة مال فاعل خير'], 'تحويل لجمعية خيرية', 'FT006'],
  [6, 0, 1200, ['#ريم ناصر القحطاني'], 'تحويل من حساب لحساب', 'FT007'],
  [7, 0, 800, ['#هدى محمد الزهراني'], 'تحويل من حساب لحساب', 'FT008'],
  [8, 0, 200, ['NCHG Monthly Fees 111', 'POS.FEE.COLL.DBT'], '', 'BPP1'],
  [8, 0, 30, ['NCHG Monthly VAT Fees 111', 'ضريبة القيمة المضافة VAT'], 'ضريبة القيمة المضافة', 'BPP1'],
  [9, 400, 0, ['#سارة علي الحربي'], 'تحويل لجمعية خيرية', 'FT011'],
  [10, 0, 3000, ['#فاطمة سالم'], 'تحويل من حساب لحساب', 'FT012'],
];
const OPENING = 100000; const CLOSING = 116470;

/** عناصر نص صفحات الكشف بمواضعها (مثل pdfjs): الأحدث أولاً، صفحتان */
function bankPages() {
  const it = (str, x, y, w) => ({ str, x, y, w });
  const p1 = [
    it('ﻛﺸﻒ ﻋﻤﻠﻴﺎﺕ ﺍﻟﺒﻼﺩ ﻧﺖ ﻟﻸﻋﻤﺎﻝ', 67, 790, 183),
    it('ﺟﻤﻌﻴﺔ ﺗﺠﺮﻳﺒﻴﺔ : ﺍﺳﻢ ﺻﺎﺣﺐ ﺍﻟﺤﺴﺎﺏ', 51, 726, 167), it('ﻧﻮﻉ ﺍﻟﺤﺴﺎﺏCA', 533, 726, 51), it('ﺍﻟﻌﻤﻠﺔ :SAR', 334, 726, 41),
    it('ﺭﻗﻢ ﺍﻟﺤﺴﺎﺏ :123456789012345', 461, 706, 124), it(`${YEAR}/03/31`, 245, 706, 46), it('-', 297, 706, 3), it(`ﺍﻟﻔﺘﺮﺓ :${YEAR}/03/01`, 305, 706, 71),
    it('SA0000000000000000000001: ﺭﻗﻢ ﺍﻻﻳﺒﺎﻥ', 422, 686, 163),
    it(`ﺍﻟﺮﺻﻴﺪ ﺍﻻﻓﺘﺘﺎﺣﻲ : ${money(OPENING)}`, 469, 666, 115), it(`ﺭﺻﻴﺪ ﺍﻹﻏﻼﻕ : ${money(CLOSING)}`, 194, 666, 103),
    it('ﺍﻟﻮﺻﻒ', 460, 636, 24), it('ﺍﻟﺘﻔﺎﺻﻴﻞ', 351, 636, 29), it('ﻣﺪﻳﻦ', 202, 636, 17), it('ﺩﺍﺋﻦ', 134, 636, 14), it('ﺍﻟﺮﺻﻴﺪ', 266, 636, 22),
    it('ﺭﻗﻢ ﺍﻟﻤﺮﺟﻊ', 533, 636, 38), it('ﺍﻟﺘﺎﺭﻳﺦ', 48, 642, 21), it('ﻫﺠﺮﻱ', 25, 629, 20), it('ﻣﻴﻼﺩﻱ', 74, 629, 21),
  ];
  const p2 = [it('ﻛﺸﻒ ﻋﻤﻠﻴﺎﺕ ﺍﻟﺒﻼﺩ ﻧﺖ ﻟﻸﻋﻤﺎﻝ', 67, 790, 183)];
  let bal = OPENING;
  const rows = BANK_TX.map((t) => { bal = Math.round((bal + t[1] - t[2]) * 100) / 100; return { t, bal }; }).reverse();
  rows.forEach(({ t, bal: b }, k) => {
    const page = k < 7 ? p1 : p2;
    const y = k < 7 ? 610 - k * 25 : 740 - (k - 7) * 25;
    const [day, cr, dr, det, desc, ref] = t;
    page.push(it(d(day), 18, y, 35), it(`${String(day).padStart(2, '0')}/09/1447`, 67, y, 35));
    if (cr) page.push(it(money(cr), 130, y, 22));
    if (dr) page.push(it(`-${money(dr)}`, 196, y, 29));
    page.push(it(money(b), 257, y, 40));
    det.forEach((line, j) => page.push(it(line, 310, y + (det.length - 1) * 3.5 - j * 7, 110)));
    if (desc) page.push(it(desc, 445, y, 55));
    page.push(it(ref, 522, y, 60));
  });
  p2.push(it('ﻳﺴﺘﺨﺮﺝ ﻫﺬﺍ ﺍﻟﻜﺸﻒ ﻟﻐﺮﺽ ﻋﺮﺽ ﺗﻔﺎﺻﻴﻞ ﺍﻟﻌﻤﻠﻴﺎﺕ', 25, 560, 559), it('ﺻﻔﺤﺔ :', 552, 29, 31));
  return [{ items: p1 }, { items: p2 }];
}

/** كشف حساب البنك من قيود (Excel) */
function qoyodBook(lines, { opening = OPENING } = {}) {
  const fmt = (n) => (n ? `${money(n)} ` : 0);
  const aoa = [
    ['11101005 - حسابات جارية - بنك البلاد'], ['جمعية تجريبية'], [], [`من ${YEAR}-03-01 إلى ${YEAR}-03-31`],
    ['التاريخ', 'الحساب', 'النوع', 'وصف العملية', 'المرجع', 'مدين بالعملة المحلية', 'دائن بالعملة المحلية', 'الرصيد بالعملة المحلية', 'مشروع'],
    [`${YEAR}-02-28`, '', '', 'الرصيد الافتتاحي', '', '', '', `${money(opening)} `, ''],
  ];
  let bal = opening; let dr = 0; let cr = 0;
  for (const [day, type, desc, ref, debit, credit] of lines) {
    bal = Math.round((bal + debit - credit) * 100) / 100; dr += debit; cr += credit;
    aoa.push([iso(day), 'حسابات جارية - بنك البلاد', type, `${desc}-${desc}`, ref, fmt(debit), fmt(credit), `${money(bal)} `, '']);
  }
  aoa.push(['المجموع', '', '', '', '', `${money(dr)} `, `${money(cr)} `, '']);
  aoa.push([`${YEAR}-03-31`, '', '', 'صافي الحركة', '', dr - cr >= 0 ? `${money(dr - cr)} ` : `(${money(cr - dr)}) `, 0, '']);
  aoa.push([`${YEAR}-03-31`, '', '', 'الرصيد الختامي', '', '', '', `${money(bal)} `, '']);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Account Statement');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
const M = 'قيد يدوي';
const V1 = [
  [1, M, 'ميسر (تبرعات)', 108, 20000, 0],
  [2, M, 'عهدة دار جدة (سارة علي الحربي)', 101, 0, 5000],
  [2, M, 'عهدة دار جدة (سارة علي الحربي)', 106, 0, 5000], // مكرر
  [4, M, 'صيانة (مؤسسة النور)', 102, 0, 2500], // حوالة بدون اسم في البنك، وتاريخ مختلف
  [5, M, 'زكاة (فاعل خير)', 111, 1000, 0],
  [6, M, 'عهدة (ريم القحطاني)', 103, 0, 1500], // البنك 1,200
  [10, M, 'إيجار (مكتب الأمل)', 105, 0, 3000], // المستفيد في البنك مختلف
  [15, 'سند صرف', 'مكتبة الأمل للقرطاسية - شراء قرطاسية', 'PYT1', 0, 450], // غير موجود في البنك
  [31, M, 'تبرعات عامة لصالح الجمعية', 110, 8200, 0], // مجمعة
];
const V2 = [
  ...V1.filter((l) => l[3] !== 106 && l[3] !== 103),
  [6, M, 'عهدة (ريم القحطاني)', 103, 0, 1200],
  [8, M, 'رسوم بنكية (بنك البلاد)', 112, 0, 230],
  [7, M, 'تحويل (هدى محمد الزهراني)', 113, 0, 800],
];

test('قراءة كشف بنك البلاد: الرأس، الصفوف عبر الصفحات، إصلاح العربي، والأرصدة', () => {
  // العنصر الذي يغلب عليه العربي تأتي أجزاؤه معكوسة؛ والعربي المرئي المعكوس يُصلح
  assert.equal(fixItemText('ALRAJHI#سارة علي الحربي'), 'سارة علي الحربي#ALRAJHI');
  assert.equal(fixItemText('SA0000000000000000000001#سارة'), 'SA0000000000000000000001#سارة');
  assert.equal(fixItemText(PRES_OUT_VISUAL), 'حوالة فورية صادرة');
  assert.equal(fixItemText(PRES_IN), 'حواله وارده - بنوك محليه');
  assert.equal(counterparty('SA2800000000000000000000#سارة علي#ALRAJHI BANKING CORPORATION#IPS Incoming'), 'سارة علي');
  assert.equal(counterparty('IPS OUTGOING REMMITANCES PAYAABLE'), '');

  const b = parseAlbiladItems(bankPages());
  assert.equal(b.isAlbilad, true);
  assert.deepEqual(
    { from: b.meta.from, to: b.meta.to, opening: b.meta.opening, closing: b.meta.closing, account: b.meta.account, iban: b.meta.iban, currency: b.meta.currency, owner: b.meta.owner },
    { from: `${YEAR}-03-01`, to: `${YEAR}-03-31`, opening: OPENING, closing: CLOSING, account: '123456789012345', iban: 'SA0000000000000000000001', currency: 'SAR', owner: 'جمعية تجريبية' },
  );
  assert.equal(b.rows.length, 12);
  assert.equal(b.rows[0].date, iso(1)); // بالترتيب الزمني
  assert.equal(b.rows[0].details, '/SA0000000000000000000099#Moyasar Financial Company#SA#Riyadh');
  assert.equal(b.rows[0].desc, 'حواله وارده - بنوك محليه');
  assert.equal(b.rows[2].desc, 'حوالة فورية صادرة');
  assert.equal(b.rows[2].details, 'IPS OUTGOING REMMITANCES PAYAABLE');
  assert.equal(b.rows[1].amount, -5000);
  assert.equal(b.rows[1].name, 'سارة علي الحربي');
  assert.equal(b.rows[11].ref, 'FT012');
  assert.equal(b.checks.balanceMismatches, 0);
  assert.equal(b.checks.sumOk, true);
  assert.equal(b.checks.credits, 29200);
  assert.equal(b.checks.debits, 12730);
  assert.deepEqual(b.checks.duplicateRefs, []); // BPP1 مشترك بين الرسوم وضريبتها ومبالغهما مختلفة
  assert.deepEqual(b.warnings, []);
  // رصيد خاطئ يظهر
  const bad = bankPages(); bad[0].items.find((x) => x.str === money(CLOSING)).str = '1.00';
  assert.equal(parseAlbiladItems(bad).checks.balanceMismatches > 0, true);
});

test('قراءة كشف قيود: العناوين بالنص، المبالغ النصية والسالبة، المستفيد، الفجوات والتكرار', () => {
  assert.equal(qNum('1,234.50 '), 1234.5);
  assert.equal(qNum('(1,219,466.48) '), -1219466.48);
  assert.equal(shortDesc('إعاشة دار (س ع)-إعاشة دار (س ع)'), 'إعاشة دار (س ع)');
  assert.equal(beneficiary('استشارات (شركة أ) (مكتب ب)-استشارات (شركة أ) (مكتب ب)'), 'مكتب ب');
  assert.equal(beneficiary('شركة أنظمة - سداد شراء', 'سند صرف'), 'شركة أنظمة');
  const s = parseQoyodStatement(qoyodBook(V1));
  assert.equal(s.accountCode, '11101005');
  assert.equal(s.from, `${YEAR}-03-01`);
  assert.equal(s.opening, OPENING);
  assert.equal(s.lines.length, 9);
  assert.equal(s.closing, OPENING + 29200 - 17450);
  assert.equal(s.checks.balanceMismatches, 0);
  assert.equal(s.checks.closingOk, true);
  assert.equal(s.checks.totalsDiff, false);
  assert.deepEqual(s.checks.gaps, [104, 107, 109]);
  assert.equal(s.checks.duplicates.length, 1);
  assert.equal(s.lines[1].beneficiary, 'سارة علي الحربي');
  assert.deepEqual(s.warnings, []);
});

test('التصنيف والمطابقة والاختلافات والنسخ وملف Excel', () => {
  assert.equal(classifyCredit({ details: 'X#HUMAN RESOUACES DEVELOPMENT#FUND', desc: '' }), 'hrdf');
  assert.equal(classifyCredit({ details: '#ايداع و حفظ أموال', desc: '' }), 'hifz');
  assert.equal(classifyCredit({ details: 'IHSAN PLATFORM', desc: '' }), 'ihsan');
  assert.equal(classifyCredit({ details: 'شركة التنفيذ#المثالية', desc: '' }), 'tanfeeth');
  assert.equal(classifyCredit({ details: 'MOYASAR زكاة', desc: '' }), 'moyasar'); // لا يطابق قاعدتين
  assert.deepEqual([...tokens('عهدة دار الإيواء (مؤسسة أحمد)')], ['احمد']);

  const bank = parseAlbiladItems(bankPages());
  const q1 = parseQoyodStatement(qoyodBook(V1));
  const r = reconcile(bank, q1);
  // الإيرادات
  const rows = Object.fromEntries(r.revenue.rows.map((x) => [x.label, x]));
  assert.deepEqual(r.revenue.rows.map((x) => x.label), ['MOYASAR', 'حفظ الأموال', 'الزكاة', 'IHSAN', 'شركة التنفيذ المثالية', 'HUMAN RESOUACES DEVELOPMENT FUND', 'خالد سعيد العمري', 'تبرعات عامة']);
  assert.deepEqual([rows.MOYASAR.count, rows.MOYASAR.amount, rows.MOYASAR.last], [1, 20000, iso(1)]);
  assert.equal(rows['حفظ الأموال'].amount, null); // لا يوجد
  assert.equal(rows['الزكاة'].amount, 1000);
  assert.equal(rows['خالد سعيد العمري'].kind, 'big');
  assert.deepEqual([rows['تبرعات عامة'].count, rows['تبرعات عامة'].amount], [2, 700]);
  assert.deepEqual([r.revenue.total.count, r.revenue.total.amount, r.revenue.total.last], [5, 29200, iso(9)]);
  assert.equal(r.revenue.flags.length, 1); // إيداع من شخص صُرف له
  assert.equal(r.revenue.flags[0].row.credit, 400);
  assert.equal(r.equation.ok, true);
  // المصروفات
  assert.equal(r.expenses.bankTotal, 12730);
  assert.equal(r.expenses.qoyodTotal, 17450);
  assert.equal(r.expenses.diff, -4720);
  assert.equal(r.expenses.unexplained, 0);
  const br = Object.fromEntries(r.expenses.bridge.map((b) => [b.label, b.amount]));
  assert.deepEqual([br['تحويلات في البنك غير مسجلة في قيود'], br['رسوم بنكية غير مسجلة في قيود'], br['قيود مكررة'], br['مسجل في قيود وغير موجود في البنك'], br['فرق مبالغ السندات (البنك − قيود)']], [800, 230, 5000, 450, -300]);
  assert.deepEqual(r.expenses.counts, { name: 1, nameless: 1, other: 1 });
  assert.deepEqual(r.bankOnly.map((b) => b.ref), ['FT008']);
  assert.deepEqual(r.fees.map((b) => -b.debit), [200, 30]);
  assert.deepEqual(r.errors.duplicates.map((x) => x.line.ref), ['106']);
  assert.deepEqual(r.errors.qoyodOnly.map((x) => x.ref), ['PYT1']);
  assert.deepEqual(r.errors.amountDiffs.map((x) => [x.q.credit, -x.b.debit]), [[1500, 1200]]);
  assert.deepEqual(r.nonTotal.beneficiary.map((x) => [x.qoyodName, x.bankName]), [['مكتب الأمل', 'فاطمة سالم']]);
  assert.deepEqual(r.nonTotal.dates.map((x) => [x.amount, x.bankDate, x.qoyodDate]), [[2500, iso(3), iso(4)]]);
  assert.deepEqual(r.nonTotal.batches.map((x) => [x.bankCount, x.qoyodCount, x.amount]), [[3, 1, 8200]]);
  assert.ok(r.revCompare.every((x) => x.diff === 0));
  assert.deepEqual(r.comparison.map((c) => c.diff), [-4720, 0, 4720]);
  assert.equal(r.standard.diff, 0);
  // قرار: الإيداع إرجاع عهدة → يخرج من الإيرادات
  const rc = reconcile(bank, q1, { decisions: new Map([[r.revenue.flags[0].row.key, 'custody']]) });
  assert.equal(rc.revenue.total.amount, 28800);
  assert.equal(rc.revenue.custody.amount, 400);
  assert.equal(rc.equation.ok, true);

  // نسخة أحدث من قيود: المصحح والباقي والفرق بين النسختين
  const q2 = parseQoyodStatement(qoyodBook(V2));
  const r2 = reconcile(bank, q2);
  assert.equal(r2.expenses.qoyodTotal, 13180);
  assert.equal(r2.expenses.unexplained, 0);
  assert.equal(r2.nonTotal.feeBatches.length, 1); // الرسوم سُجلت بمجموعها في قيد واحد
  assert.equal(r2.fees.length, 0);
  assert.equal(r2.bankOnly.length, 0);
  const cmp = compareRuns(r, r2);
  assert.deepEqual(cmp.remaining.map((i) => i.key.split('|')[0]), ['qoyodOnly']);
  assert.deepEqual(cmp.fixed.map((i) => i.key.split('|')[0]).sort(), ['amount', 'bankOnly', 'dup', 'fee', 'fee']);
  const df = diffVersions(q1.lines, q2.lines);
  assert.deepEqual(df.removed.map((l) => l.ref).sort(), ['103', '106']);
  assert.deepEqual(df.added.map((l) => l.ref).sort(), ['103', '112', '113']);

  // Excel
  const xbuf = bankRecXlsx(P, r, bank, q1);
  const wb = XLSX.read(xbuf, { type: 'buffer' });
  const sheetXml = XLSX.CFB.find(XLSX.CFB.read(xbuf, { type: 'buffer' }), '/xl/worksheets/sheet1.xml').content.toString();
  assert.match(sheetXml, /rightToLeft="1"/);
  assert.match(XLSX.CFB.find(XLSX.CFB.read(xbuf, { type: 'buffer' }), '/xl/styles.xml').content.toString(), /FFDDEBF7/);
  assert.deepEqual(wb.SheetNames, ['الإيرادات', 'المطابقة', 'الاختلافات', 'كشف البنك', 'قيود']);
  const rev = XLSX.utils.sheet_to_json(wb.Sheets['الإيرادات'], { header: 1, defval: '' });
  const amountOf = (label) => { const x = rev.find((row) => row.includes(label)); return x[x.indexOf(label) + 2]; };
  assert.equal(amountOf('MOYASAR'), 20000);
  assert.equal(amountOf('حفظ الأموال'), 'لا يوجد');
  assert.equal(amountOf('الإجمالي'), 29200);
  const diffSheet = XLSX.utils.sheet_to_csv(wb.Sheets['الاختلافات']);
  assert.match(diffSheet, /قيد مكرر/);
  assert.match(diffSheet, /مكتبة الأمل/);
  assert.equal(XLSX.utils.sheet_to_json(wb.Sheets['كشف البنك'], { header: 1 }).filter((x) => x.some((c) => /^\d{4}-\d{2}-\d{2}$/.test(c))).length, 12);
  assert.equal(fileNameFor(P), `التسوية البنكية - بنك البلاد - مارس ${YEAR}.xlsx`);
});

test('صفحة التسويات البنكية: الرفع، النسخ، القرار، Excel، والحفظ في مجلد الشهر فقط', async () => {
  await req('GET', '/setup');
  let r = await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);
  r = await req('GET', `/admin/statements/bank?period=${P}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /ارفعي كشف بنك البلاد/);

  // ملف ليس PDF يُرفض
  r = await req('POST', '/admin/statements/bank/upload', form({ period: P }, [{ field: 'bank', data: Buffer.from('not a pdf'), name: 'كشف.pdf' }]));
  assert.equal(r.status, 302);
  r = await req('GET', `/admin/statements/bank?period=${P}`);
  assert.match(r.text, /لازم يكون ملف PDF/);

  // كشف البنك المقروء يُسجل مباشرة (لا يُنشأ PDF في الاختبار)، وكشف قيود يُرفع
  const parsed = parseAlbiladItems(bankPages());
  db.prepare('INSERT INTO bank_rec_uploads (period, kind, original_name, stored, parsed) VALUES (?,?,?,?,?)').run(P, 'bank', 'كشف البلاد.pdf', path.join(dataDir, 'none.pdf'), JSON.stringify(parsed));
  r = await req('GET', `/admin/statements/bank?period=${P}`);
  r = await req('POST', '/admin/statements/bank/upload', form({ period: `${YEAR}-01` }, [{ field: 'qoyod', data: qoyodBook(V1), name: `Account statement_تجريبي_Mar-${YEAR}.xlsx` }]));
  assert.equal(r.location, `/admin/statements/bank?period=${P}`); // يُحفظ لشهر الملف
  r = await req('GET', `/admin/statements/bank?period=${P}`);
  assert.match(r.text, /حُفظ لشهر/);
  assert.match(r.text, /الفرق في المصروفات/);
  assert.match(r.text, /قيد مكرر/);
  assert.match(r.text, /عمليات في البنك وغير موجودة في قيود/);
  assert.match(r.text, /ملخص التسوية بالشكل المعتاد/);
  assert.doesNotMatch(r.text, /ما تم تصحيحه \(/);

  // قرار إرجاع عهدة
  const key = parsed.rows.find((x) => x.credit === 400).key;
  r = await req('POST', '/admin/statements/bank/decision', { period: P, key, decision: 'custody' });
  r = await req('GET', `/admin/statements/bank?period=${P}`);
  assert.match(r.text, /إرجاع عهد \(مستبعد من الإيرادات\)/);

  // Excel
  r = await req('GET', `/admin/statements/bank/excel?period=${P}`);
  assert.equal(r.status, 200);
  assert.match(decodeURIComponent(r.headers.get('content-disposition')), /التسوية البنكية - بنك البلاد - مارس/);
  assert.deepEqual(XLSX.read(r.buf, { type: 'buffer' }).SheetNames, ['الإيرادات', 'المطابقة', 'الاختلافات', 'كشف البنك', 'قيود']);

  // الحفظ: مجلد الشهر غير موجود → لا يُنشأ شيء
  await req('GET', `/admin/statements/bank?period=${P}`);
  r = await req('POST', '/admin/statements/bank/save', { period: P });
  r = await req('GET', `/admin/statements/bank?period=${P}`);
  assert.match(r.text, /غير موجود على سطح المكتب/);
  assert.equal(fs.existsSync(process.env.MONTHLY_DIR), false);
  // مجلد الشهر موجود → يُحفظ فيه مباشرة (ليس في مجلد الرواتب)، والحفظ الثاني بمحتوى مختلف يحفظ نسخة احتياطية
  const monthDir = path.join(process.env.MONTHLY_DIR, String(YEAR), '3مارس');
  fs.mkdirSync(monthDir, { recursive: true });
  r = await req('POST', '/admin/statements/bank/save', { period: P });
  const saved = path.join(monthDir, `التسوية البنكية - بنك البلاد - مارس ${YEAR}.xlsx`);
  assert.equal(fs.existsSync(saved), true);
  assert.deepEqual(fs.readdirSync(monthDir), [path.basename(saved)]);
  fs.writeFileSync(saved, 'old');
  await req('GET', `/admin/statements/bank?period=${P}`);
  r = await req('POST', '/admin/statements/bank/save', { period: P });
  r = await req('GET', `/admin/statements/bank?period=${P}`);
  assert.match(r.text, /استُبدل الملف السابق/);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', 'desktop-replaced')), true);

  // نسخة أحدث من قيود تُعتمد
  r = await req('POST', '/admin/statements/bank/upload', form({ period: P }, [{ field: 'qoyod', data: qoyodBook(V2), name: `Account statement_تجريبي_Mar-${YEAR} (1).xlsx` }]));
  r = await req('GET', `/admin/statements/bank?period=${P}`);
  assert.match(r.text, /نسخة أحدث/);
  // بطاقتا «مقارنة بالنسخة السابقة» و«ملاحظات إضافية» أُزيلتا من الصفحة بطلب المشرفة
  assert.doesNotMatch(r.text, /ما بقي تصحيحه|مقارنة بالنسخة السابقة|ملاحظات إضافية|اختلافات لا تغيّر الإجمالي/);
});

test('التسويات البنكية تتحدث عند كل المشرفات: البصمة تتغير مع كل رفع وحذف وتصنيف', async () => {
  // يعتمد على تسجيل الدخول والملفات المرفوعة في الاختبار السابق
  const stampOf = async (q = '') => JSON.parse((await req('GET', `/admin/statements/bank/stamp?period=${P}${q}`)).buf.toString()).stamp;
  let r = await req('GET', `/admin/statements/bank?period=${P}`);
  const s0 = await stampOf();
  assert.match(s0, /^[0-9a-f]{16}$/);
  assert.match(r.text, new RegExp(`data-live-stamp="${s0}"`));
  assert.equal(await stampOf(), s0); // بلا تغيير: نفس البصمة
  // تصنيف إيداع
  const key = parseAlbiladItems(bankPages()).rows.find((x) => x.credit === 400).key;
  await req('POST', '/admin/statements/bank/decision', { period: P, key, decision: 'donation' });
  const s1 = await stampOf();
  assert.notEqual(s1, s0);
  // حذف نسخة من الملفات
  const id = db.prepare("SELECT id FROM bank_rec_uploads WHERE period = ? AND kind = 'qoyod' AND deleted_at IS NULL ORDER BY id DESC").get(P).id;
  await req('GET', `/admin/statements/bank?period=${P}`);
  r = await req('POST', `/admin/statements/bank/upload/${id}/delete`, { period: P });
  assert.equal(r.status, 302);
  assert.notEqual(await stampOf(), s1);
  // الأهلي بصمة مستقلة
  assert.notEqual(await stampOf('&bank=ahli'), await stampOf());
});
