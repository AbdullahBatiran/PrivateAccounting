// المحتوى المحلي: فرز كل مصروفات الجمعية في السنة بتصنيفات ملف "بيانات المحتوى المحلي" (داخلياً)،
// والمبلغ بدون الضريبة إن كانت الفاتورة ضريبية (من قراءة الفواتير / تقرير الضريبة)، وإلا المبلغ كاملاً
import { q } from './db.js';
import { reportRows, branchKind } from './expenses.js';
import { readsForSubmission, custodySheet } from './invoices.js';

/** أوراق الملف بنفس أسمائها وترتيبها */
export const SHEETS = [
  { key: 'other', name: 'السلع والخدمات الأخرى', title: 'المحتوى المحلي لعام {y} م' },
  { key: 'shelter', name: 'دعم الايواء', title: 'تحليل اليوميات' },
  { key: 'custody', name: 'السلع والخدمات (عهد)', title: 'المحتوى المحلي لعام {y} م' },
  { key: 'rent', name: 'منصة الإيجار', title: 'تحليل منصة الإيجار' },
  { key: 'cash_aid', name: 'المساعدات المالية', title: 'تفصيل المساعدات المالية النقدية' },
  { key: 'kind_aid', name: 'المساعدات العينية', title: 'تفصيل المساعدات العينية المنصرفة للحالات' },
  { key: 'volunteer', name: 'الخدمات التطوعية', title: 'مصروف مقابل الخدمات التطوعية' },
  { key: 'gov', name: 'المصروفات الحكومية', title: 'المصروفات الحكومية' },
];

// خدمة أم سلعة: الافتراضي "سلعة" (والكهرباء والمياه والاتصالات سلع كما في ملف الجمعية)
const SERVICE_RE = /فندق|شقق|محاما|استشار|صيان|تنظيف|نظافة|حراس|أمن|نقل|مشوار|كريم|careem|اوبر|أوبر|uber|جيني|ليموزين|تأمين|مغسل|غسيل|حلاق|صالون|تدريب|دورة|ورشة|تصميم|تسويق|إعلام|اعلام|برمجة|تطوير|استضافة|إيجار|ايجار|تركيب|دهان|نجار|سباك|فعالي|ترفيه|تذاكر|رحلة|باص|شحن رصيد|عمالة|أجرة|اجرة|طباع|انشط|أنشط|فعاليات/i;
const GOODS_RE = /بنزين|وقود|محروقات|البترولية|كهرباء|الطاقة|مياه|اتصالات|موبايلي|زين|زيت|غاز|تموينات|سوبر|ماركت|صيدلي|أدوية|مطعم|وجبات|مخابز|حلويات/i;
const GOV_RE = /حكوم|وزارة|بلدية|أمانة|امانة|الجوازات|مكتب العمل|التأمينات الاجتماعية|الزكاة|هيئة|رسوم|غرامة|مخالف|سداد|ناجز|مقيم|قوى|أبشر|ابشر/;
const RENT_RE = /منصة الإيجار|منصة ايجار|ايجار|إيجار/;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const guessKind = (text) => (GOODS_RE.test(text || '') ? 'Goods' : SERVICE_RE.test(text || '') ? 'Service' : 'Goods');

/** تعديلات المشرفة على أي خانة في السطر (الفارغ = القيمة التلقائية) */
export function overrides() {
  return new Map(q.all('SELECT * FROM local_content_overrides').map((o) => [o.key, o]));
}
/** الخانات القابلة للتعديل: اسم الخانة في السطر ← عمودها في جدول التعديلات */
export const OV_FIELDS = {
  sheet: 'sheet', supplier: 'supplier', nationalId: 'national_id', date: 'date', gross: 'gross', amount: 'amount',
  extra: 'extra', notes: 'notes', kind: 'goods_service', local: 'local_foreign',
};
/** يحفظ تعديل سطر؛ values بأسماء خانات السطر، والقيمة null تعيد التلقائي */
export function setOverride(key, values, userId) {
  const cols = Object.values(OV_FIELDS);
  const vals = Object.keys(OV_FIELDS).map((f) => values[f] ?? null);
  if (vals.every((v) => v == null)) { q.run('DELETE FROM local_content_overrides WHERE key = ?', key); return; }
  q.run(`INSERT INTO local_content_overrides (key, ${cols.join(', ')}, updated_by, updated_at) VALUES (?, ${cols.map(() => '?').join(', ')}, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(key) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  key, ...vals, userId);
}
export const resetOverride = (key) => q.run('DELETE FROM local_content_overrides WHERE key = ?', key);

/** ضريبة الفواتير الضريبية المقروءة في إرسال (لطرحها من المصروف) */
function taxReads(subId) {
  const reads = readsForSubmission(subId).filter((r) => r.status === 'done');
  const items = reads.flatMap((r) => r.items);
  return { read: reads.length > 0, items, vat: r2(items.filter((x) => x.tax).reduce((s, x) => s + x.vat, 0)) };
}

/**
 * كل سطور المحتوى المحلي لسنة، مصنفة على الأوراق.
 * سطر: { key, sheet, supplier, nationalId, local, kind, amount, gross, vat, date, extra, notes, source }
 */
export function localContent(year) {
  const ov = overrides();
  const lines = [];
  const push = (l) => {
    const auto = { local: 'Local', nationalId: '', extra: '', notes: '', ...l };
    const o = ov.get(l.key);
    const line = { ...auto, auto, edited: false, editedFields: {} };
    if (o) {
      for (const [f, c] of Object.entries(OV_FIELDS)) {
        if (o[c] == null || (f === 'sheet' && !SHEETS.some((x) => x.key === o[c]))) continue;
        line[f] = o[c]; line.editedFields[f] = true; line.edited = true;
      }
    }
    lines.push(line);
  };
  for (const r of reportRows({ year })) {
    if (!r.amount || !String(r.date || '').startsWith(String(year))) continue;
    if (r.isAsset) continue; // الأصول لا تدخل المحتوى المحلي (تُجرد في صفحة الأصول)
    const kind = r.cityId ? branchKind({ id: 0, name: r.branch, city_id: r.cityId, city_name: r.city }) : null;
    const type = r.type || '';
    const text = `${r.name} ${r.reason || ''} ${r.payee || ''}`;
    // العهدة: فواتيرها المقروءة سطراً سطراً، وإلا مبلغ العهدة كاملاً
    if (kind === 'custody' || /عهد/.test(type)) {
      // فواتير العهدة المقروءة بعد استبعاد غير الضريبية الزائدة على مبلغ العهدة
      const items = r.invoiceId ? custodySheet({ id: r.invoiceId, amount: r.amount }, { custody: true }).rows : [];
      if (items.length) {
        items.forEach((x) => push({
          key: `custody:${r.id}:${x.readId}:${x.idx}`, sheet: 'custody', supplier: x.supplier_name || x.description || 'محضر صرف',
          kind: guessKind(`${x.supplier_name} ${x.description}`), gross: x.total, vat: x.tax ? x.vat : 0,
          amount: r2(x.tax ? x.total - x.vat : x.total), date: x.date || r.date, extra: `عهدة ${r.payee || ''} — ${r.city}`.trim(),
          notes: x.kind === 'expense_record' ? 'محضر صرف' : x.tax ? 'فاتورة ضريبية (بدون الضريبة)' : '', source: { expense: r.id },
        }));
      } else {
        push({ key: `custody:${r.id}`, sheet: 'custody', supplier: r.payee || r.name, kind: 'Goods', gross: r.amount, vat: 0, amount: r2(r.amount),
          date: r.date, extra: `عهدة ${r.payee || ''} — ${r.city}`.trim(), notes: 'مبلغ العهدة كاملاً: فواتيرها لم تُقرأ بعد', source: { expense: r.id }, unread: true });
      }
      continue;
    }
    const base = { key: `expense:${r.id}`, supplier: r.payee || r.name, date: r.date, source: { expense: r.id } };
    if (type === 'المخزون' || r.bank === 'عيني') { push({ ...base, sheet: 'kind_aid', supplier: `${r.payee || r.name} (مصروف عيني)`, kind: 'Goods', gross: r.amount, vat: 0, amount: r2(r.amount), notes: '' }); continue; }
    if (kind === 'aid' || /مساعدات/.test(type)) {
      if (RENT_RE.test(text)) push({ ...base, sheet: 'rent', kind: 'Service', gross: r.amount, vat: 0, amount: r2(r.amount), extra: 'مساعدات', notes: '' });
      else push({ ...base, sheet: 'cash_aid', kind: 'Goods', gross: r.amount, vat: 0, amount: r2(r.amount), notes: '' });
      continue;
    }
    if (GOV_RE.test(text)) { push({ ...base, sheet: 'gov', supplier: r.name, kind: 'Service', gross: r.amount, vat: 0, amount: r2(r.amount), notes: '' }); continue; }
    if (RENT_RE.test(text)) { push({ ...base, sheet: 'rent', kind: 'Service', gross: r.amount, vat: 0, amount: r2(r.amount), extra: r.city, notes: '' }); continue; }
    // باقي المصروفات: بدون الضريبة إن كانت فاتورتها ضريبية مقروءة
    const t = r.invoiceId ? taxReads(r.invoiceId) : { read: false, vat: 0 };
    push({ ...base, sheet: 'other', kind: guessKind(text), gross: r.amount, vat: t.vat, amount: r2(r.amount - t.vat), extra: type || 'قيود يومية',
      notes: t.vat ? 'فاتورة ضريبية (بدون الضريبة)' : t.read ? '' : r.invoiceId ? 'الفاتورة لم تُقرأ: المبلغ كاملاً' : '' });
  }
  // الخدمات التطوعية
  for (const v of q.all("SELECT * FROM volunteer_services WHERE deleted_at IS NULL AND date LIKE ? ORDER BY date, id", `${year}-%`)) {
    if (!v.financial_return) continue;
    push({ key: `volunteer:${v.id}`, sheet: 'volunteer', supplier: v.volunteer, nationalId: v.national_id || '', kind: 'Service',
      gross: v.financial_return, vat: 0, amount: r2(v.financial_return), date: v.date, notes: v.department || '', source: { volunteer: v.id } });
  }
  lines.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const bySheet = Object.fromEntries(SHEETS.map((s) => [s.key, lines.filter((l) => l.sheet === s.key)]));
  const totals = Object.fromEntries(SHEETS.map((s) => [s.key, r2(bySheet[s.key].reduce((x, l) => x + l.amount, 0))]));
  return {
    year, lines, bySheet, totals,
    total: r2(lines.reduce((x, l) => x + l.amount, 0)),
    vatRemoved: r2(lines.reduce((x, l) => x + (l.vat || 0), 0)),
    unread: lines.filter((l) => l.unread || /لم تُقرأ/.test(l.notes)).length,
  };
}
