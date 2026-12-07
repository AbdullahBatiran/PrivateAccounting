// بيان حراسات وعاملات الصقور: تجميع بنود الفواتير بالفئة ثم المدينة، توزيع الضريبة، إجماليات المدن، والمطابقة
// المبالغ تؤخذ كما في الفواتير (لا يُعاد حسابها)؛ الحساب الداخلي بالهللة لتجنب كسور الأعداد العشرية.
import { normCity, cityRank } from '../common.js';

export const ORG = 'جمعية حماية الأسرة الأهلية';
export const VENDOR = 'مؤسسة الصقور الكاسرة للحراسات الأمنية';
/** الفئات بترتيبها الثابت في البيان، وسعرها الشهري المعتاد (للتنبيه فقط) */
export const CATS = [
  { key: 'حراسة', label: 'حراسة أمنية', rate: 3800 },
  { key: 'نظافة', label: 'عاملة نظافة', rate: 3000 },
  { key: 'مراقبة', label: 'مراقبة اجتماعية', rate: 6500 },
];
export const catOf = (k) => CATS.find((c) => c.key === k || c.label === k) || null;
export const INVOICE_TYPES = ['حراسات أمنية', 'حراسات أمنية ومراقبة اجتماعية', 'عاملات نظافة'];
export const TERMS = ['آجل', 'نقدًا'];
export const LABELS = ['الدفعة الأولى', 'الدفعة الثانية', 'الدفعة الثالثة'];
export const FRIDAY_RATE = 100;

export const toH = (n) => Math.round((Number(n) || 0) * 100);
export const fromH = (h) => h / 100;
/** ضريبة 15% لمبلغ بالهللة، مقربة لأقرب هللة (النصف للأعلى) */
export const vatH = (aH) => Math.sign(aH) * Math.round((Math.abs(aH) * 15) / 100);

/**
 * يبني البيان من فواتير الدفعة.
 * invoices: [{ id, no, date, type, terms, subtotal, vat, total, lines: [{ id, cat, city, qty, amount, note }] }]
 * يُرجع { rows, cityTotals, invoices, totals, match, warnings, adjustments }
 */
export function buildStatement(invoices) {
  const groups = new Map(CATS.map((c) => [c.key, new Map()]));
  const adjustments = [];
  const invInfo = [];
  for (const inv of invoices) {
    const lines = (inv.lines || []).filter((l) => groups.has(l.cat));
    const vats = lines.map((l) => vatH(toH(l.amount)));
    const vatSum = vats.reduce((s, v) => s + v, 0);
    const diff = toH(inv.vat) - vatSum;
    const linesH = (inv.lines || []).reduce((s, l) => s + toH(l.amount), 0);
    // فرق تقريب الضريبة: على بند مبلغه بكسور إن وُجد (أكبرها)، وإلا على أكبر بند.
    // لا يُوزَّع إلا إذا طابق مجموع البنود المبلغ قبل الضريبة (وإلا فالبنود ناقصة والتنبيه يكفي)
    let target = -1; let best = -Infinity;
    lines.forEach((l, i) => {
      const a = toH(l.amount);
      const score = a + (a % 100 !== 0 ? 1e12 : 0);
      if (score > best) { best = score; target = i; }
    });
    const applied = diff !== 0 && target >= 0 && linesH === toH(inv.subtotal);
    if (applied) {
      vats[target] += diff;
      adjustments.push({ invoice: inv.no, lineId: lines[target].id, city: lines[target].city, cat: lines[target].cat, diff: fromH(diff) });
    }
    lines.forEach((l, i) => {
      const city = String(l.city || '').trim();
      const g = groups.get(l.cat);
      if (!g.has(city)) g.set(city, { city, cat: l.cat, qty: 0, aH: 0, vH: 0, notes: [], invs: [] });
      const r = g.get(city);
      r.qty += Number(l.qty) || 0;
      r.aH += toH(l.amount);
      r.vH += vats[i];
      const note = String(l.note || '').trim();
      if (note) r.notes.push(note);
      if (!r.invs.includes(String(inv.no))) r.invs.push(String(inv.no));
    });
    invInfo.push({
      id: inv.id, no: String(inv.no ?? ''), date: String(inv.date ?? ''), type: inv.type || '', terms: inv.terms || '',
      subtotal: Number(inv.subtotal) || 0, vat: Number(inv.vat) || 0, total: Number(inv.total) || 0,
      linesAmount: fromH(linesH), linesCount: (inv.lines || []).length,
      subDiff: fromH(linesH - toH(inv.subtotal)),
      totalDiff: fromH(toH(inv.subtotal) + toH(inv.vat) - toH(inv.total)),
      vatDiff: target >= 0 ? fromH(diff) : 0, vatApplied: applied,
    });
  }

  const rows = [];
  for (const c of CATS) {
    for (const r of groups.get(c.key).values()) {
      rows.push({
        seq: rows.length + 1, city: r.city, cat: c.key, catLabel: c.label, qty: r.qty,
        amount: fromH(r.aH), vat: fromH(r.vH), total: fromH(r.aH + r.vH), aH: r.aH, vH: r.vH,
        invoiceNo: r.invs.join(' / '), note: r.notes.join(' ؛ '),
      });
    }
  }

  // إجمالي كل مدينة (كل الفئات) باسم موحد وترتيب ثابت لا يتغير مع المبالغ
  const byCity = new Map();
  for (const r of rows) {
    const name = normCity(r.city) || r.city;
    if (!byCity.has(name)) byCity.set(name, { city: name, raws: [], cats: [], qty: 0, aH: 0, vH: 0 });
    const t = byCity.get(name);
    if (!t.raws.includes(r.city)) t.raws.push(r.city);
    if (!t.cats.includes(r.catLabel)) t.cats.push(r.catLabel);
    t.qty += r.qty; t.aH += r.aH; t.vH += r.vH;
  }
  const tableAH = rows.reduce((s, r) => s + r.aH, 0);
  const invAH = invInfo.reduce((s, i) => s + toH(i.subtotal), 0);
  const cityTotals = [...byCity.values()]
    .sort((a, b) => cityRank(a.city) - cityRank(b.city) || (cityRank(a.city) === 100 ? a.city.localeCompare(b.city, 'ar') : 0))
    .map((t, i) => ({
      seq: i + 1, city: t.city, raws: t.raws, cats: CATS.map((c) => c.label).filter((l) => t.cats.includes(l)).join(' + '),
      qty: t.qty, amount: fromH(t.aH), vat: fromH(t.vH), total: fromH(t.aH + t.vH), share: invAH ? t.aH / invAH : 0,
    }));

  const sumH = (arr, f) => arr.reduce((s, x) => s + toH(x[f]), 0);
  const totals = {
    table: { qty: rows.reduce((s, r) => s + r.qty, 0), amount: fromH(tableAH), vat: fromH(rows.reduce((s, r) => s + r.vH, 0)), total: fromH(rows.reduce((s, r) => s + r.aH + r.vH, 0)) },
    invoices: { subtotal: fromH(sumH(invInfo, 'subtotal')), vat: fromH(sumH(invInfo, 'vat')), total: fromH(sumH(invInfo, 'total')) },
  };
  const tableTotalH = rows.reduce((s, r) => s + r.aH + r.vH, 0);
  const match = invoices.length > 0 && tableTotalH === sumH(invInfo, 'total');

  const warnings = [];
  if (!invoices.length) warnings.push('لا توجد فواتير في هذه الدفعة بعد.');
  for (const i of invInfo) {
    const name = `الفاتورة رقم ${i.no || '؟'}`;
    if (!i.linesCount) { warnings.push(`${name}: لا توجد بنود.`); continue; }
    if (i.subDiff) warnings.push(`${name}: مجموع البنود ${fmt(i.linesAmount)} لا يساوي المبلغ قبل الضريبة في الفاتورة ${fmt(i.subtotal)} (فرق ${fmt(i.subDiff)}).`);
    if (i.totalDiff) warnings.push(`${name}: المبلغ قبل الضريبة + الضريبة لا يساوي الإجمالي (فرق ${fmt(i.totalDiff)}).`);
    if (!i.subDiff && Math.abs(i.vatDiff) > 1) warnings.push(`${name}: ضريبة الفاتورة تختلف عن 15% من البنود بـ ${fmt(i.vatDiff)} ريال (أكثر من فرق تقريب). راجعي مبلغ الضريبة.`);
  }
  if (invoices.length && !match) warnings.push(`جدول المدن (${fmt(totals.table.total)}) لا يطابق إجمالي الفواتير (${fmt(totals.invoices.total)}) — فرق ${fmt(fromH(tableTotalH - sumH(invInfo, 'total')))}.`);
  return { rows, cityTotals, invoices: invInfo, totals, match, warnings, adjustments };
}

const fmt = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** عدد الأيام المذكور في الملاحظة، مثل «(15 يومًا)» أو «(4 أيام × 100)» */
export function daysInNote(note) {
  const m = String(note || '').match(/(\d+)\s*(?:يوم|أيام|ايام)/);
  return m ? Number(m[1]) : null;
}

/**
 * تنبيه اختياري لسعر البند: الشهر الكامل = العدد × السعر، الجزئي = السعر/30 × الأيام (يُقطع لهللتين)،
 * وتغطية الجمعة 100 ريال/يوم بعدد 0. يُرجع null إن كان المبلغ مطابقاً أو لا يمكن الحكم، وإلا نص التنبيه.
 */
export function rateHint(line) {
  const c = catOf(line.cat);
  if (!c) return null;
  const q = Number(line.qty) || 0; const a = toH(line.amount); const days = daysInNote(line.note);
  const full = q * c.rate * 100;
  const cands = [full];
  if (days) {
    const part = Math.floor((c.rate * 100 * days) / 30);
    cands.push(part, Math.max(0, q - 1) * c.rate * 100 + part, q * part, days * FRIDAY_RATE * 100, full + days * FRIDAY_RATE * 100);
  }
  if (cands.includes(a)) return null;
  if (q === 0 && a % (FRIDAY_RATE * 100) === 0) return null; // تغطيات الجمعة
  if (!q && !days) return null;
  return days
    ? `لا يطابق السعر المعتاد (${c.rate.toLocaleString('en-US')} شهرياً، و${days} يوم = ${fmt(Math.floor((c.rate * 100 * days) / 30) / 100)})`
    : `لا يطابق ${q} × ${c.rate.toLocaleString('en-US')} = ${fmt(q * c.rate)}`;
}
