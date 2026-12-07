// ملف Excel للتسوية البنكية: الإيرادات، المطابقة، الاختلافات، كشف البنك، قيود
import { RichBook } from '../../xlsxRich.js';
import { monthName, yearOf } from '../common.js';

const NAVY = '1F3864';
const T = {
  title: { font: { b: true, sz: 14, color: NAVY }, align: { h: 'center', v: 'center', rtl: true } },
  sub: { font: { b: true, sz: 11, color: NAVY }, align: { h: 'right', v: 'center', rtl: true } },
  note: { font: { sz: 10, i: true, color: '595959' }, align: { h: 'right', v: 'center', wrap: true, rtl: true } },
  head: { font: { b: true, color: NAVY }, fill: 'DDEBF7', border: 'thin', align: { h: 'center', v: 'center', wrap: true, rtl: true } },
  text: { border: 'thin', align: { h: 'right', v: 'center', wrap: true, rtl: true } },
  center: { border: 'thin', align: { h: 'center', v: 'center' } },
  money: { border: 'thin', numFmt: '#,##0.00', align: { h: 'center', v: 'center' } },
  totText: { font: { b: true, color: NAVY }, fill: 'DDEBF7', border: 'thin', align: { h: 'right', v: 'center', rtl: true } },
  totMoney: { font: { b: true, color: NAVY }, fill: 'DDEBF7', border: 'thin', numFmt: '#,##0.00', align: { h: 'center', v: 'center' } },
  totCenter: { font: { b: true, color: NAVY }, fill: 'DDEBF7', border: 'thin', align: { h: 'center', v: 'center' } },
};

export const fileNameFor = (period, bankName = 'بنك البلاد') => `التسوية البنكية - ${bankName} - ${monthName(period)} ${yearOf(period)}.xlsx`;

/**
 * يكتب جدولاً بدءاً من الصف r (العمود B). cols: [{ h: 'العنوان', k: (row) => قيمة, t: 'text'|'money'|'center' }]
 * يُرجع رقم الصف التالي بعد الجدول.
 */
function table(sh, r, cols, rows, { total } = {}) {
  cols.forEach((c, j) => sh.cell([r, 1 + j], c.h, T.head));
  sh.height(r, 30);
  let i = r + 1;
  for (const row of rows) {
    cols.forEach((c, j) => { const v = c.k(row); sh.cell([i, 1 + j], v ?? '', T[c.t || 'text']); });
    i++;
  }
  if (!rows.length) { sh.merge(`B${i}:${String.fromCharCode(65 + cols.length)}${i}`, 'لا يوجد', T.center); i++; }
  if (total) {
    cols.forEach((c, j) => {
      const v = total[j];
      const t = c.t === 'money' ? T.totMoney : c.t === 'center' ? T.totCenter : T.totText;
      sh.cell([i, 1 + j], v ?? '', t);
    });
    i++;
  }
  return i + 1;
}

let BANK_NAME = 'بنك البلاد';
function header(sh, period, title, lastCol) {
  sh.merge(`B2:${lastCol}2`, title, T.title);
  sh.height(2, 24);
  sh.merge(`B3:${lastCol}3`, `${BANK_NAME} — شهر ${monthName(period)} ${yearOf(period)}`, { ...T.sub, align: { h: 'center', v: 'center', rtl: true } });
  return 5;
}

const section = (sh, r, text, lastCol) => { sh.merge(`B${r}:${lastCol}${r}`, text, T.sub); return r + 1; };

/** يبني ملف Excel من تقرير التسوية والملفين المقروءين */
export function bankRecXlsx(period, rep, bank, qoyod) {
  BANK_NAME = rep.profile?.bank || 'بنك البلاد';
  const wb = new RichBook({ defaultFont: { name: 'Arial', sz: 11 } });

  // ---- الإيرادات ----
  {
    const sh = wb.sheet('الإيرادات', { rtl: true, gridlines: false, cols: [2, 46, 14, 22, 18], fitWidth: true, footer: 'صفحة &P من &N', center: true });
    let r = header(sh, period, 'تصنيف إيرادات كشف البنك', 'E');
    r = table(sh, r, [
      { h: 'البند', k: (x) => x.label },
      { h: 'عدد العمليات', k: (x) => (x.count ? x.count : 'لا يوجد'), t: 'center' },
      { h: 'إجمالي الإيرادات (ريال)', k: (x) => (x.amount == null ? 'لا يوجد' : x.amount), t: 'money' },
      { h: 'تاريخ آخر إيراد', k: (x) => x.last || '—', t: 'center' },
    ], rep.revenue.rows, { total: ['الإجمالي', rep.revenue.total.count, rep.revenue.total.amount, rep.revenue.total.last] });
    if (rep.revenue.custody.count) {
      sh.cell([r, 1], 'إرجاع عهد (مستبعد من الإيرادات)', T.text).cell([r, 2], rep.revenue.custody.count, T.center).cell([r, 3], rep.revenue.custody.amount, T.money).cell([r, 4], '', T.center);
      r += 2;
    }
    // الإيرادات الكبيرة المفصولة ببياناتها
    const bigRows = rep.revenue.rows.filter((x) => x.kind === 'big').map((x) => x.rows[0]);
    if (bigRows.length) {
      r = section(sh, r, `الإيرادات التي تبلغ ${Number(rep.profile?.big || 5000).toLocaleString('en-US')} فأكثر — بياناتها`, 'E');
      r = table(sh, r, [
        { h: 'التاريخ', k: (b) => b.date, t: 'center' },
        { h: 'المرسل / البيان', k: (b) => [b.name, b.desc].filter(Boolean).join(' — ') },
        { h: 'المرجع', k: (b) => b.ref, t: 'center' },
        { h: 'المبلغ', k: (b) => b.credit, t: 'money' },
      ], bigRows);
    }
    // اشتراكات العضوية: مطابقة السندات بكشف البنك
    const M = rep.membership;
    if (M) {
      r = section(sh, r, `اشتراكات العضوية: ${M.matched.length} سند طوبق بإيداع في البنك`, 'E');
      r = table(sh, r, [
        { h: 'رقم السند', k: (p) => p.v.number, t: 'center' },
        { h: 'العضو', k: (p) => p.v.member_name },
        { h: 'تاريخ البنك', k: (p) => p.b.date, t: 'center' },
        { h: 'المبلغ', k: (p) => p.b.credit, t: 'money' },
      ], M.matched);
      if (M.voucherOnly.length) {
        r = section(sh, r, 'سندات بالتحويل أو الشيك لم يُعثر على إيداعها في الكشف', 'E');
        r = table(sh, r, [
          { h: 'رقم السند', k: (v) => v.number, t: 'center' },
          { h: 'العضو', k: (v) => v.member_name },
          { h: 'التاريخ', k: (v) => v.pay_date || v.date, t: 'center' },
          { h: 'المبلغ', k: (v) => v.amount, t: 'money' },
        ], M.voucherOnly);
      }
      if (M.bankOnly.length) {
        r = section(sh, r, 'إيداعات تذكر العضوية بلا سند اشتراك', 'E');
        r = table(sh, r, [
          { h: 'التاريخ', k: (b) => b.date, t: 'center' },
          { h: 'المرسل / البيان', k: (b) => [b.name, b.desc].filter(Boolean).join(' — ') },
          { h: 'المرجع', k: (b) => b.ref, t: 'center' },
          { h: 'المبلغ', k: (b) => b.credit, t: 'money' },
        ], M.bankOnly);
      }
    }
    const e = rep.equation;
    r = section(sh, r, 'الرصيد الافتتاحي + الإيرادات − المصروفات = الرصيد الختامي', 'E');
    r = table(sh, r, [{ h: 'البيان', k: (x) => x[0] }, { h: 'المبلغ', k: (x) => x[1], t: 'money' }], [
      ['الرصيد الافتتاحي', e.opening], ['الإيرادات', e.revenue], ...(e.custody ? [['إرجاع عهد', e.custody]] : []), ['المصروفات', e.expenses],
      ['الرصيد الختامي المحسوب', e.computed], ['رصيد الإغلاق في كشف البنك', e.closing],
    ]);
    sh.merge(`B${r}:E${r}`, e.ok ? 'المعادلة متوازنة.' : `المعادلة غير متوازنة: الفرق ${(Math.round(((e.closing ?? 0) - e.computed) * 100) / 100).toFixed(2)}`, T.note);
  }

  // ---- المطابقة ----
  {
    const sh = wb.sheet('المطابقة', { rtl: true, gridlines: false, cols: [2, 12, 40, 12, 40, 16, 16, 14], freeze: 'B6', autoFilter: `B5:H${5 + rep.expenses.pairs.length}`, landscape: true, fitWidth: true, footer: 'صفحة &P من &N' });
    header(sh, period, 'مطابقة المصروفات: قيود ↔ البنك', 'H');
    const kind = { name: 'بالاسم', nameless: 'بالمبلغ والتاريخ (بدون اسم)', other: 'المستفيد مختلف' };
    table(sh, 5, [
      { h: 'تاريخ قيود', k: (p) => p.q.date, t: 'center' },
      { h: 'البيان في قيود', k: (p) => p.q.short },
      { h: 'تاريخ البنك', k: (p) => p.b.date, t: 'center' },
      { h: 'المستفيد في البنك', k: (p) => p.b.label },
      { h: 'المبلغ', k: (p) => p.q.credit, t: 'money' },
      { h: 'طريقة المطابقة', k: (p) => kind[p.kind], t: 'center' },
      { h: 'رقم القيد', k: (p) => p.q.ref, t: 'center' },
    ], [...rep.expenses.pairs].sort((a, b) => a.b.date.localeCompare(b.b.date) || a.b.i - b.b.i),
    { total: ['', 'الإجمالي', '', `${rep.expenses.pairs.length} عملية`, rep.expenses.pairs.reduce((s, p) => s + p.q.credit, 0), '', ''] });
  }

  // ---- الاختلافات ----
  {
    const sh = wb.sheet('الاختلافات', { rtl: true, gridlines: false, cols: [2, 44, 18, 18, 18, 16], fitWidth: true, footer: 'صفحة &P من &N' });
    let r = header(sh, period, 'الاختلافات بين كشف البنك وقيود', 'F');
    const x = rep.expenses;
    r = section(sh, r, `الفرق في المصروفات: ${x.diff.toLocaleString('en-US', { minimumFractionDigits: 2 })}`, 'F');
    r = table(sh, r, [{ h: 'البيان', k: (b) => (b.sign ? `${b.sign} ${b.label}` : b.label) }, { h: 'المبلغ', k: (b) => b.amount, t: 'money' }], x.bridge);
    r = section(sh, r, 'مقارنة البنك وقيود', 'F');
    r = table(sh, r, [{ h: 'البند', k: (c) => c.label }, { h: 'البنك', k: (c) => c.bank, t: 'money' }, { h: 'قيود', k: (c) => c.qoyod, t: 'money' }, { h: 'الفرق', k: (c) => c.diff, t: 'money' }], rep.comparison);
    r = section(sh, r, 'عمليات في البنك وغير موجودة في قيود', 'F');
    r = table(sh, r, [{ h: 'المستفيد / الوصف', k: (b) => `${b.label}${b.desc ? ` — ${b.desc}` : ''}` }, { h: 'التاريخ', k: (b) => b.date, t: 'center' }, { h: 'المبلغ', k: (b) => -b.debit, t: 'money' }, { h: 'النوع', k: (b) => (b.fee ? 'رسوم بنكية' : 'تحويل'), t: 'center' }],
      [...rep.bankOnly.map((b) => ({ ...b, fee: false })), ...rep.fees.map((b) => ({ ...b, fee: true }))]);
    const E = rep.errors;
    r = section(sh, r, 'أخطاء في قيود', 'F');
    r = table(sh, r, [{ h: 'البيان', k: (e) => e.text }, { h: 'التاريخ', k: (e) => e.date, t: 'center' }, { h: 'قيود', k: (e) => e.q, t: 'money' }, { h: 'البنك', k: (e) => e.b, t: 'money' }, { h: 'رقم القيد', k: (e) => e.ref, t: 'center' }], [
      ...E.duplicates.map((d) => ({ text: `قيد مكرر: ${d.line.short}`, date: d.line.date, q: d.line.credit, b: '', ref: d.line.ref })),
      ...E.qoyodOnly.map((l) => ({ text: `مسجل في قيود وغير موجود في البنك: ${l.short}`, date: l.date, q: l.credit, b: '', ref: l.ref })),
      ...E.amountDiffs.map((a) => ({ text: `سند بمبلغ مختلف: ${a.q.short}`, date: a.q.date, q: a.q.credit, b: -a.b.debit, ref: a.q.ref })),
      ...E.noDeposit.map((n) => ({ text: `إيداع في قيود بلا إيداع مطابق في البنك: ${n.line.short}`, date: n.line.date, q: n.line.debit, b: '', ref: n.line.ref })),
    ]);
    const N = rep.nonTotal;
    r = section(sh, r, 'اختلافات لا تغيّر الإجمالي — المستفيد', 'F');
    r = table(sh, r, [{ h: 'البيان في قيود', k: (b) => b.q.short }, { h: 'المستفيد في البنك', k: (b) => b.bankName }, { h: 'المبلغ', k: (b) => b.amount, t: 'money' }, { h: 'تاريخ البنك', k: (b) => b.date, t: 'center' }], N.beneficiary);
    r = section(sh, r, 'اختلافات لا تغيّر الإجمالي — التاريخ', 'F');
    r = table(sh, r, [{ h: 'البيان', k: (d) => d.text }, { h: 'المبلغ', k: (d) => d.amount, t: 'money' }, { h: 'تاريخ البنك', k: (d) => d.bankDate, t: 'center' }, { h: 'تاريخ قيود', k: (d) => d.qoyodDate, t: 'center' }], N.dates);
    r = section(sh, r, 'قيود مجمعة', 'F');
    r = table(sh, r, [{ h: 'البند', k: (b) => b.label }, { h: 'عمليات البنك', k: (b) => b.bankCount, t: 'center' }, { h: 'قيود', k: (b) => b.qoyodCount, t: 'center' }, { h: 'المبلغ', k: (b) => b.amount, t: 'money' }],
      [...N.batches, ...N.feeBatches.map((f) => ({ label: `رسوم بنكية: ${f.q.short}`, bankCount: f.rows.length, qoyodCount: 1, amount: f.amount }))]);
    r = section(sh, r, 'مقارنة الإيرادات حسب البند', 'F');
    r = table(sh, r, [{ h: 'البند', k: (c) => c.label }, { h: 'البنك', k: (c) => c.bank, t: 'money' }, { h: 'قيود', k: (c) => c.qoyod, t: 'money' }, { h: 'الفرق', k: (c) => c.diff, t: 'money' }], rep.revCompare);
    r = section(sh, r, 'ملاحظات إضافية', 'F');
    for (const n of rep.notes) { sh.merge(`B${r}:F${r}`, n, T.note); r++; }
    r++;
    r = section(sh, r, 'ملخص التسوية بالشكل المعتاد (إضافي)', 'F');
    const S = rep.standard;
    r = table(sh, r, [{ h: 'البيان', k: (x) => x.label }, { h: 'المبلغ', k: (x) => x.amount, t: 'money' }], S.bank, { total: ['الرصيد المعدل حسب البنك', S.adjBank] });
    r = table(sh, r, [{ h: 'البيان', k: (x) => x.label }, { h: 'المبلغ', k: (x) => x.amount, t: 'money' }], S.books, { total: ['الرصيد المعدل حسب الدفاتر', S.adjBooks] });
    sh.merge(`B${r}:F${r}`, S.diff ? `فرق غير مفسر: ${S.diff}` : 'الرصيدان المعدلان متساويان.', T.note);
  }

  // ---- كشف البنك ----
  {
    const rows = bank.rows;
    const sh = wb.sheet('كشف البنك', { rtl: true, gridlines: false, cols: [2, 12, 14, 14, 16, 50, 24, 20], freeze: 'B6', autoFilter: `B5:H${5 + rows.length}`, landscape: true, fitWidth: true, footer: 'صفحة &P من &N' });
    header(sh, period, `كشف عمليات ${BANK_NAME} — من ${bank.meta.from || ''} إلى ${bank.meta.to || ''}`, 'H');
    sh.merge('B4:H4', `الرصيد الافتتاحي ${bank.meta.opening ?? ''} — رصيد الإغلاق ${bank.meta.closing ?? ''}`, T.note);
    table(sh, 5, [
      { h: 'التاريخ', k: (b) => b.date, t: 'center' }, { h: 'دائن', k: (b) => b.credit || '', t: 'money' }, { h: 'مدين', k: (b) => (b.debit ? -b.debit : ''), t: 'money' },
      { h: 'الرصيد', k: (b) => b.balance, t: 'money' }, { h: 'التفاصيل', k: (b) => b.details }, { h: 'الوصف', k: (b) => b.desc }, { h: 'رقم المرجع', k: (b) => b.ref, t: 'center' },
    ], rows, { total: ['الإجمالي', bank.checks.credits, bank.checks.debits, '', `${rows.length} عملية`, '', ''] });
  }

  // ---- قيود ----
  {
    const lines = qoyod.lines;
    const sh = wb.sheet('قيود', { rtl: true, gridlines: false, cols: [2, 12, 12, 50, 12, 16, 16, 16, 22], freeze: 'B6', autoFilter: `B5:I${5 + lines.length}`, landscape: true, fitWidth: true, footer: 'صفحة &P من &N' });
    header(sh, period, `كشف حساب ${qoyod.accountCode || ''} ${qoyod.account || ''} من قيود`, 'I');
    sh.merge('B4:I4', `الرصيد الافتتاحي ${qoyod.opening ?? ''} — الرصيد الختامي ${qoyod.closing ?? ''}`, T.note);
    const st = new Map();
    for (const p of rep.expenses.pairs) st.set(p.q.i, 'مطابق');
    for (const p of rep.incPairs) st.set(p.q.i, 'مطابق');
    for (const d of rep.errors.duplicates) st.set(d.line.i, 'مكرر');
    for (const l of rep.errors.qoyodOnly) st.set(l.i, 'غير موجود في البنك');
    for (const a of rep.errors.amountDiffs) st.set(a.q.i, 'مبلغ مختلف');
    for (const f of rep.nonTotal.feeBatches) st.set(f.q.i, 'رسوم مجمعة');
    for (const n of rep.errors.noDeposit) st.set(n.line.i, 'بلا إيداع في البنك');
    table(sh, 5, [
      { h: 'التاريخ', k: (l) => l.date, t: 'center' }, { h: 'النوع', k: (l) => l.type, t: 'center' }, { h: 'وصف العملية', k: (l) => l.short },
      { h: 'المرجع', k: (l) => l.ref, t: 'center' }, { h: 'مدين', k: (l) => l.debit || '', t: 'money' }, { h: 'دائن', k: (l) => l.credit || '', t: 'money' },
      { h: 'الرصيد', k: (l) => l.balance, t: 'money' }, { h: 'المطابقة', k: (l) => st.get(l.i) || (l.debit ? 'إيراد (بالبند)' : ''), t: 'center' },
    ], lines, { total: ['الإجمالي', '', `${lines.length} سطر`, '', qoyod.checks.debit, qoyod.checks.credit, '', ''] });
  }
  return wb.build();
}
