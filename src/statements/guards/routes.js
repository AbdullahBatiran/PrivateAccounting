// صفحة «بيان العاملات والحراسات الأمنية»: إدخال فواتير مؤسسة الصقور، معاينة البيان، تنزيله وحفظه في مجلد رواتب الشهر
import { Router } from 'express';
import path from 'node:path';
import { config } from '../../config.js';
import { csrfOk, flash } from '../../auth.js';
import { audit } from '../../audit.js';
import { upload, fixName, cleanupTemp, validateAndStore, storedPath, removeStored, contentDisposition } from '../../files.js';
import { currentPeriod, isValidPeriod, fmtPeriod, fmtAmount, str, MONTHS_AR, parseAmount, toInt } from '../../util.js';
import { latinDigits } from '../../orderReader.js';
import { CITY_ORDER, salaryFolder, findInSalaryFolder, saveToSalaryFolder } from '../common.js';
import { CATS, catOf, INVOICE_TYPES, TERMS, LABELS, ORG, VENDOR, rateHint } from './calc.js';
import { buildGuardsWorkbook, fileName } from './xlsx.js';
import { readInvoicePdf } from './pdf.js';
import * as S from './store.js';

export const router = Router();
const BASE = '/admin/statements/guards';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const pickPeriod = (p) => (isValidPeriod(p) ? p : currentPeriod());
const back = (period, pay, hash = '') => `${BASE}?period=${period}${pay ? `&pay=${pay}` : ''}${hash}`;
function yearChoices(period) {
  const cur = Number(currentPeriod().slice(0, 4));
  const set = new Set([Number(period.slice(0, 4))]);
  for (let y = 2024; y <= cur + 1; y++) set.add(y);
  return [...set].sort((a, b) => b - a);
}
const notFound = (res) => res.status(404).render('error', { title: 'غير موجود', message: 'العنصر غير موجود.' });

/** تاريخ الفاتورة كنص YYYY-MM-DD (يقبل 29/10/2026 و 2026/10/29 والأرقام العربية) */
export function normDate(v) {
  const s = latinDigits(str(v, 20));
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return s;
}
const money = (v) => { const n = parseAmount(v); return n == null ? null : n; };

/** حقول رأس الفاتورة من النموذج: { fields, errors } (الحقول الفارغة تُترك undefined) */
function readInvoiceForm(b) {
  const f = {}; const errors = [];
  const no = latinDigits(str(b.inv_no, 30)); if (no) f.inv_no = no;
  const date = normDate(b.inv_date); if (date) f.inv_date = date;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) errors.push('تاريخ الفاتورة بصيغة YYYY-MM-DD');
  const type = str(b.inv_type, 80); if (type) f.inv_type = type;
  const terms = str(b.terms, 20); if (terms) f.terms = terms;
  for (const k of ['subtotal', 'vat', 'total']) {
    const n = money(b[k]);
    if (Number.isNaN(n)) errors.push('المبالغ أرقام فقط');
    else if (n != null) f[k] = n;
  }
  if (f.total === undefined && f.subtotal !== undefined && f.vat !== undefined) f.total = Math.round((f.subtotal + f.vat) * 100) / 100;
  return { fields: f, errors: [...new Set(errors)] };
}

/** بند من النموذج: { line, error } */
function readLine(b) {
  const cat = catOf(str(b.cat, 30))?.key;
  const city = str(b.city, 60).replace(/\s+/g, ' ');
  const qty = parseAmount(b.qty);
  const amount = parseAmount(b.amount);
  if (!cat) return { error: 'اختاري الفئة (حراسة / نظافة / مراقبة)' };
  if (!city) return { error: 'اكتبي المدينة كما في الفاتورة' };
  if (Number.isNaN(qty) || (qty != null && (qty < 0 || !Number.isInteger(qty)))) return { error: 'عدد الموظفات رقم صحيح' };
  if (amount == null || Number.isNaN(amount)) return { error: 'اكتبي المبلغ قبل الضريبة كما في الفاتورة' };
  return { line: { cat, city, qty: qty ?? 0, amount, note: str(b.note, 500) } };
}

/** سطور ملصقة: المدينة | العدد | المبلغ | ملاحظة (الفاصل Tab أو |)، ويمكن أن يبدأ السطر بالفئة */
export function parseBulk(text, defCat) {
  const lines = []; const errors = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    if (!raw.trim()) return;
    const parts = raw.split(/\t|\|/).map((s) => s.trim());
    let cat = defCat;
    if (catOf(parts[0])) cat = catOf(parts.shift()).key;
    const [city, qty, amount, ...rest] = parts;
    const r = readLine({ cat, city, qty, amount, note: rest.filter(Boolean).join(' ') });
    if (r.error) errors.push(`السطر ${i + 1}: ${r.error}`); else lines.push(r.line);
  });
  return { lines, errors };
}

// ---------- الصفحة ----------
router.get(BASE, (req, res) => {
  const ym = /^\d{4}$/.test(str(req.query.year, 4)) && /^(0[1-9]|1[0-2])$/.test(str(req.query.month, 2)) ? `${str(req.query.year, 4)}-${str(req.query.month, 2)}` : '';
  const period = pickPeriod(ym || str(req.query.period, 7));
  const payments = S.paymentsFor(period).map((p) => {
    const full = S.loadPayment(p.id);
    return { ...p, invCount: full.invoices.length, total: full.invoices.reduce((s, i) => s + (Number(i.total) || 0), 0) };
  });
  const sel = payments.find((p) => p.id === Number(req.query.pay)) || payments[0] || null;
  let pay = null; let data = null; let name = '';
  if (sel) {
    pay = S.loadPayment(sel.id);
    const built = buildGuardsWorkbook(pay);
    data = built.data; name = built.name;
    for (const inv of pay.invoices) for (const l of inv.lines) l.hint = rateHint(l);
  }
  const cities = [...new Set([...S.usedCities(), 'المدينة المنورة', 'أبها', ...CITY_ORDER])];
  const existing = config.monthlyDir ? findInSalaryFolder(period, /^بيان حراسات وعاملات الصقور/) : null;
  res.render('admin/statements/guards', {
    title: 'بيان العاملات والحراسات الأمنية', period, monthNames: MONTHS_AR, years: yearChoices(period), fmtPeriod, fmtAmount,
    payments, pay, data, fileName: name, CATS, INVOICE_TYPES, TERMS, LABELS, ORG, VENDOR, cities,
    desktopOn: !!config.monthlyDir,
    desktopPath: config.monthlyDir ? path.relative(config.monthlyDir, salaryFolder(period)) : '',
    existing: existing ? path.basename(existing) : '',
  });
});

// ---------- الدفعات ----------
router.post(`${BASE}/payment`, (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  const id = S.createPayment(period, str(req.body.label, 60));
  flash(req, 'success', 'أُضيفت الدفعة. أضيفي فواتيرها الآن.');
  res.redirect(back(period, id, '#add-invoice'));
});

router.post(`${BASE}/payment/:id`, (req, res) => {
  const p = S.getPayment(req.params.id);
  if (!p) return notFound(res);
  const period = isValidPeriod(str(req.body.period, 7)) ? str(req.body.period, 7) : p.period;
  S.updatePayment(p.id, { period, label: str(req.body.label, 60) });
  flash(req, 'success', period !== p.period ? `نُقلت الدفعة إلى ${fmtPeriod(period)}` : 'حُفظت بيانات الدفعة');
  res.redirect(back(period, p.id));
});

router.post(`${BASE}/payment/:id/delete`, (req, res) => {
  const p = S.getPayment(req.params.id);
  if (!p) return notFound(res);
  const files = S.deletePayment(p.id);
  files.forEach(removeStored);
  audit(req, { action: 'statement_guards', entityType: 'guard_payment', entityId: p.id, summary: `حذف دفعة الصقور ${fmtPeriod(p.period)}${p.label ? ` (${p.label})` : ''}` });
  flash(req, 'success', 'حُذفت الدفعة وفواتيرها');
  res.redirect(back(p.period));
});

// ---------- الفواتير (مع مرفق PDF/صورة اختياري) ----------
async function storeAttachment(file) {
  const name = fixName(file.originalname);
  if (!/\.(pdf|jpe?g|png|webp)$/i.test(name)) throw new Error('المرفق لازم يكون PDF أو صورة');
  const s = validateAndStore(file);
  let prefill = null;
  if (s.kind === 'pdf') prefill = await readInvoicePdf(storedPath(s.storedName));
  return { stored: s.storedName, name: s.originalName, mime: s.mime, kind: s.kind, prefill };
}

function invoiceUpload(handler) {
  return (req, res) => {
    upload.single('file')(req, res, async (err) => {
      const tmp = req.file ? [req.file] : [];
      try {
        if (err) { flash(req, 'error', 'تعذّر استلام الملف (قد يكون أكبر من الحد المسموح)'); return res.redirect(back(currentPeriod())); }
        if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return res.redirect(back(currentPeriod())); }
        await handler(req, res);
      } catch (e) {
        console.error('guards invoice', e);
        flash(req, 'error', e.message || 'تعذّر حفظ الفاتورة');
        res.redirect(BASE);
      } finally { cleanupTemp(tmp); }
    });
  };
}

router.post(`${BASE}/invoice`, invoiceUpload(async (req, res) => {
  const p = S.getPayment(req.body.payment_id);
  if (!p) { flash(req, 'error', 'الدفعة غير موجودة'); return res.redirect(BASE); }
  const { fields, errors } = readInvoiceForm(req.body);
  const fail = (m) => { flash(req, 'error', m); res.redirect(back(p.period, p.id, '#add-invoice')); };
  if (errors.length) return fail(errors.join('، '));
  let att = null;
  if (req.file) { try { att = await storeAttachment(req.file); } catch (e) { return fail(e.message); } }
  if (!fields.inv_no && !att) return fail('اكتبي رقم الفاتورة أو أرفقي ملفها');
  const filled = [];
  if (att?.prefill) for (const [k, v] of Object.entries(att.prefill)) if (fields[k] === undefined) { fields[k] = v; filled.push(k); }
  if (fields.total === undefined && fields.subtotal !== undefined && fields.vat !== undefined) fields.total = Math.round((fields.subtotal + fields.vat) * 100) / 100;
  if (!fields.inv_type) fields.inv_type = '';
  const id = S.createInvoice(p.id, fields);
  if (att) S.setInvoiceFile(id, att);
  audit(req, { action: 'statement_guards', entityType: 'guard_invoice', entityId: id, summary: `إضافة فاتورة الصقور رقم ${fields.inv_no || '؟'} (${fmtPeriod(p.period)})` });
  if (att && att.kind === 'pdf' && !att.prefill) flash(req, 'info', 'الملف ممسوح ضوئياً (بدون نص)، فأكملي بيانات الفاتورة وبنودها يدوياً.');
  else if (filled.length) flash(req, 'info', 'قُرئت بعض بيانات الرأس من ملف الفاتورة تلقائياً، راجعيها قبل اعتمادها.');
  flash(req, 'success', 'أُضيفت الفاتورة. أضيفي بنودها (المدن) الآن.');
  res.redirect(back(p.period, p.id, `#inv-${id}`));
}));

router.post(`${BASE}/invoice/:id`, invoiceUpload(async (req, res) => {
  const inv = S.getInvoice(req.params.id);
  if (!inv) return notFound(res);
  const p = S.getPayment(inv.payment_id);
  const go = () => res.redirect(back(p.period, p.id, `#inv-${inv.id}`));
  const { fields, errors } = readInvoiceForm(req.body);
  if (errors.length) { flash(req, 'error', errors.join('، ')); return go(); }
  // الحقول النصية تُفرَّغ إن مُسحت؛ المبالغ الفارغة تبقى كما هي
  for (const k of ['inv_no', 'inv_date', 'inv_type']) if (fields[k] === undefined) fields[k] = '';
  if (req.file) {
    let att;
    try { att = await storeAttachment(req.file); } catch (e) { flash(req, 'error', e.message); return go(); }
    if (inv.file_stored) removeStored(inv.file_stored);
    S.setInvoiceFile(inv.id, att);
  }
  S.updateInvoice(inv.id, fields);
  flash(req, 'success', 'حُفظت الفاتورة');
  go();
}));

router.post(`${BASE}/invoice/:id/delete`, (req, res) => {
  const inv = S.getInvoice(req.params.id);
  if (!inv) return notFound(res);
  const p = S.getPayment(inv.payment_id);
  S.deleteInvoice(inv.id);
  if (inv.file_stored) removeStored(inv.file_stored);
  audit(req, { action: 'statement_guards', entityType: 'guard_invoice', entityId: inv.id, summary: `حذف فاتورة الصقور رقم ${inv.inv_no} (${fmtPeriod(p.period)})` });
  flash(req, 'success', 'حُذفت الفاتورة وبنودها');
  res.redirect(back(p.period, p.id));
});

router.get(`${BASE}/invoice/:id/file`, (req, res) => {
  const inv = S.getInvoice(req.params.id);
  if (!inv?.file_stored) return notFound(res);
  res.set({ 'Content-Type': inv.file_mime || 'application/octet-stream', 'Content-Disposition': contentDisposition('inline', inv.file_name || 'invoice.pdf') });
  res.sendFile(storedPath(inv.file_stored));
});

// ---------- البنود ----------
router.post(`${BASE}/invoice/:id/lines`, (req, res) => {
  const inv = S.getInvoice(req.params.id);
  if (!inv) return notFound(res);
  const p = S.getPayment(inv.payment_id);
  const go = () => res.redirect(back(p.period, p.id, `#inv-${inv.id}`));
  if (str(req.body.bulk, 20000)) {
    const { lines, errors } = parseBulk(req.body.bulk, catOf(str(req.body.cat, 30))?.key);
    if (errors.length) { flash(req, 'error', errors.slice(0, 5).join(' — ')); return go(); }
    S.addLines(inv.id, lines);
    flash(req, 'success', `أُضيف ${lines.length} بند`);
    return go();
  }
  const { line, error } = readLine(req.body);
  if (error) { flash(req, 'error', error); return go(); }
  S.addLines(inv.id, [line]);
  flash(req, 'success', `أُضيف بند ${line.city}`);
  go();
});

function lineCtx(req, res) {
  const l = S.getLine(req.params.id);
  if (!l) { notFound(res); return null; }
  const inv = S.getInvoice(l.invoice_id); const p = S.getPayment(inv.payment_id);
  return { l, inv, p, go: () => res.redirect(back(p.period, p.id, `#inv-${inv.id}`)) };
}
router.post(`${BASE}/line/:id`, (req, res) => {
  const c = lineCtx(req, res); if (!c) return;
  const { line, error } = readLine(req.body);
  if (error) { flash(req, 'error', error); return c.go(); }
  S.updateLine(c.l.id, line);
  flash(req, 'success', `حُفظ بند ${line.city}`);
  c.go();
});
router.post(`${BASE}/line/:id/delete`, (req, res) => {
  const c = lineCtx(req, res); if (!c) return;
  S.deleteLine(c.l.id);
  flash(req, 'success', `حُذف بند ${c.l.city}`);
  c.go();
});
router.post(`${BASE}/line/:id/move`, (req, res) => {
  const c = lineCtx(req, res); if (!c) return;
  S.moveLine(c.l.id, toInt(req.body.dir, 1) < 0 ? -1 : 1);
  c.go();
});

// ---------- الملف ----------
function built(req, res) {
  const pay = S.loadPayment(req.params.id);
  if (!pay) { notFound(res); return null; }
  return { pay, ...buildGuardsWorkbook(pay) };
}
router.get(`${BASE}/payment/:id/xlsx`, (req, res) => {
  const b = built(req, res); if (!b) return;
  res.set({ 'Content-Type': XLSX_MIME, 'Content-Disposition': contentDisposition('attachment', b.name) });
  res.send(b.buf);
});
router.post(`${BASE}/payment/:id/save`, (req, res) => {
  const b = built(req, res); if (!b) return;
  try {
    const { file, replaced } = saveToSalaryFolder(b.pay.period, b.name, b.buf);
    audit(req, { action: 'statement_guards', entityType: 'guard_payment', entityId: b.pay.id, summary: `حفظ ${b.name} في سطح المكتب` });
    flash(req, 'success', `حُفظ الملف في سطح المكتب: ${path.relative(config.monthlyDir, file)}${replaced ? ' (استُبدل ملف سابق بنفس الاسم، ونسخته القديمة محفوظة في النظام)' : ''}`);
    if (!b.data.match) flash(req, 'error', 'تنبيه: جدول المدن لا يطابق إجمالي الفواتير في الملف المحفوظ.');
  } catch (e) {
    flash(req, 'error', `تعذّر الحفظ في سطح المكتب: ${e.message}`);
  }
  res.redirect(back(b.pay.period, b.pay.id));
});

export { fileName };
