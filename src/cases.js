// تقارير الحالات الشهرية: قراءة ملف "بيان الدور" (المنزّل من قوقل شيت) وحساب أيام الإيواء لكل دار
import XLSX from 'xlsx';
import { q } from './db.js';
import { MONTHS_AR } from './util.js';

/** الدور بترتيب فاتورة جميع المدن */
export const DARS = [
  'جدة', 'الطائف', 'الرياض', 'الدمام', 'حفر الباطن', 'الأحساء', 'حائل', 'الباحة', 'عرعر',
  'أبها', 'بيشة', 'نجران', 'ينبع', 'المدينة', 'جازان', 'تبوك', 'سكاكا', 'القريات', 'القصيم',
];

/** مناطق المستخلصات: كل منطقة لها مستخلص Word يجمع أيام دورها */
export const REGIONS = [
  { key: 'east', title: 'المنطقة الشرقية', dars: ['الدمام', 'حفر الباطن', 'الأحساء'] },
  { key: 'west', title: 'المنطقة الغربية', dars: ['جدة', 'الطائف'] },
  { key: 'baha', title: 'منطقة الباحة', dars: ['الباحة'] },
  { key: 'jouf', title: 'منطقة الجوف', dars: ['سكاكا', 'القريات'] },
  { key: 'riyadh', title: 'منطقة الرياض', dars: ['الرياض'] },
  { key: 'qassim', title: 'منطقة القصيم', dars: ['القصيم'] },
  { key: 'madinah', title: 'منطقة المدينة', dars: ['المدينة', 'ينبع'] },
  { key: 'tabuk', title: 'منطقة تبوك', dars: ['تبوك'] },
  { key: 'jazan', title: 'منطقة جازان', dars: ['جازان'] },
  { key: 'hail', title: 'منطقة حائل', dars: ['حائل'] },
  { key: 'arar', title: 'منطقة عرعر', dars: ['عرعر'] },
  { key: 'asir', title: 'منطقة عسير', dars: ['أبها', 'بيشة'] },
  { key: 'najran', title: 'منطقة نجران', dars: ['نجران'] },
];
export const regionOf = (dar) => REGIONS.find((r) => r.dars.includes(dar)) || null;

/** يوحّد كتابة الأسماء العربية للمقارنة: أبها = ابها، جده = جدة، حفرالباطن = حفر الباطن */
export function normKey(s) {
  return String(s ?? '')
    .replace(/[ً-ْـ]/g, '') // التشكيل والتطويل
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/^\s*(دار|محافظة|محافظه|منطقة|منطقه)\s+/, '')
    .replace(/\s+/g, '')
    .trim();
}

// أسماء أخرى معروفة للدور (المدينة أو المحافظة كما تُكتب في الشيت)
const BUILTIN_ALIASES = { بريده: 'القصيم', المدينهالمنوره: 'المدينة', المدينه: 'المدينة' };

/** "دار" أو "-" (لا تُحسب) لكل اسم مكتوب في الشيت، من الأسماء المعروفة والربط الذي حفظته المشرفة */
export function aliasMap() {
  const saved = JSON.parse(q.get("SELECT value FROM settings WHERE key = 'cases_aliases'")?.value || '{}');
  const map = new Map(DARS.map((d) => [normKey(d), d]));
  for (const [k, v] of Object.entries(BUILTIN_ALIASES)) map.set(k, v);
  for (const [k, v] of Object.entries(saved)) if (v === '-' || DARS.includes(v)) map.set(k, v);
  return map;
}
export function saveAlias(raw, dar) {
  const saved = JSON.parse(q.get("SELECT value FROM settings WHERE key = 'cases_aliases'")?.value || '{}');
  const k = normKey(raw);
  if (!k) return;
  if (dar) saved[k] = dar; else delete saved[k];
  q.run("INSERT INTO settings (key, value) VALUES ('cases_aliases', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(saved));
}

// ---------- التواريخ: رقم اليوم منذ 1970-01-01 (UTC) ----------
const EXCEL_EPOCH = 25569;
export const dayFromSerial = (n) => Math.round(n) - EXCEL_EPOCH;
export const serialFromDay = (d) => d + EXCEL_EPOCH;
const dayOf = (y, m, d) => Date.UTC(y, m - 1, d) / 86400000;
export function fmtDay(d) {
  if (d == null) return '-';
  const t = new Date(d * 86400000);
  return `${t.getUTCDate()}/${t.getUTCMonth() + 1}/${t.getUTCFullYear()}`;
}
export function monthBounds(period) {
  const [y, m] = period.split('-').map(Number);
  return { start: dayOf(y, m, 1), end: dayOf(y, m + 1, 1) - 1, y, m, name: MONTHS_AR[m - 1] };
}

/** يقرأ خانة تاريخ: رقم Excel، أو نص بصيغة يوم/شهر/سنة أو سنة-شهر-يوم. يُرجع { day } أو { bad } أو null */
function readDate(v) {
  if (v == null || String(v).trim() === '' || String(v).trim() === '-') return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) return { day: dayFromSerial(v) };
  if (v instanceof Date) return { day: Math.floor(v.getTime() / 86400000) };
  const s = String(v).trim().replace(/[٠-٩]/g, (c) => '٠١٢٣٤٥٦٧٨٩'.indexOf(c));
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return { day: dayOf(+m[1], +m[2], +m[3]) };
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return { day: dayOf(+m[3], +m[2], +m[1]) };
  return { bad: s.slice(0, 80) };
}

// ---------- العمر: رقم أو نص ("سنة ونص"، "3 شهور"، "سنتين"، "15 سنة"، "رضيع") ----------
const NUM_WORDS = {
  واحد: 1, واحده: 1, اثنين: 2, اثنان: 2, ثلاث: 3, ثلاثه: 3, اربع: 4, اربعه: 4, خمس: 5, خمسه: 5,
  ست: 6, سته: 6, سبع: 7, سبعه: 7, ثمان: 8, ثماني: 8, ثمانيه: 8, تسع: 9, تسعه: 9, عشر: 10, عشره: 10,
};
const UNIT_YEARS = {
  سنتين: [2, 1], سنتان: [2, 1], سنوات: [1, 1], سنين: [1, 1], سنه: [1, 1], عام: [1, 1], اعوام: [1, 1],
  شهرين: [2, 1 / 12], شهور: [1, 1 / 12], اشهر: [1, 1 / 12], شهر: [1, 1 / 12],
  اسابيع: [1, 1 / 52], اسبوع: [1, 1 / 52], ايام: [1, 1 / 365], يوم: [1, 1 / 365],
};
const AGE_RE = new RegExp(
  `(\\d+(?:\\.\\d+)?|و?(?:${Object.keys(NUM_WORDS).sort((a, b) => b.length - a.length).join('|')}))?\\s*(${Object.keys(UNIT_YEARS).sort((a, b) => b.length - a.length).join('|')})(\\s*و?\\s*(?:نصف|نص))?`, 'g',
);
/** العمر بالسنوات من رقم أو نص، أو null إن لم يُفهم */
export function parseAge(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/[ً-ْـ]/g, '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  // "خمسة عشر" = 15
  const teen = s.match(/(احد|اثنا|اثني|ثلاث|اربع|خمس|ست|سبع|ثمان|تسع)ه?\s*عشر/);
  if (teen) return 10 + ({ احد: 1, اثنا: 2, اثني: 2 }[teen[1]] ?? NUM_WORDS[teen[1]]);
  if (/رضيع|مولود|حديث/.test(s)) return 0;
  let total = 0; let found = false;
  for (const m of s.matchAll(AGE_RE)) {
    const [mult, years] = UNIT_YEARS[m[2]];
    let n = 1;
    if (m[1]) n = /^\d/.test(m[1]) ? Number(m[1]) : NUM_WORDS[m[1].replace(/^و/, '')] ?? 1;
    total += (n * mult + (m[3] ? 0.5 : 0)) * years;
    found = true;
  }
  if (found) return Math.round(total * 100) / 100;
  const d = s.match(/\d+(\.\d+)?/); // "15 تقريباً"
  return d ? Number(d[0]) : null;
}

// ---------- أعمدة الشيت (تختلف من ورقة لأخرى، فتُعرف بعناوينها) ----------
const hnorm = (h) => String(h ?? '').replace(/تاربخ/g, 'تاريخ').replace(/\s+/g, ' ').trim();
function findColumns(head) {
  const h = head.map(hnorm);
  const idx = (pred) => h.findIndex(pred);
  const cityCols = [
    idx((x) => x === 'المدينة/ المحافظة' || x === 'المدينة/المحافظة' || x === 'المدينة / المحافظة'),
    idx((x) => x === 'المحافظة'),
    idx((x) => x.startsWith('محافظة')),
    idx((x) => /^(ال)?منطقة/.test(x)),
  ].filter((i) => i >= 0);
  return {
    city: [...new Set(cityCols)],
    name: idx((x) => x.startsWith('اسم')),
    report: idx((x) => x.startsWith('رقم البلاغ')),
    age: idx((x) => x === 'العمر'),
    status: idx((x) => x.startsWith('الحالة الاجتماعية')),
    in1: idx((x) => x === 'تاريخ الدخول'),
    out1: idx((x) => x === 'تاريخ الخروج'),
    in2: idx((x) => /عود/.test(x) && !/خروج|سبب/.test(x)),
    out2: idx((x) => /عود/.test(x) && /خروج/.test(x) && !/سبب/.test(x)),
  };
}

/**
 * يقرأ ملف "بيان الدور": كل ورقة منطقة، وكل سطر حالة لها إقامة أو إقامتان (دخول وخروج، ثم عودة).
 * يُرجع { cases, problems, sheets }:
 *   cases: [{ sheet, row, dar, cityRaw, name, reportNo, age, status, child, ageMissing, stays: [{ in, out }] }]
 *   problems: سطور لا يمكن حسابها (تاريخ مكتوب نصاً، خروج قبل الدخول، دار غير معروفة)
 */
export function parseCasesWorkbook(buf) {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: false });
  const aliases = aliasMap();
  const fixes = loadFixes();
  const cases = []; const problems = []; const sheets = [];
  for (const sn of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: null, blankrows: true });
    const hi = rows.findIndex((r) => r && r.some((v) => hnorm(v).startsWith('اسم')) && r.some((v) => hnorm(v) === 'تاريخ الدخول'));
    if (hi < 0) continue;
    const c = findColumns(rows[hi]);
    const sheetCases = [];
    for (let i = hi + 1; i < rows.length; i++) {
      const r = rows[i] || [];
      const name = String(r[c.name] ?? '').replace(/\s+/g, ' ').trim();
      if (!name) continue;
      const rowNo = i + 1;
      const cityRaw = c.city.map((k) => String(r[k] ?? '').trim()).find(Boolean) || '';
      const dar = cityRaw ? aliases.get(normKey(cityRaw)) : undefined;
      const ageRaw = c.age >= 0 ? r[c.age] : null;
      const ageNum = parseAge(ageRaw) ?? NaN;
      const status = String(r[c.status] ?? '').trim();
      const reportNo = String(r[c.report] ?? '').trim();
      const key = caseKey(sn, name, reportNo);
      const fix = fixes.get(key) || null;
      // الفئة: من تعديل المشرفة، وإلا العمر (أقل من 18 طفل)، وإلا الحالة الاجتماعية مع التظليل بالأصفر
      let ageMissing = !Number.isFinite(ageNum);
      let child = ageMissing ? /^طف/.test(status) : ageNum < 18;
      if (fix?.category) { child = fix.category === 'child'; ageMissing = false; }
      // المشرفة: طفل قبل تاريخ البلوغ وبالغ ابتداءً منه (تُقسم الإقامة على الفئتين)
      const af = fix?.adult_from ? readDate(fix.adult_from) : null;
      const adultFrom = af?.day ?? null;
      if (adultFrom != null) ageMissing = false;
      const cs = {
        sheet: sn, row: rowNo, dar: dar === '-' ? null : dar || null, ignored: dar === '-', cityRaw, name, key, fix,
        reportNo, age: Number.isFinite(ageNum) ? ageNum : null, status, child, ageMissing, adultFrom, stays: [],
      };
      [[c.in1, c.out1, '', 1], [c.in2, c.out2, ' (العودة)', 2]].forEach(([a, b, label, si]) => {
        if (a < 0) return;
        if (fix?.[`s${si}_skip`]) return; // المشرفة: لا تُحسب هذه الإقامة
        if (fix?.[`s${si}_in`]) { // المشرفة صححت التاريخين
          const fi = readDate(fix[`s${si}_in`]); const fo = fix[`s${si}_out`] ? readDate(fix[`s${si}_out`]) : null;
          if (fi?.day != null) cs.stays.push({ in: fi.day, out: fo?.day ?? null, fixed: true, ret: si === 2 });
          return;
        }
        const din = readDate(r[a]);
        const dout = b >= 0 ? readDate(r[b]) : null;
        const p = (msg) => problems.push({ ...ref(cs), key, stay: si, msg, rawIn: cellText(r[a]), rawOut: b >= 0 ? cellText(r[b]) : '' });
        if (!din) { if (dout && !dout.bad) p(`تاريخ خروج${label} بدون تاريخ دخول`); return; }
        if (din.bad) return p(`تاريخ الدخول${label} مكتوب نصاً: "${din.bad}"`);
        if (dout?.bad) return p(`تاريخ الخروج${label} مكتوب نصاً: "${dout.bad}"`);
        if (dout && dout.day < din.day) return p(`تاريخ الخروج${label} قبل تاريخ الدخول`);
        // تاريخ بعد اليوم: غالباً خطأ في كتابة السنة (مثل 2027 بدل 2026)
        const today = Math.floor(Date.now() / 86400000);
        if (din.day > today) return p(`تاريخ الدخول${label} بعد اليوم (${fmtDay(din.day)}): غالباً خطأ في السنة`);
        if (dout && dout.day > today) return p(`تاريخ الخروج${label} بعد اليوم (${fmtDay(dout.day)}): غالباً خطأ في السنة`);
        cs.stays.push({ in: din.day, out: dout ? dout.day : null, ret: si === 2 });
      });
      // العودة تبدأ قبل خروج الإقامة الأولى (أو الأولى بلا خروج): الأيام لا تُحسب مرتين،
      // فتنتهي الأولى في اليوم السابق للعودة
      if (cs.stays.length === 2) {
        const [s1, s2] = cs.stays;
        if (s1.out == null || s1.out >= s2.in) {
          if (s2.in - 1 < s1.in) cs.stays.shift();
          else { s1.out = s2.in - 1; s1.clipped = true; }
        }
      }
      sheetCases.push(cs);
    }
    // سطر بلا مدينة: يُنسب لدار الورقة إن كانت كل حالاتها لدار واحدة
    const darsInSheet = [...new Set(sheetCases.map((x) => x.dar).filter(Boolean))];
    for (const cs of sheetCases) {
      if (!cs.cityRaw && !cs.ignored && darsInSheet.length === 1) { cs.dar = darsInSheet[0]; cs.cityMissing = true; }
    }
    sheets.push({ name: sn, cases: sheetCases.length });
    cases.push(...sheetCases);
  }
  return { cases, problems, sheets };
}
const ref = (cs) => ({ sheet: cs.sheet, row: cs.row, name: cs.name, dar: cs.dar, cityRaw: cs.cityRaw, reportNo: cs.reportNo, note: cs.fix?.note || '' });
/** نص الخانة كما في الشيت (للعرض في نموذج التصحيح) */
function cellText(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'number' && v > 20000 && v < 80000) return isoDay(dayFromSerial(v));
  return String(v).trim().slice(0, 80);
}
export const isoDay = (d) => new Date(d * 86400000).toISOString().slice(0, 10);

// ---------- تعديلات المشرفة على الحالات (تبقى للأشهر القادمة) ----------
export const caseKey = (sheet, name, reportNo) => `${sheet}|${normKey(name)}|${String(reportNo || '').trim()}`;
export function loadFixes() {
  return new Map(q.all('SELECT f.*, u.full_name AS by_name FROM case_fixes f LEFT JOIN users u ON u.id = f.updated_by').map((f) => [f.case_key, f]));
}
const FIX_FIELDS = ['category', 'adult_from', 's1_in', 's1_out', 's1_skip', 's2_in', 's2_out', 's2_skip', 'note'];
/** يحفظ تعديلاً (يُدمج مع التعديل السابق لنفس الحالة) */
export function saveFix({ key, name, sheet, reportNo, ...fields }, userId) {
  const old = q.get('SELECT * FROM case_fixes WHERE case_key = ?', key) || {};
  const v = Object.fromEntries(FIX_FIELDS.map((k) => [k, k in fields ? fields[k] : old[k] ?? null]));
  q.run(`INSERT INTO case_fixes (case_key, name, sheet, report_no, ${FIX_FIELDS.join(', ')}, updated_by, updated_at)
         VALUES (?,?,?,?,${FIX_FIELDS.map(() => '?').join(',')},?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(case_key) DO UPDATE SET ${FIX_FIELDS.map((k) => `${k} = excluded.${k}`).join(', ')}, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  key, name, sheet, reportNo || '', ...FIX_FIELDS.map((k) => v[k]), userId);
}
export const clearFix = (key) => q.run('DELETE FROM case_fixes WHERE case_key = ?', key);

/**
 * حالات الشهر لكل دار: كل إقامة تتقاطع مع الشهر سطر. يوم الدخول ويوم الخروج يُحسبان.
 * الدخول قبل بداية الشهر يظهر "1" من الشهر، والخروج بعد نهايته (أو بدون خروج) يظهر "-".
 */
export function monthReport(parsed, period) {
  const { start, end } = monthBounds(period);
  const byDar = new Map(DARS.map((d) => [d, []]));
  const unknown = new Map(); // اسم مكتوب في الشيت غير مربوط بدار
  for (const cs of parsed.cases) {
    for (const st of cs.stays) {
      const lo = Math.max(st.in, start);
      const hi = Math.min(st.out ?? end, end);
      if (hi < lo) continue;
      const realOut = st.out != null && st.out <= end ? st.out : null;
      // بلغت 18 أثناء الإقامة: جزء طفل (حتى اليوم السابق للبلوغ) وجزء بالغ (من يوم البلوغ)
      const af = cs.adultFrom;
      const parts = af == null ? [{ lo, hi, out: realOut, child: cs.child }]
        : [{ lo, hi: Math.min(hi, af - 1), out: af - 1 < hi ? af - 1 : realOut, child: true }, { lo: Math.max(lo, af), hi, out: realOut, child: false }].filter((p) => p.hi >= p.lo);
      parts.forEach((p, pi) => {
        const line = {
          name: cs.name, in: p.lo, out: p.out, reportNo: cs.reportNo,
          days: p.hi - p.lo + 1, child: p.child, yellow: cs.ageMissing, cityMissing: !!cs.cityMissing,
          sheet: cs.sheet, row: cs.row, status: cs.status, age: cs.age, key: cs.key, fixed: !!cs.fix, note: cs.fix?.note || '', staysFixed: !!st.fixed, ret: !!st.ret, clipped: !!st.clipped,
          // لنموذج تعديل الحالة: الإقامة كاملة والفئة المحفوظة
          sortIn: lo, stay: st.ret ? 2 : 1, stayIn: st.in, stayOut: st.out, category: cs.fix?.category || '', adultFrom: af, splitPart: parts.length > 1 ? pi + 1 : 0,
        };
        if (cs.ignored) return;
        if (!cs.dar) {
          const k = cs.cityRaw || '(بدون مدينة)';
          const u = unknown.get(k) || { cityRaw: cs.cityRaw, sheet: cs.sheet, cases: 0, days: 0 };
          if (pi === 0) u.cases++;
          u.days += line.days; unknown.set(k, u);
          return;
        }
        byDar.get(cs.dar).push(line);
      });
    }
  }
  const dars = DARS.map((dar) => {
    const lines = byDar.get(dar).sort((a, b) => a.sortIn - b.sortIn || a.sheet.localeCompare(b.sheet) || a.row - b.row || a.stay - b.stay || a.splitPart - b.splitPart);
    const adult = lines.filter((l) => !l.child).reduce((s, l) => s + l.days, 0);
    const child = lines.filter((l) => l.child).reduce((s, l) => s + l.days, 0);
    return { dar, lines, adult, child, yellow: lines.filter((l) => l.yellow).length };
  });
  const regions = REGIONS.map((r) => {
    const ds = dars.filter((d) => r.dars.includes(d.dar));
    // منطقة بدون حالات هذا الشهر: لا تقارير دور ولا مستخلص، تظهر في فاتورة جميع المدن فقط
    return { ...r, adult: ds.reduce((s, d) => s + d.adult, 0), child: ds.reduce((s, d) => s + d.child, 0), empty: ds.every((d) => !d.lines.length) };
  });
  const problems = parsed.problems.filter((p) => !p.dar || DARS.includes(p.dar));
  return { period, dars, regions, unknown: [...unknown.values()], problems };
}
