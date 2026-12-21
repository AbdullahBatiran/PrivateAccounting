// قراءة ملفات الرواتب (المسير، ملف البنك، بيان الرواتب، كشف العمل الإضافي، ملف بيانات الموظفات الجديدات) — قراءة فقط
import XLSX from 'xlsx';
import { SECTIONS, normCity, roundHalfUp, r2 } from '../common.js';
import { SHEET_JAM, SHEET_DOR, SANED_RATE } from './calc.js';
import { normAr, simAr, simArEn, assign } from './match.js';

// يقبل ملف Excel (Buffer) أو مصنفاً جاهزاً (من ملف Word أو PDF عبر docTables.readTables)
const read = (x) => (x?.SheetNames ? x : XLSX.read(x, { type: 'buffer', cellFormula: true, cellStyles: true, cellDates: false }));
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const cellAt = (ws, r, c) => ws[XLSX.utils.encode_cell({ r, c })];
const val = (ws, r, c) => cellAt(ws, r, c)?.v;
const numv = (v) => (typeof v === 'number' ? v : Number.isFinite(Number(String(v ?? '').replace(/,/g, ''))) && String(v ?? '').trim() !== '' ? Number(String(v).replace(/,/g, '')) : null);
const isYellow = (c) => /^(FF)?FFFF00$/i.test(String(c?.s?.fgColor?.rgb || '')) && c?.s?.patternType === 'solid';

export const BANK_CODES = { 10: 'NCBK', 80: 'RJHI', 15: 'ALBI', 45: 'SABB', 20: 'RIBL', 5: 'INMA', 60: 'BJAZ', 55: 'BSFR', 30: 'ARNB' };
/** رمز البنك من الآيبان (خانتا البنك بعد رقم التحقق) */
export function bankFromIban(iban) {
  const m = String(iban || '').match(/^SA\d{2}(\d{2})/);
  return m ? BANK_CODES[Number(m[1])] || '' : '';
}
/** رمز البنك من اسمه بالعربي */
export function bankFromName(name) {
  const s = normAr(name);
  if (/اهلي|الاهلي|SNB|NCB/i.test(s)) return 'NCBK';
  if (/راجحي/.test(s)) return 'RJHI';
  if (/بلاد/.test(s)) return 'ALBI';
  if (/ساب|الاول|SABB/i.test(s)) return 'SABB';
  if (/رياض/.test(s)) return 'RIBL';
  if (/انماء/.test(s)) return 'INMA';
  if (/جزيره/.test(s)) return 'BJAZ';
  if (/عربي/.test(s)) return 'ARNB';
  return '';
}
export const normIban = (s) => String(s ?? '').replace(/\s+/g, '').toUpperCase();
export const ibanOk = (s) => /^SA\d{22}$/.test(normIban(s));
export const nameEnClean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** عمود أول عنوان يطابق النمط في صفي العناوين (بعد عمود from) */
function findCol(ws, rows, re, from = 0, to = 60) {
  for (let c = from; c <= to; c++) for (const r of rows) { const v = val(ws, r, c); if (typeof v === 'string' && re.test(clean(v))) return c; }
  return -1;
}

/** رقم من معادلة مثل =650/30*F7 أو مرجع خلية مثل =AM7/30*G7 أو =S18/30*F18 */
function contractual(ws, cell, r, daysVal, valuesOnly = false) {
  if (!cell) return 0;
  const f = String(cell.f || '');
  let m = f.match(/^\+?(\d+(?:\.\d+)?)\/30\*/);
  if (m) return Number(m[1]);
  m = f.match(/^\+?([A-Z]+)(\d+)\/30\*/);
  if (m) { const ref = ws[`${m[1]}${m[2]}`]; return numv(ref?.v) ?? 0; }
  const v = numv(cell.v) ?? 0;
  // من Word أو PDF لا توجد معادلات: القيمة المكتوبة محسوبة بالأيام
  if ((f || valuesOnly) && daysVal && daysVal < 30) {
    const x = (v * 30) / daysVal;
    // القيمة المعروضة مقربة لهللتين، فالعقد الأصلي (عادةً بالريال أو نصفه) يُسترجع إن كان ضمن خطأ التقريب
    const snap = Math.round(x * 2) / 2;
    return Math.abs(x - snap) <= (0.005 * 30) / daysVal + 1e-9 ? snap : r2(x);
  }
  return v;
}

/**
 * يقرأ ملف المسير: ورقتا "الجمعية " و"الدور " (الأسماء قد تنتهي بمسافة).
 * يُرجع [{ sheet, sort, name_ar, job, basic, days, housing, transport, nature, ot, part, ins, saned, net, ins_rate, ins_override, saned_override, yellow }]
 */
export function parseMsir(buf) {
  const wb = read(buf);
  const out = [];
  for (const sheetName of wb.SheetNames) {
    const key = clean(sheetName);
    const sheet = key.includes('الجمعية') ? SHEET_JAM : key.includes('الدور') ? SHEET_DOR : null;
    if (!sheet) continue;
    const ws = wb.Sheets[sheetName];
    if (!ws['!ref']) continue;
    const range = XLSX.utils.decode_range(ws['!ref']);
    // صفا العناوين: الصف الذي فيه "الراتب الأساسي" والذي بعده
    let hr = -1;
    for (let r = 0; r <= Math.min(range.e.r, 15) && hr < 0; r++) if (findCol(ws, [r], /الراتب الأساسي/) >= 0) hr = r;
    if (hr < 0) continue;
    const H = [hr, hr + 1];
    const col = {
      no: findCol(ws, [hr + 1], /^ر\s*ق\s*ـ*\s*م$|^رقـم$|رقم/),
      name: findCol(ws, H, /الا?ـ?سـ?م|الإسـم|الاسم/),
      job: findCol(ws, H, /الوظيفة/),
      basic: findCol(ws, H, /الراتب الأساسي/),
      days: findCol(ws, H, /مدة الأيام/),
    };
    const after = col.days + 1;
    col.basicE = findCol(ws, [hr + 1], /^أساسي$/, after);
    col.housing = findCol(ws, [hr + 1], /بدل سكن/, after);
    col.transport = findCol(ws, [hr + 1], /مواصلات/, after);
    col.nature = findCol(ws, [hr + 1], /طبيعة عمل/, after);
    col.ot = findCol(ws, [hr + 1], /خارج دوام/, after);
    col.total = findCol(ws, [hr + 1], /مجم/, after);
    col.part = findCol(ws, [hr + 1], /دوام جزئي/, after);
    col.ins = findCol(ws, [hr + 1], /تأمينات/, after);
    col.saned = findCol(ws, [hr + 1], /ساند/, after);
    col.dedTotal = findCol(ws, [hr + 1], /^إجمالي$/, col.saned + 1);
    col.net = col.dedTotal + 1;
    if (col.name < 0 || col.basic < 0) continue;
    let sort = 0;
    for (let r = hr + 2; r <= range.e.r; r++) {
      const name = clean(val(ws, r, col.name));
      const label = clean(val(ws, r, col.no >= 0 ? col.no : col.name - 1));
      if (/الإجمالي|الاجمالي/.test(label) || /الإجمالي|الاجمالي/.test(name)) break;
      const basic = numv(val(ws, r, col.basic));
      if (!name || basic == null) continue;
      const days = numv(val(ws, r, col.days)) ?? 30;
      const hc = cellAt(ws, r, col.housing);
      let housing;
      if (/\*\s*15%/.test(String(hc?.f || ''))) housing = r2(basic * 0.15);
      else housing = contractual(ws, hc, r, days, wb.valuesOnly);
      const transport = contractual(ws, cellAt(ws, r, col.transport), r, days, wb.valuesOnly);
      const insCell = cellAt(ws, r, col.ins); const sanedCell = cellAt(ws, r, col.saned);
      const ins = numv(insCell?.v) ?? 0; const saned = numv(sanedCell?.v) ?? 0;
      // نسبة التأمينات: من المعادلة إن وُجدت، وإلا بالمقارنة مع أجر الاشتراك
      const wage = basic + roundHalfUp(housing);
      const fm = String(insCell?.f || '').match(/\*\s*(\d+(?:\.\d+)?)%/);
      let ins_rate = fm ? Number(fm[1]) / 100 : null; let ins_override = null;
      if (ins_rate == null) {
        const near = (x, y) => Math.abs(x - y) < 0.011;
        // النسبة بخطوات 0.05% (مثل 9% أو 9.5% أو 10%) إن طابقت أجر الاشتراك
        const fits = (rr) => rr > 0 && (near(ins, r2(wage * rr)) || near(ins, (basic + housing) * rr) || (days < 30 && near(ins, r2(((basic + housing) * days) / 30 * rr))));
        const guess = wage ? Math.round((ins / wage) * 2000) / 2000 : 0;
        const found = [0.09, 0.1, guess].find((rr) => rr >= 0.05 && rr <= 0.15 && fits(rr));
        if (found) ins_rate = found;
        else { ins_rate = 0.09; ins_override = ins; }
      }
      let saned_override = null;
      if (!/\*\s*0\.75%/.test(String(sanedCell?.f || ''))) {
        const near = (x, y) => Math.abs(x - y) < 0.011;
        const exp = [r2(wage * SANED_RATE), (basic + housing) * SANED_RATE, r2(((basic + housing) * days) / 30 * SANED_RATE)];
        if (!exp.some((e) => near(saned, e))) saned_override = saned;
      }
      sort += 1;
      out.push({
        sheet, sort, row: r + 1, name_ar: name, job: clean(val(ws, r, col.job)), basic, days, housing, transport,
        nature: numv(val(ws, r, col.nature)) ?? 0, ot: numv(val(ws, r, col.ot)) ?? 0, part: numv(val(ws, r, col.part)) ?? 0,
        ins, saned, net: numv(val(ws, r, col.net)) ?? 0, ins_rate, ins_override, saned_override,
        // تأمينات محسوبة من أيام الشهر: معادلة على أعمدة المستحق (الدور H+I، الجمعية G+H)
        prorate_ins: days < 30 && new RegExp(`\\(\\s*${XLSX.utils.encode_col(col.basicE)}\\d+\\s*\\+\\s*${XLSX.utils.encode_col(col.housing)}\\d+\\s*\\)`).test(String(insCell?.f || '')) ? 1 : 0,
        yellow: isYellow(cellAt(ws, r, col.name)),
      });
    }
  }
  return out;
}

/** ملف البنك: بدون عناوين، A صافي · B آيبان · C الاسم بالإنجليزي · D البنك · E salary · F..I · J الهوية */
export function parseBank(buf) {
  const wb = read(buf);
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws?.['!ref']) return [];
  const range = XLSX.utils.decode_range(ws['!ref']);
  const out = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const iban = normIban(val(ws, r, 1));
    if (!/^SA/.test(iban)) continue;
    out.push({
      order: out.length + 1, A: numv(val(ws, r, 0)) ?? 0, iban, name_en: nameEnClean(val(ws, r, 2)), bank_code: clean(val(ws, r, 3)).toUpperCase(),
      F: numv(val(ws, r, 5)) ?? 0, G: numv(val(ws, r, 6)) ?? 0, H: numv(val(ws, r, 7)) ?? 0, I: numv(val(ws, r, 8)) ?? 0, nid: String(val(ws, r, 9) ?? '').trim(),
    });
  }
  return out;
}

const SEC_BY_LABEL = (s) => SECTIONS.find((x) => normAr(x.label) === normAr(s));

/** بيان الرواتب: الأقسام والمدن، ومن هن في "قسم المساعدات" من موظفات الدور في جدول المدن */
export function parseBayan(buf) {
  const wb = read(buf);
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws?.['!ref']) return [];
  const range = XLSX.utils.decode_range(ws['!ref']);
  const rows = []; let sec = null; let done = false; const aidRows = new Set();
  // عمود عناوين الأقسام: B في ملف Excel، وقد يكون الأول في ملف PDF (العمود A الفارغ لا يظهر فيه)
  let B = 1;
  find: for (let r = range.s.r; r <= Math.min(range.e.r, range.s.r + 40); r++) {
    for (let c = 0; c <= Math.min(range.e.c, 10); c++) { const v = val(ws, r, c); if (typeof v === 'string' && SEC_BY_LABEL(clean(v))) { B = c; break find; } }
  }
  for (let r = range.s.r; r <= range.e.r; r++) {
    const b = val(ws, r, B); const c = clean(val(ws, r, B + 1)); const d = val(ws, r, B + 2);
    const bs = clean(b);
    if (!done) {
      const s = typeof b === 'string' ? SEC_BY_LABEL(bs) : null;
      if (s) { sec = s; continue; }
      if (/إجمالي الرواتب/.test(bs)) { done = true; continue; }
      if (typeof b === 'number' && c && sec) rows.push({ row: r + 1, section: sec.key, name_ar: c, amount: numv(d) ?? 0, city: sec.city ? normCity(val(ws, r, B + 3)) : '' });
    } else if (/المساعدات/.test(c)) {
      const f = String(cellAt(ws, r, B + 2)?.f || '');
      for (const m of f.matchAll(/\$?D\$?(\d+)/g)) aidRows.add(Number(m[1]));
    }
  }
  for (const x of rows) x.aid = x.section === 'shelter' && aidRows.has(x.row) ? 1 : 0;
  return rows;
}

/**
 * يربط صفوف المسير بملف البنك (المبالغ + تشابه الاسم بالإنجليزي) وبالبيان (الاسم العربي + المبلغ).
 * يُرجع صفوف المسير مع bank (رقم الصف في ملف البنك أو -1)، bankSure، bayan، bayanSure
 */
export function joinImport(msir, bank, bayan) {
  const amountScore = (m, b) => {
    let s = 0;
    if (Math.abs(m.basic - b.F) < 0.5) s += 0.3;
    if (Math.abs(roundHalfUp(m.housing) - b.G) <= 1) s += 0.1;
    if (Math.abs(roundHalfUp(m.net) - b.A) <= 1) s += 0.3;
    return s;
  };
  const bm = assign(msir, bank, (m, b) => amountScore(m, b) + 0.6 * simArEn(m.name_ar, b.name_en), { minScore: 0.45, margin: 0.06 });
  const rows = msir.map((m, i) => ({ ...m, bank: bm[i].j, bankSure: bm[i].sure && bm[i].score >= 0.9 }));
  const bayanScore = (m, y) => {
    const s = simAr(m.name_ar, y.name_ar);
    const b = m.bank >= 0 ? bank[m.bank] : null;
    const amt = b && Math.abs(b.A - y.amount) <= 1 ? 0.3 : Math.abs(roundHalfUp(m.net) - y.amount) <= 1 ? 0.2 : 0;
    return s + amt;
  };
  const ym = assign(rows, bayan, bayanScore, { minScore: 0.45, margin: 0.1 });
  rows.forEach((r, i) => { r.bayan = ym[i].j; r.bayanSure = ym[i].sure && ym[i].score >= 1; });
  return rows;
}

/**
 * كشف ساعات العمل الإضافي: العناوين في الصف الرابع تقريباً؛ يُؤخذ الاسم وعمود "قيمة العمل الاضافى" فقط، مقرباً لأقرب ريال.
 */
export function parseOvertime(buf) {
  const wb = read(buf);
  const out = [];
  for (const sn of wb.SheetNames) {
    const ws = wb.Sheets[sn];
    if (!ws?.['!ref']) continue;
    const range = XLSX.utils.decode_range(ws['!ref']);
    let hr = -1; let vc = -1; let nc = -1;
    for (let r = 0; r <= Math.min(12, range.e.r) && hr < 0; r++) {
      for (let c = 0; c <= range.e.c; c++) {
        const v = clean(val(ws, r, c));
        if (/قيمة العمل الا?إ?ضاف/.test(v)) { hr = r; vc = c; }
      }
    }
    if (hr < 0) continue;
    nc = findCol(ws, [hr], /الاسم|الإسم|اسم/);
    if (nc < 0) nc = 1;
    for (let r = hr + 1; r <= range.e.r; r++) {
      const name = clean(val(ws, r, nc));
      const v = numv(val(ws, r, vc));
      if (!name || /الإجمالي|الاجمالي|المجموع/.test(name) || v == null) continue;
      if (typeof val(ws, r, 0) === 'string' && /الإجمالي|الاجمالي/.test(val(ws, r, 0))) continue;
      out.push({ name, amount: roundHalfUp(v) });
    }
  }
  return out;
}

/** تاريخ من خلية Excel (رقم تسلسلي أو نص يوم/شهر/سنة أو سنة-شهر-يوم) → YYYY-MM-DD */
export function excelDate(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'number') {
    const d = XLSX.SSF.parse_date_code(v);
    return d ? `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` : '';
  }
  const s = String(v).replace(/[٠-٩]/g, (x) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(x))).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return '';
}

/**
 * ملاحظة موظفة في بيان الحضور → اقتراحات: خصم لمرة (خصم 35 ريال)، بدل تكليف (2000 تكليف)، إيقاف صرف الراتب، انتهاء العقد وتاريخه.
 * الاقتراحات تُعرض للمراجعة ولا تُطبق إلا بالتأكيد.
 */
export function attendanceNote(note) {
  const s = String(note || '').replace(/[٠-٩]/g, (x) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(x)));
  const amt = (t) => Number(String(t).replace(/,/g, '')) || 0;
  let deduct = 0;
  for (const m of s.matchAll(/(?:خصم|حسم)\s*(\d[\d,]*(?:\.\d+)?)/g)) deduct += amt(m[1]);
  const assign = amt(s.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:ريال\s*)?(?:بدل\s*)?تكليف/)?.[1] || s.match(/تكليف\s*(\d[\d,]*(?:\.\d+)?)/)?.[1] || 0);
  const stop = /لا\s*يتم\s*صرف|عدم\s*صرف|إيقاف\s*(?:صرف\s*)?الراتب|ايقاف\s*(?:صرف\s*)?الراتب|بدون\s*راتب/.test(s);
  const ended = /(?:إنهاء|انهاء|انتهاء|نهاية)\s*(?:ال)?عقد|استقال/.test(s);
  const dm = s.match(/(\d{1,2}[/-]\d{1,2}[/-]\d{4})/);
  return { deduct, assign, stop, ended, endDate: ended && dm ? excelDate(dm[1]) : '' };
}

/**
 * بيان الحضور والغياب للشهر (Excel أو Word أو PDF): لكل موظفة الأساسي والبدلات (طبيعة العمل + الخطر + التكليف تُجمع في «طبيعة عمل»)،
 * وأعمدة الإجازات والتأخير للاطلاع، والملاحظات. الصف الذي فيه عنوان فقط (مثل «موظفات كفاءات المعرفة») يبدأ مجموعة.
 */
export function parseAttendance(x) {
  const wb = read(x);
  const out = [];
  for (const sn of wb.SheetNames) {
    const ws = wb.Sheets[sn];
    if (!ws?.['!ref']) continue;
    const range = XLSX.utils.decode_range(ws['!ref']);
    let hr = -1;
    for (let r = range.s.r; r <= Math.min(range.e.r, range.s.r + 15) && hr < 0; r++) if (findCol(ws, [r], /الاسم|الإسم/) >= 0 && findCol(ws, [r], /الأساسي|الاساسي/) >= 0) hr = r;
    if (hr < 0) continue;
    const f = (re) => findCol(ws, [hr], re, range.s.c, range.e.c);
    const c = {
      name: f(/^(الاسم|الإسم|اسم الموظفة?)$/), start: f(/مباشر|بداية/), basic: f(/الأساسي|الاساسي/), transport: f(/مواصلات/), nature: f(/طبيعة/), danger: f(/خطر/),
      housing: f(/سكن/), late: f(/تأخير|تاخير/), annual: f(/سنوية|سنويه/), sick: f(/طبي|مرضي/), assign: f(/تكليف/), emergency: f(/طارئ/), absent: f(/بدون عذر|غياب/), note: f(/ملاحظ/),
    };
    if (c.name < 0) c.name = f(/الاسم|الإسم/);
    let group = '';
    for (let r = hr + 1; r <= range.e.r; r++) {
      const name = clean(val(ws, r, c.name));
      const basic = numv(val(ws, r, c.basic));
      if (!name || basic == null) {
        const text = []; for (let cc = range.s.c; cc <= range.e.c; cc++) { const v = clean(val(ws, r, cc)); if (v) text.push(v); }
        if (text.length && text.length <= 2 && !text.some((t) => /^\d+$/.test(t))) group = text.join(' ');
        continue;
      }
      const n = (k) => (c[k] >= 0 ? numv(val(ws, r, c[k])) ?? 0 : 0);
      const note = c.note >= 0 ? clean(val(ws, r, c.note)) : '';
      const hint = attendanceNote(note);
      const assignCol = n('assign');
      out.push({
        row: r + 1, name, group, start: c.start >= 0 ? excelDate(val(ws, r, c.start)) : '',
        basic, housing: n('housing'), transport: n('transport'), natureBase: n('nature'), danger: n('danger'),
        assign: assignCol || hint.assign, assignFromNote: !assignCol && hint.assign > 0,
        leave: { late: n('late'), annual: n('annual'), sick: n('sick'), emergency: n('emergency'), absent: n('absent') },
        note, hint,
      });
    }
  }
  for (const r of out) r.nature = r.natureBase + r.danger + r.assign;
  return out;
}

/**
 * ملف بيانات الموظفات الجديدات (ورقة1): المنطقة، الاسم، الاسم بالانجليزي، الهوية، تاريخ الميلاد، الايبان، البنك،
 * الراتب الأساسي، بدل المواصلات، بدل السكن، الإجمالي، تاريخ بداية العقد، رقم الجوال
 */
export function parseHires(buf) {
  const wb = read(buf);
  const sn = wb.SheetNames.find((n) => clean(n) === 'ورقة1') || wb.SheetNames[0];
  const ws = wb.Sheets[sn];
  if (!ws?.['!ref']) return [];
  const range = XLSX.utils.decode_range(ws['!ref']);
  let hr = -1;
  for (let r = 0; r <= Math.min(10, range.e.r) && hr < 0; r++) if (findCol(ws, [r], /الهوية/) >= 0 && findCol(ws, [r], /الاسم/) >= 0) hr = r;
  if (hr < 0) return [];
  const c = {
    region: findCol(ws, [hr], /المنطقة|المدينة/), name: findCol(ws, [hr], /^الاسم$|^الإسم$/), name_en: findCol(ws, [hr], /انجليزي|إنجليزي/),
    nid: findCol(ws, [hr], /الهوية/), iban: findCol(ws, [hr], /الايبان|الآيبان|الإيبان|IBAN/i), bank: findCol(ws, [hr], /^البنك$/),
    basic: findCol(ws, [hr], /الأساسي|الاساسي/), transport: findCol(ws, [hr], /المواصلات/), housing: findCol(ws, [hr], /السكن/),
    start: findCol(ws, [hr], /بداية/), job: findCol(ws, [hr], /الوظيفة|المسمى/),
  };
  if (c.name < 0) c.name = findCol(ws, [hr], /الاسم/);
  const out = [];
  for (let r = hr + 1; r <= range.e.r; r++) {
    const name = clean(val(ws, r, c.name));
    const nid = String(val(ws, r, c.nid) ?? '').replace(/\D/g, '');
    if (!name && !nid) continue;
    const iban = normIban(val(ws, r, c.iban));
    const basic = numv(val(ws, r, c.basic)) ?? 0;
    const housingRaw = c.housing >= 0 ? numv(val(ws, r, c.housing)) : null;
    const bankName = clean(val(ws, r, c.bank));
    const problems = [];
    if (!/^\d{10}$/.test(nid)) problems.push('رقم الهوية ليس 10 أرقام');
    if (!ibanOk(iban)) problems.push(`الآيبان غير صحيح (${iban.length} خانة، لازم 24 ويبدأ بـ SA)`);
    if (!basic) problems.push('الراتب الأساسي فارغ');
    const start = excelDate(val(ws, r, c.start));
    if (!start) problems.push('تاريخ بداية العقد غير مقروء');
    out.push({
      name_ar: name, name_en: nameEnClean(val(ws, r, c.name_en)), national_id: nid, iban, bank_code: bankFromIban(iban) || bankFromName(bankName), bank_name: bankName,
      basic, housing: housingRaw != null ? housingRaw : r2(basic * 0.15), transport: c.transport >= 0 ? numv(val(ws, r, c.transport)) ?? 650 : 650,
      city: normCity(val(ws, r, c.region)), start_date: start, job: c.job >= 0 ? clean(val(ws, r, c.job)) : '', problems,
    });
  }
  return out;
}
