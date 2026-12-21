// إنشاء ملفات الرواتب الثلاثة من بيانات الشهر: مسير الرواتب، ملف البنك، بيان رواتب الموظفات
import XLSX from 'xlsx';
import { RichBook } from '../../xlsxRich.js';
import { monthName, yearOf, roundHalfUp } from '../common.js';
import { SHEET_JAM, SHEET_DOR, housingIs15, bayanModel, msirOrder } from './calc.js';
import { normIban, nameEnClean } from './importer.js';

export const fileNames = (period) => {
  const M = monthName(period);
  return { msir: `مسير الرواتب لشهر ${M}.xlsx`, bank: `ملف البنك ${M}.xlsx`, bayan: `بيان رواتب الموظفات (${M}).xlsx` };
};

const pct = (r) => `${Number((Number(r) * 100).toFixed(4))}%`;
const NAVY = '002060';
const MONEY = '#,##0.00';

// ---------- مسير الرواتب ----------
/**
 * lines: سطور الشهر مع calc (من runView). ورقتان: "الجمعية " و"الدور " (بمسافة في آخر الاسم كما في ملفها).
 * الأصفر = عقدها ينتهي هذا الشهر، البرتقالي + تعليق = تأمينات/ساند بقيمة ثابتة بدل المعادلة.
 */
export function buildMsir(period, lines) {
  const wb = new RichBook({ defaultFont: { name: 'Arabic Transparent', sz: 10 } });
  const base = { font: { name: 'Arabic Transparent', sz: 10, b: true, color: NAVY }, border: 'double', align: { h: 'center', v: 'center', wrap: true } };
  const st = (extra = {}) => ({ ...base, ...extra, font: { ...base.font, ...(extra.font || {}) }, align: { ...base.align, ...(extra.align || {}) } });
  const head = st();
  const title = (sz) => ({ font: { name: 'Arabic Transparent', sz, b: true, color: NAVY }, align: { h: 'center', v: 'center' } });
  const M = monthName(period); const Y = yearOf(period);

  const writeHeader = (sh, last, groups) => {
    sh.merge(`B2:${last}2`, 'جمعية حماية الأسرة ', title(14));
    sh.merge(`B3:${last}3`, 'الأجــور والرواتب للمشتركين في التأمينات ', title(12));
    sh.merge(`B4:${last}4`, `لشهر ${M} عام ${Y}`, title(12));
    for (const [range, text] of groups) { if (range.includes(':')) sh.merge(range, text, head); else sh.cell(range, text, head); }
    sh.height(5, 22); sh.height(6, 30);
  };
  const rowStyle = (l, extra = {}) => st({ ...(l.leaving ? { fill: 'FFFF00' } : {}), ...extra });
  const insCell = (sh, ref, mode, value, formula, l, label) => {
    if (mode === 'override') {
      sh.cell(ref, value, rowStyle(l, { numFmt: MONEY, fill: 'FFC000' }));
      sh.comment(ref, `${label}: قيمة ثابتة (من فاتورة التأمينات) بدل المعادلة`);
    } else if (formula) sh.cell(ref, { f: formula, v: value }, rowStyle(l, { numFmt: MONEY }));
    else sh.cell(ref, value, rowStyle(l, { numFmt: MONEY }));
  };
  const nz = (v) => (v ? v : null);

  // ورقة الجمعية
  {
    const sh = wb.sheet(`${SHEET_JAM} `, { rtl: true, gridlines: false, landscape: true, fitWidth: true, cols: [2, 5, 28, 30, 11, 8, 11, 10, 10, 10, 10, 12, 9, 10, 9, 11, 12, 2, 10], freeze: 'D7' });
    const ls = lines.filter((l) => l.sheet === SHEET_JAM).sort(msirOrder);
    writeHeader(sh, 'Q', [['B5:C5', 'موظف'], ['D5:D6', 'الوظيفة '], ['E5:E6', 'الراتب الأساسي'], ['F5:F6', 'مدة الأيام العمل'], ['G5:L5', 'الأجـــور  والرواتب'],
      ['M5:P5', 'حسـميـات'], ['Q5:Q6', 'رصيد صافي'], ['B6', 'رقـم'], ['C6', 'الإسـم الكامـل'], ['G6', 'أساسي'], ['H6', 'بدل سكن '], ['I6', 'بد ل مواصلات'],
      ['J6', 'بدل طبيعة عمل'], ['K6', 'خارج دوام'], ['L6', 'مجمـوع'], ['M6', 'دوام جزئي'], ['N6', 'تأمينات '], ['O6', 'ساند'], ['P6', 'إجمالي']]);
    let r = 7;
    ls.forEach((l, i) => {
      const c = l.calc; const full = c.days >= 30;
      sh.cell(`B${r}`, i + 1, rowStyle(l, { font: { color: 'FF0000' } }));
      sh.cell(`C${r}`, l.name_ar, rowStyle(l, { align: { h: 'right' } }));
      sh.cell(`D${r}`, l.job || '', rowStyle(l));
      sh.cell(`E${r}`, l.basic, rowStyle(l, { numFmt: MONEY }));
      sh.cell(`F${r}`, c.days, rowStyle(l));
      sh.cell(`G${r}`, { f: `E${r}/30*F${r}`, v: c.basicE }, rowStyle(l, { numFmt: MONEY }));
      if (full) sh.cell(`H${r}`, l.housing || 0, rowStyle(l, { numFmt: MONEY }));
      else { sh.cell(`S${r}`, l.housing || 0, { numFmt: MONEY }); sh.cell(`H${r}`, { f: `S${r}/30*F${r}`, v: c.housingE }, rowStyle(l, { numFmt: MONEY })); }
      sh.cell(`I${r}`, l.transport ? { f: `${l.transport}/30*F${r}`, v: c.transportE } : null, rowStyle(l, { numFmt: MONEY }));
      sh.cell(`J${r}`, nz(c.nature), rowStyle(l, { numFmt: MONEY }));
      sh.cell(`K${r}`, nz(c.ot), rowStyle(l, { numFmt: MONEY }));
      sh.cell(`L${r}`, { f: `SUM(G${r}:K${r})`, v: c.total }, rowStyle(l, { numFmt: MONEY }));
      sh.cell(`M${r}`, nz(c.part), rowStyle(l, { numFmt: MONEY }));
      const fIns = c.insMode === 'prorated' ? `(G${r}+H${r})*${pct(c.rate)}` : c.insMode === 'formula' && full ? `(E${r}+H${r})*${pct(c.rate)}` : null;
      const fSan = c.sanedMode === 'prorated' ? `(G${r}+H${r})*${pct(c.sanedRate)}` : c.sanedMode === 'formula' && full ? `(E${r}+H${r})*${pct(c.sanedRate)}` : null;
      insCell(sh, `N${r}`, c.insMode, c.ins, fIns, l, 'التأمينات');
      insCell(sh, `O${r}`, c.sanedMode, c.saned, fSan, l, 'ساند');
      sh.cell(`P${r}`, { f: `SUM(M${r}:O${r})`, v: c.ded }, rowStyle(l, { numFmt: MONEY }));
      sh.cell(`Q${r}`, { f: `L${r}-P${r}`, v: c.net }, rowStyle(l, { numFmt: MONEY }));
      if (l.note) sh.cell(`R${r}`, l.note, { font: { name: 'Arabic Transparent', sz: 9, color: NAVY }, align: { h: 'right', wrap: false } });
      r += 1;
    });
    const first = 7; const last = Math.max(first, r - 1);
    const sum = (col, key) => ({ f: `SUM(${col}${first}:${col}${last})`, v: ls.reduce((t, l) => t + (key(l) || 0), 0) });
    sh.merge(`B${r}:D${r}`, 'الإجمالي', st());
    sh.cell(`E${r}`, sum('E', (l) => l.basic), st({ numFmt: MONEY }));
    sh.cell(`F${r}`, '***', st());
    const cols = { G: (l) => l.calc.basicE, H: (l) => l.calc.housingE, I: (l) => l.calc.transportE, J: (l) => l.calc.nature, K: (l) => l.calc.ot, L: (l) => l.calc.total,
      M: (l) => l.calc.part, N: (l) => l.calc.ins, O: (l) => l.calc.saned, P: (l) => l.calc.ded, Q: (l) => l.calc.net };
    for (const [col, fn] of Object.entries(cols)) sh.cell(`${col}${r}`, sum(col, fn), st({ numFmt: MONEY }));
  }

  // ورقة الدور
  {
    const sh = wb.sheet(`${SHEET_DOR} `, { rtl: true, gridlines: false, landscape: true, fitWidth: true,
      cols: [2, 5, 24, 17, 5, 10, 9, 10, 9, 10, 10, 9, 11, 9, 10, 8, 10, 11, 30, ...Array(18).fill(null), 10, 10], freeze: 'D7' });
    const ls = lines.filter((l) => l.sheet !== SHEET_JAM).sort(msirOrder);
    writeHeader(sh, 'R', [['B5:C5', 'موظف'], ['D5:E6', 'الوظيفة '], ['F5:F6', 'الراتب الأساسي'], ['G5:G6', 'مدة الأيام العمل'], ['H5:M5', 'الأجـــور  والرواتب'],
      ['N5:Q5', 'حسـميـات'], ['R5:R6', 'رصيد صافي'], ['B6', 'رقـم'], ['C6', 'الاسـم الكامـل'], ['H6', 'أساسي'], ['I6', 'بدل سكن '], ['J6', 'بد ل مواصلات'],
      ['K6', 'بدل طبيعة عمل'], ['L6', 'خارج دوام'], ['M6', 'مجمـوع'], ['N6', 'دوام جزئي'], ['O6', 'تأمينات '], ['P6', 'ساند'], ['Q6', 'إجمالي']]);
    sh.cell('AL6', 'بدل سكن ', head); sh.cell('AM6', 'بد ل مواصلات', head);
    let r = 7;
    ls.forEach((l, i) => {
      const c = l.calc; const full = c.days >= 30;
      sh.cell(`B${r}`, i + 1, rowStyle(l, { font: { color: 'FF0000' } }));
      sh.cell(`C${r}`, l.name_ar, rowStyle(l, { align: { h: 'right' } }));
      sh.merge(`D${r}:E${r}`, l.job || '', rowStyle(l));
      sh.cell(`F${r}`, l.basic, rowStyle(l, { numFmt: MONEY }));
      sh.cell(`G${r}`, c.days, rowStyle(l));
      sh.cell(`H${r}`, { f: `F${r}/30*G${r}`, v: c.basicE }, rowStyle(l, { numFmt: MONEY }));
      const fH = housingIs15(l.basic, l.housing) ? (full ? `F${r}*15%` : `H${r}*15%`) : `AL${r}/30*G${r}`;
      sh.cell(`I${r}`, { f: fH, v: c.housingE }, rowStyle(l, { numFmt: MONEY }));
      sh.cell(`J${r}`, { f: `AM${r}/30*G${r}`, v: c.transportE }, rowStyle(l, { numFmt: MONEY }));
      sh.cell(`K${r}`, nz(c.nature), rowStyle(l, { numFmt: MONEY }));
      sh.cell(`L${r}`, nz(c.ot), rowStyle(l, { numFmt: MONEY }));
      sh.cell(`M${r}`, { f: `SUM(H${r}:L${r})`, v: c.total }, rowStyle(l, { numFmt: MONEY }));
      sh.cell(`N${r}`, nz(c.part), rowStyle(l, { numFmt: MONEY }));
      insCell(sh, `O${r}`, c.insMode, c.ins, c.insMode === 'prorated' ? `(H${r}+I${r})*${pct(c.rate)}` : null, l, 'التأمينات');
      insCell(sh, `P${r}`, c.sanedMode, c.saned, c.sanedMode === 'prorated' ? `(H${r}+I${r})*${pct(c.sanedRate)}` : null, l, 'ساند');
      sh.cell(`Q${r}`, { f: `N${r}+O${r}+P${r}`, v: c.ded }, rowStyle(l, { numFmt: MONEY }));
      sh.cell(`R${r}`, { f: `M${r}-Q${r}`, v: c.net }, rowStyle(l, { numFmt: MONEY }));
      if (l.note) sh.cell(`S${r}`, l.note, { font: { name: 'Arabic Transparent', sz: 9, color: NAVY }, align: { h: 'right', wrap: false } });
      sh.cell(`AL${r}`, roundHalfUp(l.housing || 0), { numFmt: '0' });
      sh.cell(`AM${r}`, l.transport || 0, { numFmt: '0' });
      r += 1;
    });
  }
  return wb.build();
}

// ---------- ملف البنك ----------
/** صفوف ملف البنك بترتيب البنك: [A صافي, B آيبان, C الاسم بالإنجليزي, D البنك, E salary, F, G, H, I, J الهوية] */
// من صافيها صفر (لم تداوم أو لا يُصرف لها هذا الشهر) تبقى في المسير ولا تُحوَّل في ملف البنك
export function bankRows(lines) {
  return [...lines].filter((l) => l.calc.bank.A !== 0).sort((a, b) => (a.bank_sort ?? 1e9) - (b.bank_sort ?? 1e9) || msirOrder(a, b)).map((l) => {
    const b = l.calc.bank; const nid = String(l.national_id || '').trim();
    return [b.A, normIban(l.iban), nameEnClean(l.name_en), String(l.bank_code || '').trim().toUpperCase(), 'salary', b.F, b.G, b.H, b.I, /^\d+$/.test(nid) ? Number(nid) : nid];
  });
}
/** مشاكل تمنع رفع ملف البنك: خانات فارغة أو آيبان غير صحيح */
export function bankProblems(lines) {
  const out = [];
  for (const l of lines) {
    if (l.calc.bank.A === 0) continue; // لا تدخل ملف البنك
    const p = [];
    if (!/^SA\d{22}$/.test(normIban(l.iban))) p.push('الآيبان');
    if (!nameEnClean(l.name_en)) p.push('الاسم بالإنجليزي');
    if (!/^[A-Z]{4}$/.test(String(l.bank_code || '').trim().toUpperCase())) p.push('رمز البنك');
    if (!/^\d{10}$/.test(String(l.national_id || ''))) p.push('رقم الهوية');
    if (l.calc.bank.A < 0) p.push('الصافي سالب');
    if (p.length) out.push({ nid: l.national_id, name: l.name_ar, missing: p });
  }
  return out;
}
/** ملف البنك: ورقة واحدة "ورقة1" من اليسار لليمين، بدون صف عناوين، القيم فقط من A إلى J */
export function buildBank(lines) {
  const ws = XLSX.utils.aoa_to_sheet(bankRows(lines));
  ws['!cols'] = [{ wch: 10 }, { wch: 34 }, { wch: 35 }, { wch: 8 }, { wch: 8 }, { wch: 9 }, { wch: 9 }, { wch: 9 }, { wch: 9 }, { wch: 14 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'ورقة1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', bookSST: true, compression: true });
}

// ---------- بيان رواتب الموظفات ----------
export function buildBayan(period, lines, { order, title, brand = true } = {}) {
  const model = bayanModel(lines, { order });
  const wb = new RichBook({ defaultFont: { name: 'Arial', sz: 11 } });
  const ACC = '_(* #,##0_);_(* \\(#,##0\\);_(* "-"??_);_(@_)';
  const sh = wb.sheet('ورقة1', { rtl: true, gridlines: true, cols: [null, 5.6, 26.75, 10.2, 10], fitWidth: true, center: true });
  const f = (o = {}) => ({ name: 'Arial', sz: 11, ...o });
  const S = {
    title: { font: f({ b: true, sz: 9, color: NAVY }), align: { h: 'center', v: 'center', wrap: true } },
    sec: { font: f({ b: true, sz: 12, color: NAVY }), border: 'thin', align: { h: 'center' } },
    sec2: { font: f({ b: true, sz: 11, color: NAVY }), border: 'thin', align: { h: 'center' } },
    hdr: { font: f({ b: true, sz: 10, color: NAVY }), border: 'thin', align: { h: 'center' } },
    no: { font: f(), border: 'thin', align: { h: 'center', v: 'center' } },
    name: { font: f(), border: 'thin', align: { h: 'right', v: 'center' } },
    amt: { font: f(), border: 'thin', numFmt: ACC, align: { h: 'right', v: 'center' } },
    city: { font: f(), border: 'thin', align: { h: 'center', v: 'center' } },
    cityMissing: { font: f(), border: 'thin', fill: 'FFFF00', align: { h: 'center', v: 'center' } },
    totL: { font: f({ b: true }), fill: 'DEEBF7', border: 'thin', align: { h: 'center', v: 'center' } },
    totV: { font: f({ b: true }), border: 'thin', numFmt: ACC, align: { h: 'right', v: 'center' } },
    dash: { font: f(), border: 'thin', align: { h: 'center' } },
  };
  sh.merge('B2:D3', title || `بيان بمبالغ رواتب موظفات جمعية حماية الأسرة الخيرية عن شهر ${monthName(period)} ${yearOf(period)} م`, S.title);
  sh.height(2, 18); sh.height(3, 18);
  let r = 5; let serial = 0; const totals = {}; const rowOf = new Map();
  model.sections.forEach((s, si) => {
    sh.merge(`B${r}:D${r}`, s.label, si === 0 ? S.sec : S.sec2);
    if (s.key === 'shelter_cases') sh.cell(`E${r}`, 'المدينة', S.hdr);
    else if (s.key === 'shelter') sh.cell(`E${r}`, '-', S.dash);
    r += 1;
    if (si === 0) { sh.cell(`B${r}`, 'م', S.hdr); sh.cell(`C${r}`, 'الإسم', S.hdr); sh.cell(`D${r}`, 'الراتب ', S.hdr); r += 1; }
    const first = r;
    for (const row of s.rows) {
      serial += 1;
      sh.cell(`B${r}`, serial, S.no); sh.cell(`C${r}`, row.name, S.name); sh.cell(`D${r}`, row.amount, S.amt);
      if (s.city) sh.cell(`E${r}`, row.city || null, row.city ? S.city : S.cityMissing);
      rowOf.set(row, r);
      r += 1;
    }
    sh.merge(`B${r}:C${r}`, 'الإجمالي', S.totL);
    sh.cell(`D${r}`, s.rows.length ? { f: `SUM(D${first}:D${r - 1})`, v: s.total } : 0, S.totV);
    if (s.city) sh.cell(`E${r}`, '-', S.dash);
    totals[s.key] = { row: r, first, last: r - 1 };
    r += 1;
  });
  sh.merge(`B${r}:C${r}`, 'إجمالي الرواتب', S.totL);
  sh.cell(`D${r}`, { f: model.sections.map((s) => `D${totals[s.key].row}`).join('+'), v: model.grand }, S.totV);
  sh.cell(`E${r}`, '-', S.dash);
  r += 2;

  // إجمالي الرواتب حسب المدينة
  const shelter = model.sections.find((s) => s.key === 'shelter'); const T = totals.shelter;
  const range = (col) => `$${col}$${T.first}:$${col}$${Math.max(T.first, T.last)}`;
  sh.merge(`B${r}:D${r}`, 'إجمالي الرواتب حسب المدينة', S.sec); r += 1;
  sh.cell(`B${r}`, 'م', S.hdr); sh.cell(`C${r}`, 'المدينة / القسم', S.hdr); sh.cell(`D${r}`, 'الإجمالي', S.hdr); r += 1;
  const tFirst = r; let n = 0;
  const cases = model.sections.find((s) => s.key === 'shelter_cases');
  const hq = model.sections.find((s) => s.key === 'hq_cases');
  for (const row of model.table) {
    n += 1;
    let fx;
    if (row.kind === 'city') {
      const aid = shelter.rows.filter((x) => x.aid && x.city === row.city).map((x) => `-D${rowOf.get(x)}`).join('');
      fx = shelter.rows.length ? `SUMIF(${range('E')},C${r},${range('D')})${aid}` : '0';
    } else if (row.kind === 'case') fx = `D${rowOf.get(cases.rows.find((x) => x.nid === row.nid))}`;
    else if (row.kind === 'admin') fx = `D${totals.admin.row}`;
    else if (row.kind === 'activity') fx = `D${totals.activity.row}`;
    else {
      const cells = [...shelter.rows.filter((x) => x.aid), ...hq.rows].map((x) => `D${rowOf.get(x)}`);
      fx = cells.length ? cells.join('+') : '0';
    }
    sh.cell(`B${r}`, n, S.no); sh.cell(`C${r}`, row.label, S.name); sh.cell(`D${r}`, { f: fx, v: row.amount }, S.amt);
    r += 1;
  }
  sh.merge(`B${r}:C${r}`, 'الإجمالي', S.totL);
  sh.cell(`D${r}`, { f: `SUM(D${tFirst}:D${r - 1})`, v: model.tableTotal }, S.totV);
  sh.opt.printArea = `B2:E${r}`;
  return { buf: wb.build({ brand }), model };
}
