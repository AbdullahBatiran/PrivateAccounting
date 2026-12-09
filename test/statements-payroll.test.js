process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار بيان ومسير الرواتب: الحساب، ملف البنك، بيان الرواتب، الاستيراد من ملفات الشهر، الترحيل، الإضافي، الجديدات (بيانات مخترعة)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-payroll-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(Math.min(YEAR, 2026));
process.env.APP_END_YEAR = String(Math.max(YEAR, 2026) + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db, q } = await import('../src/db.js');
const XLSX = (await import('xlsx')).default;
const calc = await import('../src/statements/payroll/calc.js');
const build = await import('../src/statements/payroll/build.js');
const imp = await import('../src/statements/payroll/importer.js');
const store = await import('../src/statements/payroll/store.js');
const match = await import('../src/statements/payroll/match.js');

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
  return { status: res.status, location: res.headers.get('location'), text, buf };
}
function form(fields, files) {
  const fd = new FormData();
  fd.append('_csrf', csrf);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files) fd.append(f.field, new Blob([f.data]), f.name);
  return fd;
}
const unesc = (s) => String(s).replace(/&#34;|&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** القيم الافتراضية لكل الحقول في صفحة (المدخلات، المربعات المعلّمة، الخيار المختار) */
function formDefaults(html) {
  const out = {};
  for (const m of html.matchAll(/<input([^>]*)>/g)) {
    const a = m[1]; const name = a.match(/name="([^"]+)"/)?.[1]; if (!name) continue;
    const type = a.match(/type="([^"]+)"/)?.[1] || 'text';
    if (type === 'file' || / disabled/.test(a)) continue;
    if (type === 'checkbox') { if (/ checked/.test(a)) out[name] = a.match(/value="([^"]*)"/)?.[1] ?? 'on'; continue; }
    out[name] = unesc(a.match(/value="([^"]*)"/)?.[1] ?? '');
  }
  for (const m of html.matchAll(/<select[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const sel = m[2].match(/<option value="([^"]*)"\s+selected/) || m[2].match(/<option[^>]*selected[^>]*>([^<]*)</) || m[2].match(/<option value="([^"]*)"/);
    out[m[1]] = unesc(sel ? sel[1] : '');
  }
  return out;
}

// ---------- بيانات مخترعة ----------
const IB = (bank, n) => `SA${String(10 + n).padStart(2, '0')}${bank}${String(n).padStart(18, '0')}`; // 24 خانة
const EMPS = [
  { nid: '1000000001', sheet: 'الجمعية', name: 'سلمى أحمد العتيبي', en: 'Salma Ahmed Alotaibi', job: 'المديرة التنفيذية', basic: 10000, housing: 1500, transport: 650, nature: 1000, part: 12, rate: 0.09, section: 'admin', city: '', iban: IB('10', 1), code: 'NCBK' },
  { nid: '1000000002', sheet: 'الجمعية', name: 'نورة خالد القحطاني', en: 'Noura Khalid Alqahtani', job: 'رئيسة قسم', basic: 8000, housing: 1200, transport: 650, section: 'hq_cases', city: '', iban: IB('80', 2), code: 'RJHI' },
  { nid: '1000000003', sheet: 'الجمعية', name: 'هند سعد الزهراني', en: 'Hind Saad Alzahrani', job: 'أخصائية', basic: 6000, housing: 900, transport: 650, section: 'activity', city: '', iban: IB('15', 3), code: 'ALBI' },
  { nid: '1000000004', sheet: 'الجمعية', name: 'مريم علي الشهري', bayanName: 'مريم بنت علي الشهري', en: 'Maryam Ali Alshehri', job: 'نائبة', basic: 9000, housing: 1350, transport: 650, section: 'shelter', city: 'جدة', aid: 1, iban: IB('15', 4), code: 'ALBI' },
  { nid: '2000000005', sheet: 'الجمعية', name: 'فهد ناصر الدوسري', en: 'Fahad Nasser Aldosari', job: 'سائق', basic: 4000, housing: 0, transport: 500, ins: 0, saned: 0, section: 'activity', city: '', iban: IB('15', 5), code: 'ALBI' },
  { nid: '1000000006', sheet: 'الدور', name: 'ريم محمد الحربي', en: 'Reem Mohammed Alharbi', job: 'مراقبة', basic: 4000, housing: 600, transport: 650, rate: 0.09, section: 'shelter', city: 'جدة', iban: IB('15', 6), code: 'ALBI' },
  { nid: '1000000007', sheet: 'الدور', name: 'لمى عبدالله السبيعي', en: 'Lama Abdullah Alsubaie', job: 'مراقبة', basic: 4000, housing: 600, transport: 650, rate: 0.09, section: 'shelter', city: 'الرياض', iban: IB('15', 7), code: 'ALBI' },
  { nid: '1000000008', sheet: 'الدور', name: 'أمل فهد العنزي', en: 'Amal Fahad Alanazi', job: 'مديرة الدار', basic: 4950, housing: 742.5, transport: 650, nature: 500, rate: 0.1, section: 'shelter', city: 'تبوك', iban: IB('15', 8), code: 'ALBI' },
  { nid: '1000000009', sheet: 'الدور', name: 'سارة يوسف المطيري', en: 'Sara Yousef Almutairi', job: 'أخصائية', basic: 6290, housing: 943.5, transport: 650, section: 'shelter_cases', city: 'جدة', iban: IB('15', 9), code: 'ALBI' },
  { nid: '1000000010', sheet: 'الدور', name: 'جواهر سالم الغامدي', en: 'Jawaher Salem Alghamdi', job: 'حاضنة', basic: 4000, housing: 600, transport: 650, section: 'shelter', city: 'الدمام', iban: IB('15', 10), code: 'ALBI', days: 10, leaving: 1 },
];
const OCT = '2026-10'; const NOV = '2026-11';
const lineOf = (e, i) => {
  const l = {
    national_id: e.nid, sheet: e.sheet, sort: i + 1, bank_sort: EMPS.length - i, name_ar: e.name, job: e.job, name_en: `  ${e.en}  `, iban: e.iban, bank_code: e.code,
    basic: e.basic, housing: e.housing, transport: e.transport, nature: e.nature || 0, part_deduct: e.part || 0, ins_rate: e.rate ?? 0.09,
    ins_override: e.ins ?? null, saned_override: e.saned ?? null, days: e.days || 30, ot: 0, leaving: e.leaving || 0,
  };
  return { ...l, calc: calc.calcLine(l), placement: { section: e.section, city: e.city }, aid: e.aid || 0 };
};

test('الحساب: شهر كامل، جزء شهر لموظفة جديدة، وقاعدة تقريب ملف البنك', () => {
  // الدور شهر كامل: 4000 + 600 + 650 − (4600×9% + 4600×0.75%)
  let c = calc.calcLine({ sheet: 'الدور', basic: 4000, housing: 600, transport: 650, days: 30, ins_rate: 0.09 });
  assert.equal(c.ins, 414); assert.equal(c.saned, 34.5); assert.equal(c.net, 4801.5);
  assert.deepEqual(c.bank, { A: 4801, F: 4000, G: 600, H: 650, I: 449 });
  // أجر الاشتراك = الأساسي + السكن مقرباً: 4410 + 662
  c = calc.calcLine({ sheet: 'الدور', basic: 4410, housing: 661.5, transport: 650, nature: 500, days: 30, ins_rate: 0.09 });
  assert.equal(c.ins, 456.48); assert.equal(c.saned, 38.04);
  assert.equal(c.bank.G, 662); assert.equal(c.bank.H, 1150); assert.equal(c.bank.A, c.bank.F + c.bank.G + c.bank.H - c.bank.I);
  // جديدة 16 يوماً: البدلات والتأمينات بالأيام، وملف البنك بالعقد كاملاً والحسميات تمتص الفرق
  c = calc.calcLine({ sheet: 'الدور', basic: 4410, housing: 661.5, transport: 650, days: 16, ins_rate: 0.09, prorate_ins: 1 });
  assert.equal(Math.round(c.basicE), 2352); assert.ok(Math.abs(c.ins - 243.432) < 1e-9); assert.ok(Math.abs(c.net - 2787.748667) < 1e-5);
  assert.deepEqual(c.bank, { A: 2788, F: 4410, G: 662, H: 650, I: 2934 });
  // الجمعية: المعادلة (E+H)×النسبة، وقيمة ثابتة للتأمينات
  c = calc.calcLine({ sheet: 'الجمعية', basic: 13268, housing: 1921, transport: 650, nature: 2500, part_deduct: 12, ins_override: 1365.21, saned_override: 113.77 });
  assert.equal(c.insMode, 'override'); assert.ok(Math.abs(c.net - 16848.02) < 1e-6);
  assert.deepEqual(c.bank, { A: 16848, F: 13268, G: 1921, H: 3150, I: 1491 });
  assert.equal(calc.daysInPeriod('2026-11', { start: '2026-11-15' }), 16);
  assert.equal(calc.daysInPeriod('2026-11', { end: '2026-11-10' }), 10);
  assert.equal(store.rotationCity({ rotation: 'جدة، الرياض، الدمام', rotation_start: '2026-11' }, '2027-01'), 'الدمام');
  assert.equal(store.rotationCity({ rotation: 'جدة، الرياض، الدمام', rotation_start: '2026-11' }, '2027-02'), 'جدة');
  assert.ok(match.simArEn('ريم محمد الحربي', 'Reem Mohammed Alharbi') > match.simArEn('ريم محمد الحربي', 'Lama Abdullah Alsubaie'));
  assert.equal(match.simAr('امل فهد العنزى', 'أمل فهد العنزي'), 1);
});

test('الملفات الثلاثة من بيانات مخترعة: معادلات المسير، ملف بنك نظيف، وبيان مطابق لجدول المدن', () => {
  const lines = EMPS.map(lineOf);
  const wb = XLSX.read(build.buildMsir(OCT, lines), { cellFormula: true, cellStyles: true });
  assert.deepEqual(wb.SheetNames, ['الجمعية ', 'الدور ']);
  const jam = wb.Sheets['الجمعية ']; const dor = wb.Sheets['الدور '];
  assert.equal(jam.B4.v, 'لشهر أكتوبر عام 2026');
  assert.equal(jam.G7.f, 'E7/30*F7'); assert.equal(jam.I7.f, '650/30*F7'); assert.equal(jam.N7.f, '(E7+H7)*9%'); assert.equal(jam.Q7.f, 'L7-P7');
  assert.equal(jam.I11.f, '500/30*F11'); assert.equal(jam.N11.v, 0); // السائق: مواصلات 500، تأمينات ثابتة صفر
  assert.equal(jam.B12.v, 'الإجمالي'); assert.equal(jam.Q12.f, 'SUM(Q7:Q11)');
  assert.equal(dor.H7.f, 'F7/30*G7'); assert.equal(dor.I7.f, 'F7*15%'); assert.equal(dor.J7.f, 'AM7/30*G7'); assert.equal(dor.M7.f, 'SUM(H7:L7)');
  assert.equal(dor.Q7.f, 'N7+O7+P7'); assert.equal(dor.R7.f, 'M7-Q7'); assert.equal(dor.AM7.v, 650);
  assert.equal(dor.O9.v, 569.3); // 10%: (4950 + 743) × 10%
  assert.equal(dor.C11.s?.fgColor?.rgb?.slice(-6), 'FFFF00'); // ينتهي عقدها: صف أصفر
  assert.equal(dor.G11.v, 10);
  const netJam = lines.filter((l) => l.sheet === 'الجمعية').reduce((t, l) => t + l.calc.net, 0);
  assert.ok(Math.abs(jam.Q12.v - netJam) < 1e-6);

  // ملف البنك: بدون عناوين، 10 أعمدة، قيم فقط، A = F + G + H − I
  const bk = XLSX.read(build.buildBank(lines));
  assert.deepEqual(bk.SheetNames, ['ورقة1']);
  const ws = bk.Sheets['ورقة1'];
  assert.equal(ws['!ref'], `A1:J${lines.length}`);
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
  assert.equal(typeof rows[0][0], 'number');
  assert.equal(rows[0][9], 1000000010); // ترتيب البنك
  for (const r of rows) {
    assert.equal(r.length, 10);
    r.forEach((v) => assert.ok(v !== '' && v != null));
    assert.equal(r[0], r[5] + r[6] + r[7] - r[8]);
    assert.match(r[1], /^SA\d{22}$/); assert.equal(r[2], r[2].trim()); assert.ok(!/\s{2}/.test(r[2])); assert.equal(r[4], 'salary'); assert.equal(typeof r[9], 'number');
  }
  assert.ok(!Object.keys(ws).some((k) => /^[K-Z]\d/.test(k)));

  // بيان الرواتب: الأقسام بالترتيب، وجدول المدن = إجمالي الرواتب
  const { buf, model } = build.buildBayan(OCT, lines);
  assert.equal(model.grand, lines.reduce((t, l) => t + l.calc.bank.A, 0));
  assert.equal(model.tableTotal, model.grand);
  const jeddah = model.table.find((t) => t.label === 'جدة');
  assert.equal(jeddah.amount, lines.find((l) => l.national_id === '1000000006').calc.bank.A); // مريم (ضمن المساعدات) لا تُحسب في جدة
  const aid = model.table.find((t) => t.label === 'قسم المساعدات');
  assert.equal(aid.amount, lines.find((l) => l.national_id === '1000000004').calc.bank.A + lines.find((l) => l.national_id === '1000000002').calc.bank.A);
  assert.ok(model.table.some((t) => t.kind === 'case' && t.label === 'سارة يوسف المطيري (جدة)'));
  const by = XLSX.read(buf, { cellFormula: true }).Sheets['ورقة1'];
  assert.match(by.B2.v, /عن شهر أكتوبر 2026 م/);
  const cells = Object.entries(by).filter(([k]) => /^D\d+$/.test(k));
  assert.ok(cells.some(([, c]) => /^SUMIF\(\$E\$\d+:\$E\$\d+,C\d+,\$D\$\d+:\$D\$\d+\)-D\d+$/.test(c.f || ''))); // جدة ناقص من في المساعدات
  const labels = Object.entries(by).filter(([k]) => /^B\d+$/.test(k)).map(([, c]) => c.v);
  assert.ok(labels.includes('إجمالي الرواتب'));
});

test('الصفحة: استيراد من ملفات أكتوبر، ترحيل نوفمبر، جديدة، منتهية، إضافي، إنشاء وحفظ في سطح المكتب', async () => {
  await req('GET', '/setup');
  let r = await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);

  // ملفات أكتوبر في مجلد سطح المكتب (المؤقت): المسير وملف البنك والبيان
  // ملفات الشهر السابق بترويسة الجمعية (كما يحفظها النظام فعلاً): الاستيراد يقرؤها كما هي
  process.env.XLSX_BRAND = '1';
  const lines = EMPS.map(lineOf);
  const octDir = path.join(process.env.MONTHLY_DIR, '2026', '10أكتوبر', 'رواتب أكتوبر');
  fs.mkdirSync(octDir, { recursive: true });
  fs.writeFileSync(path.join(octDir, 'مسير الرواتب لشهر أكتوبر.xlsx'), build.buildMsir(OCT, lines));
  fs.writeFileSync(path.join(octDir, 'ملف البنك أكتوبر.xlsx'), build.buildBank(lines));
  fs.writeFileSync(path.join(octDir, 'ملف البنك للمنتهية عقودهم (أكتوبر).xlsx'), Buffer.from('x'));
  const bayanLines = lines.map((l) => ({ ...l, name_ar: EMPS.find((e) => e.nid === l.national_id).bayanName || l.name_ar }));
  fs.writeFileSync(path.join(octDir, 'بيان رواتب الموظفات (أكتوبر).xlsx'), build.buildBayan(OCT, bayanLines).buf);
  process.env.XLSX_BRAND = '0';

  r = await req('GET', `/admin/statements/payroll?period=${NOV}`);
  assert.equal(r.status, 200);
  assert.ok(/استيراد من ملفات الشهر السابق/.test(r.text), String(/استيراد من ملفات الشهر السابق/));
  assert.ok(/✓ المسير · ✓ ملف البنك · ✓ بيان الرواتب/.test(r.text), String(/✓ المسير · ✓ ملف البنك · ✓ بيان الرواتب/));
  r = await req('POST', '/admin/statements/payroll/import', form({ period: NOV, src: OCT }, []));
  assert.equal(r.status, 302); assert.match(r.location, /\/import\//);
  r = await req('GET', r.location);
  assert.equal(r.status, 200);
  const def = formDefaults(r.text);
  // كل صف في المسير رُبط بصف البنك الصحيح (بالمبالغ والاسم الإنجليزي) وبالبيان
  const pend = JSON.parse(q.get('SELECT data FROM payroll_pending WHERE kind = ?', 'import').data);
  pend.rows.forEach((row, i) => {
    assert.equal(pend.bank[Number(def[`bank_${i}`])].nid, EMPS.find((e) => e.name === row.name_ar).nid, row.name_ar);
    assert.equal(def[`section_${i}`], EMPS.find((e) => e.name === row.name_ar).section);
  });
  assert.equal(def[`leaving_${pend.rows.findIndex((x) => x.name_ar === 'جواهر سالم الغامدي')}`], '1');
  assert.equal(def[`aid_${pend.rows.findIndex((x) => x.name_ar === 'مريم علي الشهري')}`], '1');
  r = await req('POST', `/admin/statements/payroll/import/${pend.rows && r.text.match(/import\/([0-9a-f-]+)\/apply/)[1]}/apply`, def);
  assert.equal(r.status, 302);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM employees').n, EMPS.length);
  const mar = q.get('SELECT * FROM employees WHERE national_id = ?', '1000000004');
  assert.equal(mar.name_ar, 'مريم بنت علي الشهري'); assert.equal(mar.section, 'shelter'); assert.equal(mar.city, 'جدة'); assert.equal(mar.name_en, 'Maryam Ali Alshehri');
  assert.equal(q.get('SELECT ins_rate FROM employees WHERE national_id = ?', '1000000008').ins_rate, 0.1);
  assert.equal(store.extOf('2000000005').ins_override, 0);
  // مسير أكتوبر المستورد يعيد إنتاج نفس ملف البنك
  const octView = store.runView(OCT);
  assert.deepEqual(build.bankRows(octView), build.bankRows(lines));

  r = await req('GET', `/admin/statements/payroll/employee?period=${NOV}`);
  assert.equal(r.status, 200);
  assert.ok(/إضافة موظفة/.test(r.text));

  // موظفة ينتهي عقدها في نوفمبر (من صفحة تعديلها)
  r = await req('GET', `/admin/statements/payroll/employee?period=${NOV}&nid=1000000006`);
  const ed = formDefaults(r.text);
  r = await req('POST', '/admin/statements/payroll/employee', { ...ed, end_date: '2026-11-10' });
  assert.equal(r.status, 302);

  // ترحيل نوفمبر: تخرج المنتهية في أكتوبر
  r = await req('GET', `/admin/statements/payroll?period=${NOV}`);
  r = await req('POST', '/admin/statements/payroll/run/create', { period: NOV });
  assert.equal(r.status, 302);
  let nov = store.linesOf(NOV);
  assert.equal(nov.length, EMPS.length - 1);
  assert.ok(!nov.some((l) => l.national_id === '1000000010'));
  assert.equal(q.get('SELECT active FROM employees WHERE national_id = ?', '1000000010').active, 0);
  const reem = nov.find((l) => l.national_id === '1000000006');
  assert.equal(reem.leaving, 1); assert.equal(reem.days, 10);

  // موظفات جديدات من ملف بيانات الموظفات (واحدة آيبانها خطأ لا تُختار)
  const hr = XLSX.utils.aoa_to_sheet([
    ['المنطقة', 'الاسم', 'الاسم بالانجليزي', 'الهوية', 'تاريخ الميلاد', 'الايبان', 'البنك', 'الراتب الأساسي', 'بدل المواصلات', 'بدل السكن', 'الإجمالي', 'تاريخ بداية العقد', 'رقم الجوال'],
    ['جده', 'دانة عمر الشمري', 'Dana Omar Alshammari ', '1000000011', '1995-01-01', IB('15', 11), 'بنك البلاد', 4410, 650, 661.5, 5721.5, '15/11/2026', '0500000000'],
    ['الرياض', 'وفاء ماجد القرني', 'Wafa Majed Alqarni', '1000000012', '1996-01-01', 'SA121500000000000000001', 'بنك البلاد', 4000, 650, 600, 5250, '2026-11-20', '0500000001'],
  ]);
  const hwb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(hwb, hr, 'ورقة1');
  r = await req('GET', `/admin/statements/payroll?period=${NOV}`);
  r = await req('POST', '/admin/statements/payroll/hires', form({ period: NOV }, [{ field: 'files', name: 'بيانات الموظفات نوفمبر 2026.xlsx', data: XLSX.write(hwb, { type: 'buffer', bookType: 'xlsx' }) }]));
  assert.equal(r.status, 302); assert.match(r.location, /\/hires\//);
  r = await req('GET', r.location);
  assert.ok(/الآيبان غير صحيح/.test(r.text), String(/الآيبان غير صحيح/));
  const hd = formDefaults(r.text);
  assert.equal(hd.inc_0, '1'); assert.equal(hd.inc_1, undefined);
  r = await req('POST', `/admin/statements/payroll/hires/${r.text.match(/hires\/([0-9a-f-]+)\/apply/)[1]}/apply`, hd);
  assert.equal(r.status, 302);
  nov = store.linesOf(NOV);
  const dana = nov.find((l) => l.national_id === '1000000011');
  assert.equal(dana.days, 16); assert.equal(dana.prorate_ins, 1); assert.equal(dana.sheet, 'الدور'); assert.equal(dana.ins_rate, 0.1);
  assert.equal(dana.name_en, 'Dana Omar Alshammari');
  assert.equal(nov.filter((l) => l.sheet === 'الدور').sort((a, b) => b.sort - a.sort)[0].national_id, '1000000011'); // في آخر ورقة الدور
  assert.ok(!nov.some((l) => l.national_id === '1000000012'));

  // كشف العمل الإضافي: العناوين في الصف الرابع، عمود M فقط، مقرب لأقرب ريال، والأسماء مختلفة قليلاً
  const otRows = [['', '', '', 'بيان كشف ساعات العمل الاضافية'], [], [],
    ['م', 'الاسم', 'الراتب', 'الإجمالي', 'قيمة الساعة', '', '', '', 'عدد الساعات', 'عدد الدقائق', '', '', 'قيمة العمل الاضافى '],
    [1, 'امل فهد العنزى', 4950, 6343, 39.6, '', '', '', 3, 0, '', '', 118.5],
    [2, 'ريم الحربي', 4000, 5250, 32.8, '', '', '', 2, 0, '', '', 72.49],
    [3, 'اسم غير موجود هنا', 4000, 5250, 32.8, '', '', '', 2, 0, '', '', 50],
    ['الإجمالي', '', '', '', '', '', '', '', '', '', '', '', 240.99]];
  const owb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(owb, XLSX.utils.aoa_to_sheet(otRows), 'Sheet1');
  store.putLine(NOV, '1000000003', { ot: 999 }); // يُمسح عند تطبيق الكشف
  r = await req('GET', `/admin/statements/payroll?period=${NOV}`);
  r = await req('POST', '/admin/statements/payroll/ot', form({ period: NOV }, [{ field: 'files', name: 'بيان كشف ساعات العمل الاضافية لشهر نوفمبر.xlsx', data: XLSX.write(owb, { type: 'buffer', bookType: 'xlsx' }) }]));
  assert.equal(r.status, 302);
  r = await req('GET', r.location);
  assert.ok(/لم أجدها/.test(r.text), String(/لم أجدها/));
  const od = formDefaults(r.text);
  assert.equal(od.emp_0, '1000000008'); assert.equal(od.emp_1, '1000000006'); assert.equal(od.emp_2, '');
  r = await req('POST', `/admin/statements/payroll/ot/${r.text.match(/ot\/([0-9a-f-]+)\/apply/)[1]}/apply`, od);
  nov = store.linesOf(NOV);
  assert.equal(nov.find((l) => l.national_id === '1000000008').ot, 119);
  assert.equal(nov.find((l) => l.national_id === '1000000006').ot, 72);
  assert.equal(nov.find((l) => l.national_id === '1000000003').ot, 0);

  // مدخلات الشهر: حسم لمرة واحدة لموظفة
  r = await req('GET', `/admin/statements/payroll?period=${NOV}`);
  const rd = formDefaults(r.text);
  const runFields = Object.fromEntries(Object.entries(rd).filter(([k]) => /_\d{10}$/.test(k)));
  r = await req('POST', '/admin/statements/payroll/run/save', { period: NOV, ...runFields, extra_1000000007: '100' });
  assert.equal(r.status, 302);
  const lama = store.runView(NOV).find((l) => l.national_id === '1000000007');
  assert.equal(lama.extra_deduct, 100); assert.equal(lama.calc.part, 100);
  assert.equal(lama.calc.bank.I, 549);

  // إنشاء الملفات والتحقق منها
  r = await req('POST', '/admin/statements/payroll/build', { period: NOV });
  assert.equal(r.status, 302);
  r = await req('GET', `/admin/statements/payroll?period=${NOV}`);
  assert.ok(/مسير الرواتب لشهر نوفمبر\.xlsx/.test(r.text), String(/مسير الرواتب لشهر نوفمبر\.xlsx/));
  assert.ok(/يساوي إجمالي الرواتب/.test(r.text), String(/يساوي إجمالي الرواتب/));
  const ids = [...r.text.matchAll(/\/admin\/statements\/payroll\/out\/([0-9a-f-]+)/g)].map((m) => m[1]);
  assert.equal(ids.length, 3);
  const files = {};
  for (const id of ids) { const d = await req('GET', `/admin/statements/payroll/out/${id}`); assert.equal(d.status, 200); files[q.get('SELECT name FROM statement_outputs WHERE id = ?', id).name] = d.buf; }
  const ms = XLSX.read(files['مسير الرواتب لشهر نوفمبر.xlsx'], { cellFormula: true, cellStyles: true }).Sheets['الدور '];
  const rowOfName = (n) => { for (let i = 7; i < 200; i++) if (ms['C' + i]?.v === n) return i; return -1; };
  const danaRow = rowOfName('دانة عمر الشمري');
  assert.equal(ms[`G${danaRow}`].v, 16); assert.equal(ms[`I${danaRow}`].f, `H${danaRow}*15%`); assert.equal(ms[`O${danaRow}`].f, `(H${danaRow}+I${danaRow})*10%`);
  const reemRow = rowOfName('ريم محمد الحربي');
  assert.equal(ms[`C${reemRow}`].s?.fgColor?.rgb?.slice(-6), 'FFFF00'); assert.equal(ms[`L${reemRow}`].v, 72);
  const bank = XLSX.utils.sheet_to_json(XLSX.read(files['ملف البنك نوفمبر.xlsx']).Sheets['ورقة1'], { header: 1 });
  assert.equal(bank.length, nov.length);
  bank.forEach((x) => { assert.equal(x.length, 10); assert.equal(x[0], x[5] + x[6] + x[7] - x[8]); });
  assert.equal(bank[bank.length - 1][9], 1000000011); // الجديدة في آخر ملف البنك
  const danaBank = bank.find((x) => x[9] === 1000000011);
  assert.deepEqual(danaBank.slice(5, 9), [4410, 662, 650, 4410 + 662 + 650 - danaBank[0]]);
  const by = XLSX.read(files['بيان رواتب الموظفات (نوفمبر).xlsx']).Sheets['ورقة1'];
  const bRows = Object.keys(by).filter((k) => /^B\d+$/.test(k)).map((k) => Number(k.slice(1))).sort((a, b) => a - b);
  const grandAt = bRows.find((i) => by[`B${i}`].v === 'إجمالي الرواتب');
  const lastTotalAt = bRows.filter((i) => by[`B${i}`].v === 'الإجمالي').pop();
  assert.equal(by[`D${grandAt}`].v, bank.reduce((t, x) => t + x[0], 0));
  assert.equal(by[`D${lastTotalAt}`].v, by[`D${grandAt}`].v);
  const secTotals = bRows.filter((i) => i < grandAt && by[`B${i}`].v === 'الإجمالي').reduce((t, i) => t + by[`D${i}`].v, 0);
  assert.equal(secTotals, by[`D${grandAt}`].v);

  // الحفظ في سطح المكتب (المؤقت)
  r = await req('POST', '/admin/statements/payroll/save-desktop', { period: NOV });
  assert.equal(r.status, 302);
  const novDir = path.join(process.env.MONTHLY_DIR, '2026', '11نوفمبر', 'رواتب نوفمبر');
  for (const n of ['مسير الرواتب لشهر نوفمبر.xlsx', 'ملف البنك نوفمبر.xlsx', 'بيان رواتب الموظفات (نوفمبر).xlsx']) assert.ok(fs.existsSync(path.join(novDir, n)), n);

  // ديسمبر: تخرج من انتهى عقدها في نوفمبر، وتبقى الجديدة بثلاثين يوماً
  r = await req('POST', '/admin/statements/payroll/run/create', { period: '2026-12' });
  const dec = store.linesOf('2026-12');
  assert.ok(!dec.some((l) => l.national_id === '1000000006'));
  const danaDec = dec.find((l) => l.national_id === '1000000011');
  assert.equal(danaDec.days, 30); assert.equal(danaDec.prorate_ins, 0);
  assert.equal(dec.find((l) => l.national_id === '1000000007').extra_deduct, 0); // الحسم لمرة لا ينتقل
  assert.equal(dec.find((l) => l.national_id === '1000000001').part_deduct, 12); // الدوام الجزئي يتكرر
  assert.equal(dec.find((l) => l.national_id === '1000000008').ot, 0);
});
