process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار سندات اشتراك العضوية وتسوية البنك الأهلي الرئيسي: المبلغ كتابةً، الهجري، قراءة كشف الأهلي،
// التصنيف (وزارة المالية / العضوية / 10,000 فأكثر / تبرعات عامة)، مطابقة السندات، والصفحات والصلاحيات.
// كل البيانات هنا مخترعة للاختبار.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-membership-test-'));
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
const { amountWords, numberWords, hijri, matchMembership } = await import('../src/membership.js');
const { parseAhliItems, ahliCounterparty } = await import('../src/statements/bank/ahliPdf.js');
const { reconcile, PROFILES } = await import('../src/statements/bank/reconcile.js');
const { parseQoyodStatement } = await import('../src/statements/bank/qoyod.js');
const { bankRecXlsx } = await import('../src/statements/bank/excel.js');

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
function form(fields) {
  const fd = new FormData();
  fd.append('_csrf', csrf);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

const P = `${YEAR}-03`;
const iso = (day) => `${YEAR}-03-${String(day).padStart(2, '0')}`;
const dmy = (day) => `${String(day).padStart(2, '0')}/03/${YEAR}`;
const money = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// كشف الأهلي التجريبي بالترتيب الزمني: [يوم، دائن، مدين، سطور التفاصيل، المرجع]
const OPENING = 10000;
const AHLI_TX = [
  [2, 1245040, 0, ['حوالة واردة', 'وزارة المالية', 'دعم مشروع'], 'R001'],
  [5, 300, 0, ['حوالة واردة', 'نوره سعد اليامي', 'اشتراك عضويه'], 'R002'],
  [8, 500, 0, ['تحويل وارد', 'سلمى خالد العتيبي'], 'R003'], // يطابق سنداً بالاسم والمبلغ (بدون ذكر العضوية)
  [10, 15000, 0, ['حوالة واردة', 'شركة الندى للتجارة'], 'R004'], // 10,000 فأكثر
  [12, 200, 0, ['تحويل وارد', 'فهد ناصر الشمري'], 'R005'],
  [15, 0, 1000, ['حوالة صادرة', 'مؤسسة الضياء للصيانة'], 'R006'],
  [20, 300, 0, ['تحويل وارد', 'منيرة علي', 'رسوم العضوية'], 'R007'], // تذكر العضوية بلا سند
];
const COL = { date: 802, details: 728, ref: 512, code: 390, credit: 320, debit: 226, balance: 134 };
function ahliPages() {
  const it = (str, x, y) => ({ str, x, y, w: 0 });
  const head = [
    it('البنك الأهلي السعودي', 700, 780), it('الحسابات الجارية', 700, 760),
    it('رقم الحساب', 700, 740), it('11360301000110', 600, 740),
    it('إسم العميل', 700, 730), it('جمعية تجريبية', 600, 730),
    it('من تاريخ', 700, 720), it(dmy(1), 600, 720), it('إلى تاريخ', 700, 710), it(dmy(31), 600, 710),
    ...Object.entries({ التاريخ: 'date', التفاصيل: 'details', المرجع: 'ref', 'رمز العملية': 'code', دائن: 'credit', مدين: 'debit', الرصيد: 'balance' }).map(([k, c]) => it(k, COL[c], 650)),
  ];
  // الكشف تنازلي (الأحدث أولاً)، والعمليات موزعة على صفحتين
  let bal = OPENING; const rows = AHLI_TX.map((t) => { bal += t[1] - t[2]; return [...t, bal]; }).reverse();
  const pageItems = [[...head], []];
  rows.forEach((r, n) => {
    const pg = n < 4 ? 0 : 1; const y = (pg === 0 ? 620 : 700) - (n % 4) * 60;
    const out = pageItems[pg];
    out.push(it(dmy(r[0]), COL.date, y));
    r[3].forEach((l, j) => out.push(it(l, COL.details, y - j * 10)));
    out.push(it(r[4], COL.ref, y), it('TRF', COL.code, y));
    if (r[1]) out.push(it(money(r[1]), COL.credit, y)); else out.push(it(`-${money(r[2])}`, COL.debit, y));
    out.push(it(money(r[5]), COL.balance, y));
  });
  const credits = AHLI_TX.reduce((s, t) => s + t[1], 0); const debits = AHLI_TX.reduce((s, t) => s + t[2], 0);
  pageItems[1].push(it('إجمالي معاملات المدين', 700, 300), it('1', 500, 300), it('إجمالي معاملات الدائن', 700, 290), it('6', 500, 290),
    it('إجمالي المبلغ المدين', 700, 280), it(`-${money(debits)}`, 500, 280), it('إجمالي المبلغ الدائن', 700, 270), it(money(credits), 500, 270));
  pageItems.forEach((p) => p.push(it('1 of 2', 400, 40)));
  return pageItems.map((items) => ({ items }));
}

function qoyodBook(lines) {
  const fmt = (n) => (n ? `${money(n)} ` : 0);
  const aoa = [
    ['11102001 - حسابات جارية - البنك الأهلي الرئيسي'], ['جمعية تجريبية'], [], [`من ${YEAR}-03-01 إلى ${YEAR}-03-31`],
    ['التاريخ', 'الحساب', 'النوع', 'وصف العملية', 'المرجع', 'مدين بالعملة المحلية', 'دائن بالعملة المحلية', 'الرصيد بالعملة المحلية', 'مشروع'],
    [`${YEAR}-02-28`, '', '', 'الرصيد الافتتاحي', '', '', '', `${money(OPENING)} `, ''],
  ];
  let bal = OPENING; let dr = 0; let cr = 0;
  for (const [day, type, desc, ref, debit, credit] of lines) {
    bal = Math.round((bal + debit - credit) * 100) / 100; dr += debit; cr += credit;
    aoa.push([iso(day), 'حسابات جارية - البنك الأهلي', type, `${desc}-${desc}`, ref, fmt(debit), fmt(credit), `${money(bal)} `, '']);
  }
  aoa.push(['المجموع', '', '', '', '', `${money(dr)} `, `${money(cr)} `, '']);
  aoa.push([`${YEAR}-03-31`, '', '', 'صافي الحركة', '', dr - cr >= 0 ? `${money(dr - cr)} ` : `(${money(cr - dr)}) `, 0, '']);
  aoa.push([`${YEAR}-03-31`, '', '', 'الرصيد الختامي', '', '', '', `${money(bal)} `, '']);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Account Statement');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
const Q = 'قيد يدوي';
const QOYOD = [
  [2, Q, 'حوالة وزارة المالية (مشروع ضحايا العنف الأسري)', 201, 1245040, 0],
  [15, Q, 'صيانة (مؤسسة الضياء للصيانة)', 202, 0, 1000],
  [31, Q, 'تبرعات عامة لصالح الجمعية', 203, 16300, 0],
];

test('المبلغ كتابةً والتاريخ الهجري', () => {
  assert.equal(amountWords(300), 'ثلاثمائة ريال فقط لا غير');
  assert.equal(amountWords(150.5), 'مائة وخمسون ريالاً وخمسون هللة فقط لا غير');
  assert.equal(amountWords(5), 'خمسة ريالات فقط لا غير');
  assert.equal(numberWords(2500), 'ألفان وخمسمائة');
  assert.equal(numberWords(13000), 'ثلاثة عشر ألف');
  assert.equal(numberWords(1245040), 'مليون ومائتان وخمسة وأربعون ألف وأربعون');
  assert.equal(hijri('2026-11-17'), '1448/6/7 هـ'); // 7 جمادى الآخرة 1448 (أم القرى)
  assert.equal(hijri('غير صحيح'), '');
});

test('قراءة كشف الأهلي: الرأس، الترتيب الزمني، الصفحتان، الإجماليات، والطرف الآخر', () => {
  const k = parseAhliItems(ahliPages());
  assert.equal(k.isAhli, true);
  assert.equal(k.meta.account, '11360301000110');
  assert.equal(k.meta.from, iso(1)); assert.equal(k.meta.to, iso(31));
  assert.equal(k.rows.length, AHLI_TX.length);
  assert.deepEqual(k.rows.map((r) => r.date), AHLI_TX.map((t) => iso(t[0])));
  assert.equal(k.meta.opening, OPENING);
  assert.equal(k.checks.balanceMismatches, 0);
  assert.equal(k.checks.sumOk, true);
  assert.equal(k.checks.totalsOk, true);
  assert.deepEqual(k.warnings, []);
  assert.equal(k.rows[5].debit, -1000);
  assert.equal(k.rows[2].name, 'سلمى خالد العتيبي');
  assert.equal(ahliCounterparty(['حوالة واردة', 'ID:123456789', 'نوره سعد اليامي']), 'نوره سعد اليامي');
});

test('تسوية الأهلي: وزارة المالية مستثناة، العضوية بالسندات، 10,000 فأكثر مستقل، والباقي تبرعات عامة', () => {
  const bank = parseAhliItems(ahliPages());
  const vouchers = [
    { id: 1, number: 2443, date: iso(4), pay_date: iso(4), amount: 300, member_name: 'نوره سعد اليامي', method: 'transfer', bank_name: 'البنك الأهلي' },
    { id: 2, number: 2444, date: iso(7), pay_date: '', amount: 500, member_name: 'سلمى خالد العتيبي', method: 'transfer', bank_name: '' },
    { id: 3, number: 2445, date: iso(9), pay_date: '', amount: 700, member_name: 'عضوة بلا إيداع', method: 'cheque', bank_name: 'الأهلي' },
  ];
  const m = matchMembership(vouchers, bank.rows, bank.meta);
  assert.equal(m.matched.length, 2);
  assert.deepEqual(m.voucherOnly.map((v) => v.number), [2445]);
  assert.deepEqual(m.bankOnly.map((b) => b.credit), [300]); // منيرة: تذكر العضوية بلا سند
  assert.equal(m.total, 800);

  const qoyod = parseQoyodStatement(qoyodBook(QOYOD), { expect: /الأهلي/, bankName: 'البنك الأهلي' });
  assert.deepEqual(qoyod.warnings, []);
  const rep = reconcile(bank, qoyod, { profile: PROFILES.ahli, forced: m.forced });
  const row = (k) => rep.revenue.rows.filter((r) => r.key === k || r.kind === k);
  assert.equal(row('mof')[0].amount, 1245040);
  assert.equal(row('membership')[0].amount, 1100); // سندان مطابقان + إيداع يذكر العضوية
  assert.equal(row('big').length, 1);
  assert.equal(row('big')[0].amount, 15000);
  assert.equal(row('general')[0].amount, 200);
  assert.equal(rep.revenue.total.amount, 1261340);
  assert.equal(rep.expenses.diff, 0);
  assert.equal(rep.profile.big, 10000);

  rep.membership = m;
  const wb = XLSX.read(bankRecXlsx(P, rep, bank, qoyod), { type: 'buffer' });
  const csv = XLSX.utils.sheet_to_csv(wb.Sheets['الإيرادات']);
  assert.match(csv, /البنك الأهلي/);
  assert.match(csv, /شركة الندى للتجارة/);
  assert.match(csv, /2443/);
  assert.match(csv, /عضوة بلا إيداع/);
});

test('صفحة سندات العضوية: الإصدار، الطباعة، الترقيم، التصدير، الصلاحيات، والربط بتسوية الأهلي', async () => {
  await req('GET', '/setup');
  let r = await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);

  r = await req('GET', '/membership');
  assert.equal(r.status, 200);
  assert.match(r.text, /سندات اشتراك العضوية/);
  r = await req('POST', '/membership/settings', { start_number: '2443', collector: 'المحصلة التجريبية', manager: 'المدير التجريبي' });
  r = await req('GET', '/membership/new');
  assert.match(r.text, /name="number" value="2443"/);
  assert.match(r.text, /المحصلة التجريبية/);

  // خطأ: بدون اسم
  r = await req('POST', '/membership/new', form({ number: '2443', date: iso(4), amount: '300', member_name: '', method: 'transfer' }));
  assert.equal(r.status, 400);
  assert.match(r.text, /اكتبي اسم/);

  r = await req('POST', '/membership/new', form({ number: '2443', date: iso(4), amount: '300', member_name: 'نوره سعد اليامي', method: 'transfer', pay_date: iso(4), bank_name: 'البنك الأهلي', membership_type: 'عضوية منتسب', membership_year: String(YEAR), collector: 'المحصلة التجريبية', manager: 'المدير التجريبي' }));
  assert.equal(r.status, 302);
  const id1 = Number(r.location.split('/').pop());
  r = await req('GET', r.location);
  assert.match(r.text, /إيصال استلام اشتراكات الأعضاء/);
  assert.match(r.text, /ثلاثمائة ريال فقط لا غير/);
  assert.match(r.text, new RegExp(`عضوية منتسب لعام ${YEAR}`));
  assert.match(r.text, /data-print/);
  // رقم مكرر يُرفض
  r = await req('POST', '/membership/new', form({ number: '2443', date: iso(7), amount: '500', member_name: 'سلمى خالد العتيبي', method: 'transfer' }));
  assert.equal(r.status, 400);
  assert.match(r.text, /مستخدم في سند آخر/);
  r = await req('POST', '/membership/new', form({ number: '2444', date: iso(7), amount: '500', member_name: 'سلمى خالد العتيبي', method: 'transfer', bank_name: '' }));
  assert.equal(r.status, 302);
  r = await req('POST', '/membership/new', form({ number: '2445', date: iso(9), amount: '250', member_name: 'سعاد نقداً', method: 'cash', bank_name: 'البنك الأهلي' }));
  assert.equal(r.status, 302);
  r = await req('GET', '/membership/new');
  assert.match(r.text, /name="number" value="2446"/);

  r = await req('GET', `/membership?year=${YEAR}`);
  assert.match(r.text, /3 سند/);
  assert.match(r.text, /1,050\.00/);
  r = await req('GET', `/membership/export.xlsx?year=${YEAR}`);
  assert.equal(r.status, 200);
  const rows = XLSX.utils.sheet_to_json(XLSX.read(r.buf, { type: 'buffer' }).Sheets['سندات العضوية'], { header: 1 });
  assert.equal(rows[0][0], 'رقم الإيصال');
  assert.equal(rows.length, 5);

  // التعديل
  r = await req('POST', `/membership/${id1}/edit`, form({ number: '2443', date: iso(4), amount: '300', member_name: 'نوره سعد اليامي', method: 'transfer', pay_date: iso(5), bank_name: 'البنك الأهلي', purpose: 'عضوية منتسب' }));
  assert.equal(r.status, 302);

  // تسوية الأهلي: الكشف المقروء يُسجل مباشرة، وكشف قيود يُرفع لتبويب الأهلي
  const parsed = parseAhliItems(ahliPages());
  db.prepare('INSERT INTO bank_rec_uploads (period, kind, original_name, stored, parsed, bank) VALUES (?,?,?,?,?,?)').run(P, 'bank', 'كشف الأهلي.pdf', path.join(dataDir, 'none.pdf'), JSON.stringify(parsed), 'ahli');
  r = await req('GET', `/admin/statements/bank?period=${P}&bank=ahli`);
  assert.equal(r.status, 200);
  assert.match(r.text, /البنك الأهلي \(الرئيسي\)/);
  const fd = form({ period: P, bank: 'ahli' });
  fd.append('qoyod', new Blob([qoyodBook(QOYOD)]), `Account statement_الأهلي_Mar-${YEAR}.xlsx`);
  r = await req('POST', '/admin/statements/bank/upload', fd);
  assert.equal(r.location, `/admin/statements/bank?period=${P}&bank=ahli`);
  r = await req('GET', r.location);
  assert.match(r.text, /حوالات وزارة المالية/);
  assert.match(r.text, /اشتراكات العضوية — مطابقة السندات/);
  assert.match(r.text, /10,000 فأكثر/);
  assert.match(r.text, /شركة الندى للتجارة/);
  // تبويب البلاد منفصل: لا يرى ملفات الأهلي
  r = await req('GET', `/admin/statements/bank?period=${P}`);
  assert.match(r.text, /ارفعي كشف بنك البلاد/);
  r = await req('GET', `/admin/statements/bank/excel?period=${P}&bank=ahli`);
  assert.equal(r.status, 200);
  assert.match(decodeURIComponent(r.headers.get('content-disposition')), /التسوية البنكية - البنك الأهلي - مارس/);

  // الصلاحيات: موظفة السندات فقط ترى الصفحة وتبدأ منها، والموظف العادي لا يراها
  db.prepare("INSERT INTO users (username, full_name, password_hash, role, can_membership) SELECT 'mv', 'موظفة السندات', password_hash, 'uploader', 1 FROM users WHERE username = 'admin'").run();
  db.prepare("INSERT INTO users (username, full_name, password_hash, role, can_membership) SELECT 'up', 'موظف رفع', password_hash, 'uploader', 0 FROM users WHERE username = 'admin'").run();
  const loginAs = async (u) => {
    cookie = ''; await req('GET', '/login');
    const x = await req('POST', '/login', { username: u, password: 'Admin12345' });
    assert.equal(x.status, 302);
  };
  await loginAs('mv');
  r = await req('GET', '/');
  assert.equal(r.location, '/membership');
  r = await req('GET', '/membership');
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /إعدادات السندات/);
  r = await req('POST', `/membership/${id1}/delete`, {});
  assert.equal(r.status, 403);
  r = await req('GET', `/membership/${id1}/edit`);
  assert.equal(r.status, 404); // ليست من أصدرته
  await loginAs('up');
  r = await req('GET', '/membership');
  assert.equal(r.status, 403);
  assert.doesNotMatch((await req('GET', '/upload')).text, /href="\/membership"/);
});
