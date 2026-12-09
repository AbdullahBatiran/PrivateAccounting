process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// بيان تأمينات الموظفات: قراءة الفاتورة التفصيلية (بيانات وهمية)، مطابقة الأسماء مع بيان الشهر السابق، الإجمالي = مستحقات الشهر، والملف
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-ins-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const gosi = await import('../src/statements/insurance/gosi.js');
const emp = await import('../src/statements/employees.js');
const { RichBook } = await import('../src/xlsxRich.js');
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
function form(fields, files) {
  const fd = new FormData();
  fd.append('_csrf', csrf);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files) fd.append(f.field, new Blob([f.data]), f.name);
  return fd;
}

// ---------- بيانات وهمية ----------
const RIYAL = '';
// [الاسم في التأمينات، رقم الهوية، المبلغ الإجمالي]
const SUBS = [
  ['سلمى خالد بن محمد العتيبي', '1000000001', 1200.5], // إدارة
  ['هند سعد عبدالله القحطاني', '1000000002', 950], // جلسات المقر
  ['ريم فهد ناصر الدوسري', '1000000003', 800.25], // نشاط
  ['نورة علي بن حسن الزهراني', '1000000004', 700], // جلسات الدور (جدة)
  ['لمياء سالم بن عيد الحربي', '1000000005', 989], // دار (الرياض)
  ['أمل محمد سعيد الغامدي', '1000000006', 1081], // دار (تبوك)
  ['سارة يوسف بن احمد الشهري', '1000000007', 865.38], // دار (جدة)
  ['منى عبدالرحمن صالح المطيري', '1000000008', 157.93], // جديدة (مدينتها من بيان الرواتب: حائل)
  ['وفاء حمد بن مبارك السبيعي', '1000000009', 500], // جديدة بدون مدينة
];
// تسويات مدينة: واحدة لموظفة لها اشتراك، وواحدة لموظفة بدون اشتراك شهري
const ADJS = [
  ['منى عبدالرحمن صالح المطيري', '1000000008', 735.6, 14.42, '05 Dec 2025', '31 Dec 2025'],
  ['دانة ماجد بن راشد العنزي', '1000000010', 120.4, 2.36, '20 Nov 2025', '30 Nov 2025'],
];
const SUBS_TOTAL = Math.round(SUBS.reduce((s, x) => s + x[2], 0) * 100) / 100;
const ADJ_TOTAL = Math.round(ADJS.reduce((s, x) => s + x[2], 0) * 100) / 100;
const TARGET = Math.round((SUBS_TOTAL + ADJ_TOTAL) * 100) / 100;

function setCell(ws, ref, v) { ws[ref] = typeof v === 'number' ? { t: 'n', v } : { t: 's', v }; }
function gosiInvoice() {
  const wb = XLSX.utils.book_new();
  const sum = {};
  setCell(sum, 'I1', 'أكتوبر 2026'); setCell(sum, 'L1', 'الفاتورة التفصيلية لـ');
  setCell(sum, 'A17', ' نوفمبر 2026'); setCell(sum, 'B17', '17'); setCell(sum, 'C17', 'الموعد النهائي للسداد:');
  setCell(sum, 'A24', 1000); setCell(sum, 'E24', `مبلغ الفاتورة السابقة ${RIYAL} `);
  setCell(sum, 'A26', 0); setCell(sum, 'E26', `غرامات تأخير السداد ${RIYAL} `);
  setCell(sum, 'A28', TARGET); setCell(sum, 'E28', `مستحقات الشهر الحالي ${RIYAL} `);
  setCell(sum, 'A30', 1000); setCell(sum, 'E30', 'الرصيد الدائن لهذا الشهر (ر.س)');
  setCell(sum, 'A32', TARGET); setCell(sum, 'E32', 'مبلغ الفاتورة (ر.س)');
  sum['!ref'] = 'A1:P35';
  XLSX.utils.book_append_sheet(wb, sum, 'ملخص الفاتورة');

  const s = {};
  setCell(s, 'P1', 'أكتوبر 2026'); setCell(s, 'AA1', 'الفاتورة التفصيلية لـ');
  setCell(s, 'A19', SUBS_TOTAL); setCell(s, 'D19', `الإجمالي ${RIYAL} : `);
  setCell(s, 'A21', `المبلغ الإجمالي ${RIYAL} `); setCell(s, 'B21', `تفصيل الاشتراكات ${RIYAL} `); setCell(s, 'Q21', 'الأجر الخاضع للاشتراك (ر.س)');
  setCell(s, 'S21', 'معدل الحساب'); setCell(s, 'T21', 'وحدة الاشتراك'); setCell(s, 'V21', 'الجنسية'); setCell(s, 'X21', 'رقم الهوية'); setCell(s, 'Z21', 'اسم المشترك');
  setCell(s, 'B23', 'حصة صاحب العمل'); setCell(s, 'K23', 'حصة المشترك');
  SUBS.forEach(([name, id, total], i) => {
    const r = 29 + i * 4;
    setCell(s, `A${r}`, total); setCell(s, `C${r}`, Math.round(total * 9.3) / 100); setCell(s, `Q${r}`, 4600); setCell(s, `S${r}`, 'الشهر/4,600.00');
    setCell(s, `T${r}`, ' الشهر 1 '); setCell(s, `V${r}`, 'السعودية '); setCell(s, `X${r}`, id); setCell(s, `Z${r}`, name);
  });
  setCell(s, `L${29 + SUBS.length * 4}`, ' ');
  s['!ref'] = `A1:AD${32 + SUBS.length * 4}`;
  XLSX.utils.book_append_sheet(wb, s, 'الاشتراكات');

  const t = {};
  setCell(t, 'C1', 'أكتوبر 2026'); setCell(t, 'D1', 'الفاتورة التفصيلية لـ'); setCell(t, 'B17', 'التسويات المدينة');
  setCell(t, 'A24', ADJ_TOTAL); setCell(t, 'D24', 'المبلغ الإجمالي (ر.س):');
  setCell(t, 'B26', 'المبلغ الإجمالي (ر.س)'); setCell(t, 'C26', 'غرامات التأخير (ر.س)'); setCell(t, 'D26', 'تفاصيل التسويات (ر.س)');
  setCell(t, 'N26', 'أجر التسوية الخاضع للاشتراك (ر.س)'); setCell(t, 'R26', 'الفترة'); setCell(t, 'T26', 'تاريخ التسوية'); setCell(t, 'U26', 'تفاصيل الاشتراك');
  setCell(t, 'R30', 'إلى'); setCell(t, 'S30', 'من');
  ADJS.forEach(([name, id, total, fine, from, to], i) => {
    const r = 33 + i * 6;
    setCell(t, `B${r}`, total); setCell(t, `C${r}`, fine); setCell(t, `R${r}`, to); setCell(t, `S${r}`, from); setCell(t, `T${r}`, '20 Jan 2026'); setCell(t, `U${r}`, name);
    setCell(t, `U${r + 1}`, '   '); setCell(t, `U${r + 2}`, `(${id}: الهوية الوطنية)`); setCell(t, `U${r + 3}`, '(السعودية )');
  });
  t['!ref'] = 'A1:X60';
  XLSX.utils.book_append_sheet(wb, t, 'التسويات المدينة');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// بيان سابق (أسماء مختصرة بدون أرقام هوية) بنفس شكل بيان المشرفة
function statement(title, sections) {
  const wb = new RichBook();
  const sh = wb.sheet('ورقة1', { rtl: true });
  sh.merge('B2:D3', title);
  let r = 5; let no = 0; let first = true;
  for (const [label, rows, city] of sections) {
    sh.cell(`B${r}`, label); if (city && label.includes('جلسات')) sh.cell(`E${r}`, 'المدينة'); r++;
    if (first) { sh.cell(`B${r}`, 'م').cell(`C${r}`, 'الإسم').cell(`D${r}`, 'الراتب '); r++; first = false; }
    const a = r;
    for (const [name, amt, c] of rows) { sh.cell(`B${r}`, ++no).cell(`C${r}`, name).cell(`D${r}`, amt); if (c) sh.cell(`E${r}`, c); r++; }
    sh.cell(`B${r}`, 'الإجمالي').cell(`D${r}`, { f: `SUM(D${a}:D${Math.max(a, r - 1)})` }); r++;
  }
  sh.cell(`B${r}`, 'إجمالي الرواتب');
  return wb.build();
}
const prevStatement = () => statement('بيان بمبالغ تأمينات موظفات جمعية حماية الأسرة الأهلية عن شهر أكتوبر 2026 م', [
  ['قسم الإدارة', [['سلمى العتيبي', 1200.5]]],
  ['قسم جلسات الحالات (للمقر الرئيسي)', [['هند القحطاني', 950]]],
  ['قسم النشاط', [['ريم الدوسري', 800.25]]],
  ['قسم جلسات الحالات (لدور الإيواء)', [['نوره الزهراني', 700, 'جده']], true],
  ['قسم موظفات دور الايواء', [['سارة الشهري', 865.38, 'جدة'], ['أمل الغامدي', 1081, 'تبوك'], ['لمياء الحربي', 989, 'الرياض'], ['هيا المالكي', 989, 'عرعر']], true],
]);
const salaryStatement = () => statement('بيان بمبالغ رواتب موظفات جمعية حماية الأسرة الأهلية عن شهر نوفمبر 2026 م', [
  ['قسم الإدارة', [['سلمى العتيبي', 9000]]],
  ['قسم جلسات الحالات (للمقر الرئيسي)', [['هند القحطاني', 7000]]],
  ['قسم النشاط', [['ريم الدوسري', 6000]]],
  ['قسم جلسات الحالات (لدور الايواء)', [['نوره الزهراني', 6500, 'جدة']], true],
  ['قسم موظفات دور الايواء', [['سارة الشهري', 5000, 'جدة'], ['أمل الغامدي', 5000, 'تبوك'], ['لمياء الحربي', 5000, 'الرياض'], ['منى المطيري', 4800, 'حائل'], ['جود الشمري', 4000, 'سكاكا']], true],
]);

test('قراءة الفاتورة التفصيلية: الاشتراكات كل 4 صفوف، التسويات كل 6، ومستحقات الشهر', () => {
  const p = gosi.parseGosiInvoice(gosiInvoice());
  assert.equal(p.invoicePeriod, '2026-10');
  assert.equal(p.dueText, '17 نوفمبر 2026');
  assert.equal(p.target, TARGET);
  assert.equal(p.subs.length, SUBS.length);
  assert.equal(p.subsTotal, SUBS_TOTAL);
  assert.equal(p.subsSheetTotal, SUBS_TOTAL);
  assert.deepEqual(p.subs[0], { nid: '1000000001', name: 'سلمى خالد بن محمد العتيبي', total: 1200.5, row: 29, nationality: 'السعودية', wage: 4600, rate: 'الشهر/4,600.00', unit: 'الشهر 1' });
  assert.equal(p.adjs.length, 2);
  assert.deepEqual(p.adjs[0], { nid: '1000000008', name: 'منى عبدالرحمن صالح المطيري', total: 735.6, fine: 14.42, row: 33, from: '2025-12-05', to: '2025-12-31', date: '2026-01-20' });
  assert.equal(p.adjsTotal, ADJ_TOTAL);
  assert.deepEqual(p.warnings, []);
  assert.equal(gosi.normHeader(`المبلغ الإجمالي ${RIYAL}  (ر.س)`), 'المبلغ الإجمالي');
  // مطابقة الأسماء: المختصر مع الكامل، والتوحيد (ة/ه، أ/ا)
  assert.equal(gosi.nameScore('نوره الزهراني', 'نورة علي بن حسن الزهراني'), 1);
  assert.equal(gosi.nameScore('آمنة ردة سليمان الحربي', 'امنه رده سلمان الحربي'), 1);
  assert.ok(gosi.nameScore('سارة الشهري', 'سارة يوسف القحطاني') < 0.75);
  assert.ok(gosi.nameScore('سارة', 'سارة يوسف القحطاني') < 0.75); // اسم واحد لا يكفي
});

test('صفحة بيان التأمينات: رفع، معاينة، الجديدات والمحذوفات، المطابقة، والملف', async () => {
  // البيان السابق في مجلد رواتب أكتوبر، وبيان الرواتب في مجلد نوفمبر
  const oct = path.join(process.env.MONTHLY_DIR, '2026', '10أكتوبر', 'رواتب أكتوبر');
  const nov = path.join(process.env.MONTHLY_DIR, '2026', '11نوفمبر', 'رواتب نوفمبر');
  fs.mkdirSync(oct, { recursive: true }); fs.mkdirSync(nov, { recursive: true });
  fs.writeFileSync(path.join(oct, 'بيان تأمينات الموظفات أكتوبر.xlsx'), prevStatement());
  fs.writeFileSync(path.join(nov, 'بيان رواتب الموظفات (نوفمبر).xlsx'), salaryStatement());

  await req('GET', '/setup');
  let r = await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);
  r = await req('GET', '/admin/statements/insurance?period=2026-11');
  assert.equal(r.status, 200);
  assert.match(r.text, /رفع الفاتورة/);

  // الرفع من صفحة ديسمبر: شهر البيان تلقائياً = شهر الفاتورة + 1 = نوفمبر
  r = await req('GET', '/admin/statements/insurance?period=2026-12');
  r = await req('POST', '/admin/statements/insurance/upload', form({ period: '2026-12', target: 'auto' }, [{ field: 'file', data: gosiInvoice(), name: 'الفاتورة التفصيلية.xlsx' }]));
  assert.equal(r.status, 302);
  assert.match(decodeURIComponent(r.location), /period=2026-11/);
  r = await req('GET', '/admin/statements/insurance?period=2026-11');
  assert.equal(r.status, 200);
  assert.match(r.text, /مطابق بالهللة/);
  assert.match(r.text, /17 نوفمبر 2026/);
  // الجديدات: منى (مدينتها من بيان الرواتب)، وفاء (بدون مدينة)، دانة (تسوية فقط)
  assert.match(r.text, /أسماء جديدة \(في الفاتورة وغير موجودة في بيان الشهر السابق\) — 3/);
  // المحذوفة: هيا (في البيان السابق وليست في الفاتورة)
  assert.match(r.text, /غير موجودة في الفاتورة \(تُحذف من البيان\) — 1/);
  assert.match(r.text, /هيا المالكي/);
  // المستبعدة: جود (في بيان الرواتب وليست في التأمينات)
  assert.match(r.text, /مستبعدة من بيان التأمينات\) — 1/);
  assert.match(r.text, /جود الشمري/);

  // سجل الموظفات تعبّأ من المطابقة: رقم الهوية ← الاسم المختصر والقسم والمدينة
  const e4 = emp.employeeById('1000000004');
  assert.equal(e4.gosi_name, 'نورة علي بن حسن الزهراني');
  assert.equal(e4.name_ar, 'نوره الزهراني');
  assert.equal(e4.section, 'shelter_cases');
  assert.equal(e4.city, 'جدة');

  // تحديد مدينة الجديدة غير المعروفة
  r = await req('POST', '/admin/statements/insurance/city', { period: '2026-11', nid: '1000000009', city: 'نجران', section: 'shelter' });
  assert.equal(r.status, 302);
  assert.equal(emp.employeeById('1000000009').city, 'نجران');
  // تغيير قسم موظفة لهذا الشهر فقط
  r = await req('GET', '/admin/statements/insurance?period=2026-11');
  r = await req('POST', '/admin/statements/insurance/placement', { period: '2026-11', nid: '1000000003', section: 'hq_cases' });
  assert.equal(r.status, 302);
  assert.equal(emp.placementFor('1000000003', '2026-11').section, 'hq_cases');

  // الملف
  r = await req('GET', '/admin/statements/insurance/excel?period=2026-11');
  assert.equal(r.status, 200);
  const wb = XLSX.read(r.buf, { type: 'buffer', cellFormula: true });
  assert.deepEqual(wb.SheetNames, ['ورقة1']);
  const ws = wb.Sheets['ورقة1'];
  const at = (ref) => ws[ref];
  const v = (ref) => ws[ref]?.v;
  const rowOf = (ref) => Number(ref.replace(/\D/g, ''));
  // أول صف فيه النص (الأعلى)
  const find = (txt) => Object.keys(ws).filter((k) => !k.startsWith('!') && ws[k]?.v === txt).sort((a, b) => rowOf(a) - rowOf(b))[0] || null;
  assert.equal(at('B2').v, 'بيان بمبالغ تأمينات موظفات جمعية حماية الأسرة الخيرية عن شهر نوفمبر 2026 م');
  assert.ok(ws['!merges'].some((m) => XLSX.utils.encode_range(m) === 'B2:D3'));
  assert.equal(at('B5').v, 'قسم الإدارة');
  assert.deepEqual([at('B6').v, at('C6').v, at('D6').v], ['م', 'الإسم', 'الراتب ']);
  // الأسماء بكتابة التأمينات، والترقيم من 1 متصل
  const grand = rowOf(find('إجمالي الرواتب'));
  const dataNos = []; const nums = [];
  for (let i = 5; i < grand + 40; i++) if (typeof v(`B${i}`) === 'number') { nums.push(v(`B${i}`)); if (i < grand) dataNos.push(v(`B${i}`)); }
  assert.deepEqual(dataNos, dataNos.map((_, i) => i + 1));
  assert.equal(dataNos.length, SUBS.length + 1); // + دانة (تسوية فقط)
  assert.ok(nums.length > dataNos.length); // جدول المدن مرقم أيضاً
  // التسوية مع اشتراك: معادلة ظاهرة + تعليق
  const mona = find('منى عبدالرحمن صالح المطيري');
  const monaD = `D${rowOf(mona)}`;
  assert.equal(at(monaD).f, '157.93+735.6');
  assert.match(at(monaD).c[0].t, /اشتراك الشهر: 157\.93 \/ \+ تسوية التحاق بأثر رجعي عن الفترة من 05\/12\/2025 إلى 31\/12\/2025 \(منها غرامة تأخير 14\.42\): 735\.60/);
  assert.equal(at(`E${rowOf(mona)}`).v, 'حائل'); // من بيان الرواتب
  // تسوية بدون اشتراك شهري: قيمة + تعليق
  const dana = find('دانة ماجد بن راشد العنزي');
  assert.equal(at(`D${rowOf(dana)}`).v, 120.4);
  assert.equal(at(`D${rowOf(dana)}`).f, undefined);
  assert.match(at(`D${rowOf(dana)}`).c[0].t, /لا يوجد اشتراك شهري في هذه الفاتورة/);
  assert.equal(at(`E${rowOf(dana)}`).v, '؟'); // مدينة غير معروفة
  // الجديدات في آخر قسم الدور، بعد الموجودات سابقاً
  const shelterHdr = rowOf(find('قسم موظفات دور الايواء'));
  assert.equal(at(`D${shelterHdr}`).v, 0); assert.equal(at(`E${shelterHdr}`).v, '-');
  assert.equal(at(`C${shelterHdr + 1}`).v, 'سارة يوسف بن احمد الشهري');
  assert.ok(rowOf(mona) > rowOf(find('لمياء سالم بن عيد الحربي')));
  // القسم المتغير هذا الشهر: ريم في جلسات المقر
  const hq = rowOf(find('قسم جلسات الحالات (للمقر الرئيسي)'));
  const reem = rowOf(find('ريم فهد ناصر الدوسري'));
  assert.ok(reem > hq && reem < rowOf(find('قسم النشاط')));
  // إجمالي الدور يبدأ من صف عنوان القسم، والإجمالي العام = مجموع إجماليات الأقسام = المستحقات
  let shelterTotal = shelterHdr + 1; while (v(`B${shelterTotal}`) !== 'الإجمالي') shelterTotal++;
  assert.match(at(`D${shelterTotal}`).f, new RegExp(`^SUM\\(D${shelterHdr}:D\\d+\\)$`));
  assert.equal(at(`D${grand}`).v, TARGET);
  assert.equal(at(`D${grand}`).f.split('+').length, 5);
  // جدول المدن: الترتيب الثابت، SUMIF على قسمي الدور، ثم الأقسام، والإجمالي = الإجمالي العام
  const title = rowOf(find('إجمالي التأمينات حسب المدينة'));
  assert.equal(title, grand + 2);
  const cityNames = []; let k = title + 2;
  while (at(`C${k}`) && at(`B${k}`)?.v !== 'الإجمالي') { cityNames.push(at(`C${k}`).v); k++; }
  assert.deepEqual(cityNames, ['جدة', 'الرياض', 'تبوك', 'حائل', 'نجران', '؟', 'قسم الإدارة', 'قسم النشاط', 'قسم المساعدات']);
  assert.match(at(`D${title + 2}`).f, /^SUMIF\(\$E\$\d+:\$E\$\d+,C\d+,\$D\$\d+:\$D\$\d+\)$/);
  assert.equal(at(`D${title + 2}`).v, 700 + 865.38); // جلسات الدور في جدة مع موظفات دار جدة
  assert.equal(at(`D${k}`).v, TARGET);
  assert.equal(at(`D${k}`).f, `SUM(D${title + 2}:D${k - 1})`);

  // الحفظ في مجلد رواتب نوفمبر (المؤقت)
  r = await req('GET', '/admin/statements/insurance?period=2026-11');
  process.env.XLSX_BRAND = '1'; // يُحفظ بترويسة الجمعية، ويُقرأ الشهر التالي كما هو
  r = await req('POST', '/admin/statements/insurance/save', { period: '2026-11' });
  process.env.XLSX_BRAND = '0';
  assert.equal(r.status, 302);
  assert.ok(fs.existsSync(path.join(nov, 'بيان تأمينات الموظفات نوفمبر.xlsx')));

  // الشهر التالي: بيان نوفمبر المحفوظ هو القالب، والأسماء تطابق تماماً
  const inv2 = gosi.parseGosiInvoice(gosiInvoice());
  assert.equal(inv2.subs.length, SUBS.length);
  const next = gosi.parseStatement(fs.readFileSync(path.join(nov, 'بيان تأمينات الموظفات نوفمبر.xlsx')));
  assert.equal(next.order.length, SUBS.length + 1);
  assert.equal(next.sections.hq_cases.length, 2);
  assert.equal(next.sections.shelter.at(-1).city, '');
});

test('ربط اسم بالبيان السابق يدوياً', async () => {
  // هيا المالكي (البيان السابق) هي وفاء في الفاتورة بكتابة مختلفة — المشرفة تربطهما
  let r = await req('GET', '/admin/statements/insurance?period=2026-11');
  r = await req('POST', '/admin/statements/insurance/link', { period: '2026-11', prev_name: 'هيا المالكي', nid: '1000000009' });
  assert.equal(r.status, 302);
  r = await req('GET', '/admin/statements/insurance?period=2026-11');
  assert.match(r.text, /غير موجودة في الفاتورة \(تُحذف من البيان\) — 0/);
  assert.match(r.text, /أسماء جديدة \(في الفاتورة وغير موجودة في بيان الشهر السابق\) — 2/);
});
