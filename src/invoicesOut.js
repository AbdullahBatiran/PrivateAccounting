// ملفات Excel: فرز فواتير العهدة، وتقرير استرداد الضريبة الربعي
import { S, buildXlsx, newSheet } from './xlsxWriter.js';
import { KIND_LABELS, QUARTER_NAMES } from './invoices.js';
import { SCAN_LABELS } from './invoiceReader.js';

const EXCEL_EPOCH = 25569;
const serial = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000 + EXCEL_EPOCH : null);

/**
 * فرز العهدة: كل الفواتير ومحاضر الصرف مرتبة بالتاريخ.
 * الفاتورة الضريبية (فيها اسم الجمعية ورقمها الضريبي) بالأخضر، ومحضر الصرف بالأصفر.
 * الضريبة تُكتب للفاتورة الضريبية فقط. المجاميع وملخص العهدة معادلات.
 */
export function custodyXlsx(sub, sheet) {
  const sh = newSheet('الفواتير', [2, 5, 12, 28, 17, 16, 22, 13, 12, 13, 12, 7, 24, 34]);
  const C = { n: 1, date: 2, supplier: 3, vatNo: 4, invNo: 5, desc: 6, sub: 7, vat: 8, total: 9, type: 10, page: 11, file: 12, notes: 13 };
  sh.set(2, 1, { v: `فرز فواتير العهدة — ${sub.payee || ''} — ${sub.city_name} (إرسال #${sub.id})`, s: S.title }, 24);
  for (let c = 2; c <= 13; c++) sh.set(2, c, { s: S.title });
  sh.merges.push('B2:N3');
  ['#', 'التاريخ', 'اسم الشركة', 'الرقم الضريبي للمورد', 'رقم الفاتورة', 'الوصف', 'المبلغ قبل الضريبة', 'مبلغ الضريبة', 'الإجمالي', 'النوع', 'الصفحة', 'الملف', 'ملاحظات']
    .forEach((t, i) => sh.set(5, 1 + i, { v: t, s: S.head }, 30));
  let r = 6;
  sheet.rows.forEach((x, i) => {
    const fill = x.tax ? 'G' : x.kind === 'expense_record' ? 'Y' : '';
    const cell = fill === 'G' ? S.cellG : fill === 'Y' ? S.cellY : S.cell;
    const money = fill === 'G' ? S.moneyG : fill === 'Y' ? S.moneyY : S.money;
    const date = fill === 'G' ? S.dateG : fill === 'Y' ? S.dateY : S.date;
    const d = serial(x.date);
    sh.set(r, C.n, { v: i + 1, s: cell }, 22);
    sh.set(r, C.date, d ? { v: d, s: date } : { v: '', s: cell });
    sh.set(r, C.supplier, { v: x.kind === 'expense_record' ? '' : x.supplier_name, s: cell });
    sh.set(r, C.vatNo, { v: x.supplier_vat, s: cell });
    sh.set(r, C.invNo, { v: x.invoice_no, s: cell });
    sh.set(r, C.desc, { v: x.description, s: cell });
    sh.set(r, C.sub, x.tax ? { v: x.subtotal || Math.round((x.total - x.vat) * 100) / 100, s: money } : { v: '', s: cell });
    sh.set(r, C.vat, x.tax ? { v: x.vat, s: money } : { v: '', s: cell });
    sh.set(r, C.total, { v: x.total, s: money });
    sh.set(r, C.type, { v: x.kind === 'expense_record' ? KIND_LABELS.expense_record : x.tax ? (x.tax_ok ? 'فاتورة ضريبية (بقبول المشرفة)' : 'فاتورة ضريبية') : 'فاتورة غير ضريبية', s: cell });
    sh.set(r, C.page, { v: x.page, s: cell });
    sh.set(r, C.file, { v: x.file, s: cell });
    sh.set(r, C.notes, { v: x.scan ? `[تصوير ناقص: ${SCAN_LABELS[x.scan]}] ${x.notes}`.trim() : x.notes, s: cell });
    r++;
  });
  const last = Math.max(r - 1, 6);
  if (!sheet.rows.length) { for (let c = 1; c <= 13; c++) sh.set(r, c, { s: S.cell }, 22); r++; }
  sh.set(r, 1, { v: 'الإجمالي', s: S.total }, 24);
  for (let c = 2; c <= 13; c++) sh.set(r, c, { s: S.total });
  sh.merges.push(`B${r}:G${r}`);
  sh.set(r, C.sub, { f: `SUM(H6:H${last})`, v: 0, s: S.moneyT });
  sh.set(r, C.vat, { f: `SUM(I6:I${last})`, v: sheet.summary.vat, s: S.moneyT });
  sh.set(r, C.total, { f: `SUM(J6:J${last})`, v: sheet.summary.spent, s: S.moneyT });
  sh.set(r + 2, 2, { v: 'الأخضر: فاتورة ضريبية (عليها اسم الجمعية ورقمها الضريبي). الأصفر: محضر صرف بدون فاتورة.', s: S.note });

  // ملخص العهدة
  const sm = newSheet('ملخص العهدة', [2, 34, 18]);
  sm.set(2, 1, { v: 'ملخص العهدة', s: S.title }, 24);
  sm.set(2, 2, { s: S.title });
  sm.merges.push('B2:C3');
  const ref = "'الفواتير'!";
  const lines = [
    ['مبلغ العهدة', { v: sheet.summary.custody }],
    ['مجموع الفواتير', { f: `SUMIF(${ref}K6:K${last},"فاتورة*",${ref}J6:J${last})`, v: sheet.summary.invoices }],
    ['منها ضريبة القيمة المضافة (الفواتير الضريبية)', { f: `SUM(${ref}I6:I${last})`, v: sheet.summary.vat }],
    ['مجموع محاضر الصرف', { f: `SUMIF(${ref}K6:K${last},"محضر صرف",${ref}J6:J${last})`, v: sheet.summary.records }],
    ['إجمالي المصروف', { f: 'C6+C8', v: sheet.summary.spent }],
    ['المتبقي من العهدة (السالب: زاد المصروف على العهدة)', { f: 'C4-C9', v: sheet.summary.remaining }],
  ];
  lines.forEach(([label, val], i) => {
    sm.set(4 + i + (i >= 1 ? 1 : 0), 1, { v: label, s: i >= 4 ? S.total : S.name }, 24);
    sm.set(4 + i + (i >= 1 ? 1 : 0), 2, { ...val, s: i >= 4 ? S.moneyT : S.money });
  });
  if (!sheet.excluded?.length) return buildXlsx([sh, sm]);
  // الفواتير غير الضريبية المستبعدة لتجاوز مبلغ العهدة
  sm.set(12, 1, { v: `فواتير غير ضريبية مستبعدة لتجاوز العهدة (${sheet.excluded.length}) — في ورقة "المستبعدة"`, s: S.name }, 24);
  sm.set(12, 2, { v: sheet.summary.excludedTotal, s: S.moneyY });
  const ex = newSheet('المستبعدة', [2, 12, 28, 17, 22, 12, 34, 7]);
  ex.set(2, 1, { v: 'فواتير غير ضريبية مستبعدة: زاد المصروف على مبلغ العهدة', s: S.title }, 24);
  for (let c = 2; c <= 7; c++) ex.set(2, c, { s: S.title });
  ex.merges.push('B2:H3');
  ['التاريخ', 'اسم الشركة', 'رقم الفاتورة', 'الوصف', 'الإجمالي', 'السبب', 'الصفحة'].forEach((t, i) => ex.set(5, 1 + i, { v: t, s: S.head }, 26));
  let k = 6;
  for (const x of sheet.excluded) {
    const d = serial(x.date);
    ex.set(k, 1, d ? { v: d, s: S.date } : { v: '', s: S.cell }, 22);
    ex.set(k, 2, { v: x.supplier_name, s: S.cell }); ex.set(k, 3, { v: x.invoice_no, s: S.cell }); ex.set(k, 4, { v: x.description, s: S.cell });
    ex.set(k, 5, { v: x.total, s: S.money }); ex.set(k, 6, { v: nonTaxReason(x), s: S.cell }); ex.set(k, 7, { v: x.page, s: S.cell });
    k++;
  }
  ex.set(k, 4, { v: 'الإجمالي', s: S.total }, 22); ex.set(k, 5, { f: `SUM(F6:F${k - 1})`, v: sheet.summary.excludedTotal, s: S.moneyT });
  return buildXlsx([sh, sm, ex]);
}

/**
 * تقرير استرداد الضريبة (ورقة ضريبة المشتريات) بنفس أعمدة تقرير الجمعية:
 * مرجع الفاتورة، الوصف، اسم المورد، رقمه الضريبي، التاريخ، المجموع، الضريبة، وقبل الضريبة والنوع ون معادلات.
 * الفواتير غير الضريبية في ورقة منفصلة للاطلاع ولا تدخل المجاميع.
 */
export function vatXlsx(year, quarter, data) {
  const sh = newSheet('ضريبة المشتريات', [2, 18, 26, 34, 18, 12, 15, 14, 15, 9, 13, 18]);
  sh.set(2, 2, { v: `تقرير استرداد الضريبة لـ جمعية حماية الأسرة الخيرية (الربع ${QUARTER_NAMES[quarter - 1]}) ${year}م`, s: S.title }, 24);
  for (let c = 3; c <= 10; c++) sh.set(2, c, { s: S.title });
  sh.merges.push('C2:K3');
  ['مرجع الفاتورة', 'وصف الفاتورة', 'اسم العميل', 'الرقم الضريبي للعميل', 'تاريخ الإصدار', 'مجموع الفاتورة', 'مجموع الضريبة', 'الفاتورة قبل الضريبة', 'النوع', 'ن', 'الدار']
    .forEach((t, i) => sh.set(5, 1 + i, { v: t, s: S.head }, 30));
  let r = 6;
  for (const x of data.tax) {
    sh.set(r, 1, { v: x.invoice_no, s: S.cell }, 22);
    sh.set(r, 2, { v: x.description, s: S.cell });
    sh.set(r, 3, { v: x.supplier_name, s: S.cell });
    sh.set(r, 4, { v: x.supplier_vat, s: S.cell });
    const d = serial(x.date);
    sh.set(r, 5, d ? { v: d, s: x.dateGuessed ? S.dateY : S.date } : { v: '', s: S.cell });
    sh.set(r, 6, { v: x.total, s: S.money });
    sh.set(r, 7, { v: x.vat, s: S.money });
    sh.set(r, 8, { f: `G${r}-H${r}`, v: Math.round((x.total - x.vat) * 100) / 100, s: S.money });
    sh.set(r, 9, { f: `IF(I${r}<0,"sales return","sales")`, v: 'sales', s: S.cell });
    sh.set(r, 10, { f: `I${r}*0.15`, v: Math.round((x.total - x.vat) * 15) / 100, s: S.money });
    sh.set(r, 11, { v: `${x.city} — ${x.branch}`, s: S.cell });
    r++;
  }
  const last = Math.max(r - 1, 6);
  if (!data.tax.length) { for (let c = 1; c <= 11; c++) sh.set(r, c, { s: S.cell }, 22); r++; }
  sh.set(r, 1, { v: 'الإجمالي', s: S.total }, 24);
  for (let c = 2; c <= 11; c++) sh.set(r, c, { s: S.total });
  sh.merges.push(`B${r}:F${r}`);
  sh.set(r, 6, { f: `SUM(G6:G${last})`, v: data.totals.total, s: S.moneyT });
  sh.set(r, 7, { f: `SUM(H6:H${last})`, v: data.totals.vat, s: S.moneyT });
  sh.set(r, 8, { f: `SUM(I6:I${last})`, v: Math.round((data.totals.total - data.totals.vat) * 100) / 100, s: S.moneyT });
  sh.set(r, 10, { f: `SUM(K6:K${last})`, v: 0, s: S.moneyT });
  if (data.tax.some((x) => x.dateGuessed)) sh.set(r + 2, 2, { v: 'التاريخ المظلل بالأصفر لم يُقرأ من الفاتورة، وأُخذ من تاريخ التحويل في الرفع. راجعيه.', s: S.note });

  const nt = newSheet('غير ضريبية (لا تدخل)', [2, 12, 30, 18, 14, 14, 34, 22]);
  ['التاريخ', 'اسم الشركة', 'رقم الفاتورة', 'الإجمالي', 'الضريبة المكتوبة', 'السبب', 'الدار'].forEach((t, i) => nt.set(2, 1 + i, { v: t, s: S.head }, 28));
  let k = 3;
  for (const x of data.nonTax) {
    const d = serial(x.date);
    nt.set(k, 1, d ? { v: d, s: S.date } : { v: '', s: S.cell }, 22);
    nt.set(k, 2, { v: x.supplier_name, s: S.cell });
    nt.set(k, 3, { v: x.invoice_no, s: S.cell });
    nt.set(k, 4, { v: x.total, s: S.money });
    nt.set(k, 5, { v: x.vat, s: S.money });
    nt.set(k, 6, { v: nonTaxReason(x), s: S.cell });
    nt.set(k, 7, { v: `${x.city} — ${x.branch}`, s: S.cell });
    k++;
  }
  return buildXlsx([sh, nt]);
}

export function nonTaxReason(x) {
  if (!x.customer_name && !x.customer_vat) return 'فاتورة مبسطة: لا يظهر عليها اسم الجمعية ولا رقمها الضريبي';
  if (!x.customer_vat) return 'لا يظهر الرقم الضريبي للجمعية';
  if (!x.customer_name) return 'لا يظهر اسم الجمعية';
  return `بيانات المشتري لا تطابق الجمعية (${x.customer_name} — ${x.customer_vat})`;
}
