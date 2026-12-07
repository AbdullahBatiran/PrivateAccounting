// ملف Excel «بيان حراسات وعاملات الصقور» بنفس التصميم المعتمد (ورقة واحدة «البيان»، يمين لليسار، فلتر بالمدينة والفئة)
import { RichBook } from '../../xlsxRich.js';
import { monthName, yearOf } from '../common.js';
import { ORG, VENDOR, buildStatement } from './calc.js';

const NAVY = '1F3864'; const HEAD = 'DDEBF7'; const TOTAL = 'BDD7EE'; const GRAND = '9BC2E6'; const SECT = 'F2F2F2'; const GREY = '595959';
const NUM = '#,##0.00';
const C = { h: 'center', v: 'center' };
const st = {
  title: { font: { b: true, sz: 14, color: NAVY }, align: C },
  sub: { font: { sz: 10, color: GREY }, align: C },
  hint: { font: { sz: 9, color: GREY }, align: C },
  head: { font: { b: true }, fill: HEAD, border: 'thin', align: { ...C, wrap: true } },
  band: { font: { b: true, sz: 12, color: NAVY }, fill: SECT, border: 'thin', align: C },
  cellC: { border: 'thin', align: C },
  cellR: { border: 'thin', align: { v: 'center' } },
  num: { border: 'thin', numFmt: NUM, align: { v: 'center' } },
  note: { border: 'thin', font: { sz: 9 }, align: { v: 'center', wrap: true } },
  catSmall: { border: 'thin', font: { sz: 9 }, align: C },
  pct: { border: 'thin', numFmt: '0.0%', align: C },
};
const totalSt = (extra = {}) => ({ font: { b: true, sz: 12 }, fill: TOTAL, border: 'medium', align: C, ...extra });
const grandSt = (extra = {}) => ({ font: { b: true, sz: 12 }, fill: GRAND, border: 'thick', align: C, ...extra });
const recSt = (extra = {}) => ({ font: { sz: 9, i: true, color: GREY }, border: 'thin', align: C, ...extra });
const r2 = (n) => Math.round(n * 100) / 100;
const quote = (s) => `"${String(s).replace(/"/g, '""')}"`;

/** «شهر نوفمبر 2026 م (الدفعة الأولى)» */
export function monthLabel(period, label) {
  return `شهر ${monthName(period)} ${yearOf(period)} م${label ? ` (${label})` : ''}`;
}
export function fileName(period, label) {
  return `بيان حراسات وعاملات الصقور لشهر ${monthName(period)} ${yearOf(period)}${label ? ` (${label})` : ''}.xlsx`;
}

/** payment: { period, label, invoices: [...] } → { name, buf, data } */
export function buildGuardsWorkbook(payment) {
  const data = buildStatement(payment.invoices);
  const ml = monthLabel(payment.period, payment.label);
  const wb = new RichBook({ defaultFont: { name: 'Arial', sz: 11 } });
  const hdrRow = 6; const first = 7; const n = Math.max(1, data.rows.length); const last = first + n - 1;
  const sh = wb.sheet('البيان', {
    rtl: true, gridlines: false, cols: [2, 5, 17, 17, 11, 17, 15, 17, 13, 46], freeze: 'A7',
    autoFilter: `B${hdrRow}:J${last}`, landscape: true, fitWidth: true, center: true, footer: 'صفحة &P من &N',
  });

  // ---- العنوان ----
  sh.merge('B2:J2', `بيان برواتب الحراسات الأمنية وعاملات النظافة لـ ${ORG} عن ${ml}`, st.title); sh.height(2, 30);
  const invList = data.invoices.map((i) => `فاتورة رقم ${i.no} بتاريخ ${i.date}`).join(' ، ');
  sh.merge('B3:J3', `المورد: ${VENDOR} — ${invList}`, st.sub);
  sh.merge('B4:J4', 'للفلترة: اضغط سهم الفلتر بجوار عنوان (المدينة) أو (الفئة) واختر ما تريد؛ صف الإجمالي أسفل الجدول يتغير تلقائيًا ليعرض المبلغ قبل الضريبة وبعدها للمدن المختارة.', st.hint);

  // ---- الجدول الرئيسي (قابل للفلترة) ----
  const header = (row, labels, mergeDE = false) => {
    labels.forEach((t, i) => sh.cell([row, 1 + i], t, st.head));
    if (mergeDE) sh.merge(`D${row}:E${row}`, undefined, st.head);
    sh.height(row, 34);
  };
  header(hdrRow, ['م', 'المدينة', 'الفئة', 'عدد الموظفات', 'المبلغ قبل الضريبة', 'ضريبة القيمة المضافة 15%', 'الإجمالي شامل الضريبة', 'رقم الفاتورة', 'ملاحظات']);
  data.rows.forEach((x, i) => {
    const r = first + i;
    sh.cell(`B${r}`, x.seq, st.cellC).cell(`C${r}`, x.city, st.cellC).cell(`D${r}`, x.catLabel, st.cellC).cell(`E${r}`, x.qty, st.cellC)
      .cell(`F${r}`, x.amount, st.num).cell(`G${r}`, x.vat, st.num).cell(`H${r}`, { f: `F${r}+G${r}`, v: x.total }, st.num)
      .cell(`I${r}`, String(x.invoiceNo), st.cellC).cell(`J${r}`, x.note || null, st.note);
    const lines = Math.ceil((x.note || '').length / 60);
    sh.height(r, Math.max(18, lines * 13 + 4));
  });
  if (!data.rows.length) ['B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'].forEach((c) => sh.cell(`${c}${first}`, null, st.cellC));

  // صف فاصل صغير حتى لا يمتد الفلتر إلى صف الإجمالي
  let r = last + 1;
  sh.height(r, 5);
  r++;
  const T = data.totals;
  const rng = (c) => `${c}${first}:${c}${last}`;
  sh.merge(`B${r}:D${r}`, 'الإجمالي (يتغير حسب الفلتر)', totalSt());
  sh.cell(`E${r}`, { f: `SUBTOTAL(109,${rng('E')})`, v: T.table.qty }, totalSt());
  sh.cell(`F${r}`, { f: `SUBTOTAL(109,${rng('F')})`, v: T.table.amount }, totalSt({ numFmt: NUM }));
  sh.cell(`G${r}`, { f: `SUBTOTAL(109,${rng('G')})`, v: T.table.vat }, totalSt({ numFmt: NUM }));
  sh.cell(`H${r}`, { f: `SUBTOTAL(109,${rng('H')})`, v: T.table.total }, totalSt({ numFmt: NUM }));
  sh.merge(`I${r}:J${r}`, { f: `IF(SUBTOTAL(103,${rng('C')})=ROWS(${rng('C')}),"جميع المدن","مدن مختارة: "&SUBTOTAL(103,${rng('C')})&" من "&ROWS(${rng('C')})&" صفًا")`, v: 'جميع المدن' }, totalSt({ font: { b: true, sz: 10 } }));
  sh.height(r, 24);
  r += 2;

  // ---- ملخص الفواتير ----
  const band = (text) => { sh.merge(`B${r}:J${r}`, text, st.band); sh.height(r, 22); r++; };
  band(`ملخص فواتير ${ml} (كما وردت في الفواتير)`);
  header(r, ['م', 'رقم الفاتورة', 'تاريخ الفاتورة', '', 'المبلغ قبل الضريبة', 'ضريبة القيمة المضافة 15%', 'الإجمالي النهائي', 'طريقة السداد', 'نوع الفاتورة'], true);
  r++;
  const iFirst = r;
  data.invoices.forEach((inv, i) => {
    sh.cell(`B${r}`, i + 1, st.cellC).cell(`C${r}`, String(inv.no), st.cellC);
    sh.merge(`D${r}:E${r}`, String(inv.date), st.cellC);
    sh.cell(`F${r}`, inv.subtotal, st.num).cell(`G${r}`, inv.vat, st.num).cell(`H${r}`, inv.total, st.num)
      .cell(`I${r}`, inv.terms, st.cellC).cell(`J${r}`, inv.type, st.cellC);
    r++;
  });
  if (!data.invoices.length) { ['B', 'C', 'F', 'G', 'H', 'I', 'J'].forEach((c) => sh.cell(`${c}${r}`, null, st.cellC)); sh.merge(`D${r}:E${r}`, null, st.cellC); r++; }
  const iLast = r - 1;
  sh.merge(`B${r}:E${r}`, 'إجمالي الفواتير المدفوعة عن الشهر', grandSt());
  sh.cell(`F${r}`, { f: `SUM(F${iFirst}:F${iLast})`, v: T.invoices.subtotal }, grandSt({ numFmt: NUM }));
  sh.cell(`G${r}`, { f: `SUM(G${iFirst}:G${iLast})`, v: T.invoices.vat }, grandSt({ numFmt: NUM }));
  sh.cell(`H${r}`, { f: `SUM(H${iFirst}:H${iLast})`, v: T.invoices.total }, grandSt({ numFmt: NUM }));
  sh.merge(`I${r}:J${r}`, 'ريال سعودي', grandSt());
  sh.height(r, 24);
  const grandRow = r;
  r++;

  // سطر المطابقة (SUM عادي لا يتأثر بالفلتر)
  const diff = r2(T.table.total - T.invoices.total);
  sh.merge(`B${r}:E${r}`, 'المطابقة: مجموع جدول المدن أعلاه (بدون فلتر)', recSt());
  sh.cell(`F${r}`, { f: `SUM(${rng('F')})`, v: T.table.amount }, recSt({ numFmt: NUM }));
  sh.cell(`G${r}`, { f: `SUM(${rng('G')})`, v: T.table.vat }, recSt({ numFmt: NUM }));
  sh.cell(`H${r}`, { f: `SUM(${rng('H')})`, v: T.table.total }, recSt({ numFmt: NUM }));
  sh.merge(`I${r}:J${r}`, { f: `IF(ROUND(H${r}-H${grandRow},2)=0,"مطابق لإجمالي الفواتير","فرق: "&TEXT(H${r}-H${grandRow},"0.00")&" ريال")`, v: diff === 0 ? 'مطابق لإجمالي الفواتير' : `فرق: ${diff.toFixed(2)} ريال` }, recSt());
  r += 2;

  // ---- إجمالي كل مدينة (جميع الفئات) بترتيب ثابت للمدن ----
  band(`إجمالي المدفوع لكل مدينة عن ${ml} (جميع الفئات معًا، بترتيب ثابت للمدن)`);
  header(r, ['م', 'المدينة', 'الفئات المشمولة', 'عدد الموظفات', 'المبلغ قبل الضريبة', 'ضريبة القيمة المضافة 15%', 'الإجمالي شامل الضريبة', 'النسبة من الإجمالي', '']);
  r++;
  const cFirst = r;
  const abs = (c) => `$${c}$${first}:$${c}$${last}`;
  data.cityTotals.forEach((t) => {
    // المدينة في الجدول الرئيسي كما في الفاتورة؛ هنا بالاسم الموحد، فتُجمع كل كتاباتها
    const crit = t.raws.length === 1 && t.raws[0] === t.city ? [`C${r}`] : t.raws.map(quote);
    const sumif = (c) => crit.map((k) => `SUMIF(${abs('C')},${k},${abs(c)})`).join('+');
    sh.cell(`B${r}`, t.seq, st.cellC).cell(`C${r}`, t.city, st.cellC).cell(`D${r}`, t.cats, st.catSmall)
      .cell(`E${r}`, { f: sumif('E'), v: t.qty }, st.cellC)
      .cell(`F${r}`, { f: sumif('F'), v: t.amount }, st.num)
      .cell(`G${r}`, { f: sumif('G'), v: t.vat }, st.num)
      .cell(`H${r}`, { f: `F${r}+G${r}`, v: t.total }, st.num)
      .cell(`I${r}`, { f: `IF($F$${grandRow}=0,0,F${r}/$F$${grandRow})`, v: t.share }, st.pct)
      .cell(`J${r}`, null, st.cellR);
    r++;
  });
  if (!data.cityTotals.length) { ['B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'].forEach((c) => sh.cell(`${c}${r}`, null, st.cellC)); r++; }
  const cLast = r - 1;
  const ct = (k) => data.cityTotals.reduce((s, x) => s + x[k], 0);
  const sumSt = (extra = {}) => ({ font: { b: true }, fill: TOTAL, border: 'thin', align: C, ...extra });
  sh.merge(`B${r}:D${r}`, 'إجمالي جميع المدن', sumSt());
  sh.cell(`E${r}`, { f: `SUM(E${cFirst}:E${cLast})`, v: ct('qty') }, sumSt());
  sh.cell(`F${r}`, { f: `SUM(F${cFirst}:F${cLast})`, v: r2(ct('amount')) }, sumSt({ numFmt: NUM }));
  sh.cell(`G${r}`, { f: `SUM(G${cFirst}:G${cLast})`, v: r2(ct('vat')) }, sumSt({ numFmt: NUM }));
  sh.cell(`H${r}`, { f: `SUM(H${cFirst}:H${cLast})`, v: r2(ct('total')) }, sumSt({ numFmt: NUM }));
  sh.cell(`I${r}`, { f: `SUM(I${cFirst}:I${cLast})`, v: ct('share') }, sumSt({ numFmt: '0.0%' }));
  sh.cell(`J${r}`, null, sumSt());
  r += 2;

  // ---- التوقيعات ----
  const sig = { font: { b: true }, align: C };
  sh.cell(`C${r}`, 'إعداد: المحاسب', sig).cell(`F${r}`, 'مراجعة: المدير المالي', sig).cell(`H${r}`, 'اعتماد: المدير التنفيذي', sig);
  r++;
  const sig2 = { font: { sz: 9 }, align: C };
  for (const c of ['C', 'F', 'H']) sh.cell(`${c}${r}`, 'التوقيع: ...................', sig2);
  sh.opt.printArea = `B2:J${r}`;

  return { name: fileName(payment.period, payment.label), buf: wb.build(), data, layout: { first, last, totalRow: last + 2, grandRow, recRow: grandRow + 1, cityFirst: cFirst, cityLast: cLast, lastRow: r } };
}
