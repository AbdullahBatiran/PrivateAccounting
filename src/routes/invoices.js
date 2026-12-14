// قراءة فواتير العهدة (زر في صفحة الإرسال) وتقارير الضريبة الربعية
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import XLSX from 'xlsx';
import { q } from '../db.js';
import { requireLogin, requireAdmin, flash, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import { contentDisposition, upload, cleanupTemp, storedPath, removeStored, fixName } from '../files.js';
import { getSubmission } from '../queries.js';
import { branchKind } from '../expenses.js';
import { toInt, str, fmtDateTime, fmtPeriod, fmtAmount, currentPeriod } from '../util.js';
import {
  hasKey, aiReady, aiConsent, setAiConsent, autoReadOn, setAutoRead, queueSubmission, custodySheet, vatQuarter, nonTaxAlerts, ackNonTax, unreadFiles,
  parseReadingXlsx, saveImportedRead, readsForSubmission, KIND_LABELS, QUARTER_NAMES, quarterOf, READ_KINDS, alertsCount, invalidateAlerts,
} from '../invoices.js';
import { cleanItems, SCAN_LABELS } from '../invoiceReader.js';
import { custodyXlsx, vatXlsx, nonTaxReason } from '../invoicesOut.js';
import { fillVatTemplate } from '../vatTemplate.js';

export const router = Router();
router.use(['/admin/invoices', '/admin/vat'], requireLogin, requireAdmin);

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const subOr404 = (req, res) => {
  const sub = getSubmission(toInt(req.params.id));
  if (!sub || sub.deleted_at) { res.status(404).render('error', { title: 'غير موجود', message: 'الإرسال غير موجود.' }); return null; }
  return sub;
};

const aiBlocked = () => (hasKey() ? 'القراءة بالذكاء الاصطناعي متوقفة حتى توافق المشرفة على إشعار الخصوصية من صفحة تقارير الضريبة الربعية' : 'قراءة الفواتير تحتاج مفتاح Claude (ANTHROPIC_API_KEY) في ملف .env');

// ---------- قراءة فواتير إرسال (العهدة / المشتريات) ----------
router.post('/admin/invoices/submission/:id/read', (req, res) => {
  const sub = subOr404(req, res); if (!sub) return;
  if (!aiReady()) { flash(req, 'error', aiBlocked()); return res.redirect(`/submissions/${sub.id}`); }
  const n = queueSubmission(sub.id, req.user.id, { force: req.body.again === '1' });
  if (n) audit(req, { action: 'invoice_read', entityType: 'submission', entityId: sub.id, submissionId: sub.id, summary: `قراءة فواتير الإرسال #${sub.id} (${n} ملف)` });
  flash(req, 'success', n ? `بدأت قراءة ${n} ملف. تأخذ القراءة دقيقة أو أكثر حسب عدد الصفحات.` : 'الملفات مقروءة من قبل');
  res.redirect(`/admin/invoices/submission/${sub.id}`);
});

router.get('/admin/invoices/submission/:id', (req, res) => {
  const sub = subOr404(req, res); if (!sub) return;
  const sheet = custodySheet(sub);
  res.render('admin/invoices-sub', {
    title: `فواتير الإرسال #${sub.id}`, sub, sheet, kind: branchKind({ id: sub.branch_id, name: sub.branch_name, city_id: sub.city_id, city_name: sub.city_name }),
    KIND_LABELS, SCAN_LABELS, keyOk: aiReady(), hasKey: hasKey(), fmtAmount, fmtDateTime, fmtPeriod, nonTaxReason,
  });
});

router.get('/admin/invoices/submission/:id/excel', (req, res) => {
  const sub = subOr404(req, res); if (!sub) return;
  const sheet = custodySheet(sub);
  audit(req, { action: 'export_excel', entityType: 'submission', entityId: sub.id, submissionId: sub.id, summary: `تنزيل فرز فواتير الإرسال #${sub.id}` });
  res.set({ 'Content-Type': XLSX_TYPE, 'Content-Disposition': contentDisposition('attachment', `فواتير العهدة - ${sub.payee || sub.city_name} - ${fmtPeriod(sub.period)}.xlsx`) });
  res.send(custodyXlsx(sub, sheet));
});

// استيراد قراءة جاهزة من Excel (مثلاً قرأتها Claude في المحادثة) لملف من ملفات الإرسال
router.post('/admin/invoices/submission/:id/import', (req, res) => {
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const id = toInt(req.params.id);
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(`/admin/invoices/submission/${id}#import`); };
    if (err) return fail('تعذّر استلام الملف');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّثي الصفحة');
    const sub = getSubmission(id);
    if (!sub || sub.deleted_at) return fail('الإرسال غير موجود');
    const fileId = toInt(req.body.file_id);
    if (!sub.files.some((f) => f.id === fileId)) return fail('اختاري ملف الفواتير اللي تخصه القراءة');
    if (!req.file || !/.xlsx?$/i.test(req.file.originalname || '')) return fail('اختاري ملف Excel');
    let items;
    try { items = cleanItems(parseReadingXlsx(fs.readFileSync(req.file.path), XLSX)); } catch (e) { return fail(e.message || 'تعذّرت قراءة ملف Excel'); }
    cleanupTemp(tmp);
    saveImportedRead(id, fileId, items, req.user.id);
    audit(req, { action: 'invoice_read', entityType: 'submission', entityId: id, submissionId: id, summary: `استيراد قراءة فواتير من Excel للإرسال #${id} (${items.length} بند)` });
    flash(req, 'success', `تم استيراد ${items.length} بند: ${items.filter((x) => x.tax).length} فاتورة ضريبية، ${items.filter((x) => x.kind === 'invoice' && !x.tax).length} غير ضريبية، ${items.filter((x) => x.kind === 'expense_record').length} محضر صرف`);
    res.redirect(`/admin/invoices/submission/${id}`);
  });
});

// تصحيح ما قرأه النظام من ملف (بند بند)
const FIELDS = ['kind', 'date', 'supplier_name', 'supplier_vat', 'invoice_no', 'description', 'subtotal', 'vat', 'total', 'customer_name', 'customer_vat', 'notes', 'page', 'review', 'reviewed', 'tax_ok', 'scan'];
router.get('/admin/invoices/read/:id/edit', (req, res) => {
  const r = q.get("SELECT r.*, f.original_name FROM invoice_reads r JOIN files f ON f.id = r.file_id WHERE r.id = ? AND r.status = 'done'", toInt(req.params.id));
  if (!r) return res.redirect('/admin/vat');
  res.render('admin/invoices-edit', { title: 'تصحيح قراءة الفواتير', r, items: JSON.parse(r.items_json || '[]'), KIND_LABELS, SCAN_LABELS });
});
router.post('/admin/invoices/read/:id/edit', (req, res) => {
  const r = q.get("SELECT * FROM invoice_reads WHERE id = ? AND status = 'done'", toInt(req.params.id));
  if (!r) return res.redirect('/admin/vat');
  const col = (k) => [].concat(req.body[`i_${k}`] ?? []);
  const n = col('kind').length;
  const raw = [];
  for (let i = 0; i < n; i++) {
    if (col('remove')[i] === '1') continue;
    const it = Object.fromEntries(FIELDS.map((k) => [k, str(col(k)[i], 300)]));
    raw.push({ ...it, page: toInt(it.page, 1), subtotal: Number(it.subtotal) || 0, vat: Number(it.vat) || 0, total: Number(it.total) || 0 });
  }
  const items = cleanItems(raw);
  const before = JSON.parse(r.items_json || '[]');
  invalidateAlerts();
  q.run('UPDATE invoice_reads SET items_json = ?, edited_at = ?, edited_by = ? WHERE id = ?', JSON.stringify(items), new Date().toISOString(), req.user.id, r.id);
  audit(req, { action: 'invoice_edit', entityType: 'submission', entityId: r.submission_id, submissionId: r.submission_id,
    summary: `تصحيح قراءة فواتير ملف في الإرسال #${r.submission_id}`, details: { قبل: `${before.length} بند`, بعد: `${items.length} بند` } });
  flash(req, 'success', 'تم حفظ التصحيح');
  res.redirect(str(req.body.back, 200).startsWith('/admin/') ? str(req.body.back, 200) : `/admin/invoices/submission/${r.submission_id}`);
});

// زر على بند واحد: احتساب فاتورة غير ضريبية ضريبيةً بقبول المشرفة (أو التراجع)، أو إنهاء مراجعة البند
router.post('/admin/invoices/read/:id/item/:idx', (req, res) => {
  const r = q.get("SELECT * FROM invoice_reads WHERE id = ? AND status = 'done'", toInt(req.params.id));
  const items = r ? JSON.parse(r.items_json || '[]') : [];
  const idx = toInt(req.params.idx, -1);
  const back = str(req.body.back, 300).startsWith('/admin/') ? str(req.body.back, 300) : (r ? `/admin/invoices/submission/${r.submission_id}` : '/admin/vat');
  const it = items[idx];
  if (!it) { flash(req, 'error', 'البند غير موجود (ربما تغيّرت القراءة)'); return res.redirect(back); }
  const act = str(req.body.act, 20);
  if (act === 'tax_ok' && it.kind === 'invoice') it.tax_ok = true;
  else if (act === 'tax_no') it.tax_ok = false;
  else if (act === 'reviewed') { it.review = false; it.reviewed = true; }
  else if (act === 'review') { it.review = true; it.reviewed = false; }
  else return res.redirect(back);
  const [clean] = cleanItems([it]);
  items[idx] = clean;
  invalidateAlerts();
  q.run('UPDATE invoice_reads SET items_json = ?, edited_at = ?, edited_by = ? WHERE id = ?', JSON.stringify(items), new Date().toISOString(), req.user.id, r.id);
  const what = { tax_ok: 'احتساب فاتورة غير ضريبية كضريبية', tax_no: 'إلغاء احتساب فاتورة كضريبية', reviewed: 'تمت مراجعة بند', review: 'إعادة بند للمراجعة' }[act];
  audit(req, { action: 'invoice_edit', entityType: 'submission', entityId: r.submission_id, submissionId: r.submission_id,
    summary: `${what} في الإرسال #${r.submission_id}`, details: { الشركة: clean.supplier_name, رقم_الفاتورة: clean.invoice_no, الإجمالي: clean.total, الصفحة: clean.page } });
  flash(req, 'success', act === 'tax_ok' ? 'صارت الفاتورة تُحسب ضريبية وتدخل تقرير الضريبة' : act === 'tax_no' ? 'رجعت الفاتورة غير ضريبية' : act === 'reviewed' ? 'تمت مراجعة البند' : 'أُعيد البند للمراجعة');
  res.redirect(back);
});

// ---------- تقارير الضريبة الربعية ----------
const pickYQ = (req) => {
  const cur = currentPeriod();
  const year = toInt(req.query.year, Number(cur.slice(0, 4)));
  const quarter = Math.min(Math.max(toInt(req.query.q, quarterOf(`${cur}-01`)), 1), 4);
  return { year, quarter };
};

/** السنوات في قائمة الاختيار: من 2024 حتى السنة القادمة، مع السنة المعروضة */
function vatYears(year) {
  const cur = Number(currentPeriod().slice(0, 4));
  const set = new Set([year]);
  for (let y = 2024; y <= cur + 1; y++) set.add(y);
  return [...set].sort((a, b) => b - a);
}

router.get('/admin/vat', (req, res) => {
  const { year, quarter } = pickYQ(req);
  const data = vatQuarter(year, quarter);
  const alerts = nonTaxAlerts();
  const unread = unreadFiles();
  res.render('admin/vat', {
    title: 'تقارير الضريبة الربعية', vatTpl: vatTemplate(), year, quarter, data, alerts, unread, QUARTER_NAMES, keyOk: aiReady(), hasKey: hasKey(), consent: aiConsent(), autoRead: autoReadOn(),
    fmtAmount, nonTaxReason, years: vatYears(year),
  });
});

// نموذج تقرير الضريبة الخاص بالجمعية (ملف Excel): التنزيل يعبّئه بنفس شكله وأوراقه
const vatTemplate = () => {
  const name = q.get("SELECT value FROM settings WHERE key = 'vat_template'")?.value;
  if (!name) return null;
  try { const p = storedPath(name); return fs.existsSync(p) ? { path: p, name: q.get("SELECT value FROM settings WHERE key = 'vat_template_name'")?.value || 'النموذج' } : null; } catch { return null; }
};

router.get('/admin/vat/excel', (req, res) => {
  const { year, quarter } = pickYQ(req);
  const data = vatQuarter(year, quarter);
  const tpl = vatTemplate();
  let out;
  if (tpl) {
    try { out = fillVatTemplate(fs.readFileSync(tpl.path), { year, quarter, rows: data.tax }); } catch (e) { console.error('vat template', e); }
  }
  audit(req, { action: 'export_excel', summary: `تنزيل تقرير استرداد الضريبة (الربع ${QUARTER_NAMES[quarter - 1]}) ${year}` });
  res.set({ 'Content-Type': XLSX_TYPE, 'Content-Disposition': contentDisposition('attachment', `تقرير استرداد الضريبة (الربع ${QUARTER_NAMES[quarter - 1]}) ${year}م.xlsx`) });
  res.send(out || vatXlsx(year, quarter, data));
});

router.post('/admin/vat/template', (req, res) => {
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const done = (type, m) => { cleanupTemp(tmp); flash(req, type, m); res.redirect('/admin/vat#template'); };
    if (err) return done('error', 'تعذّر استلام الملف');
    if (!csrfOk(req)) return done('error', 'انتهت صلاحية النموذج، حدّثي الصفحة');
    if (!req.file || !/\.xlsx$/i.test(fixName(req.file.originalname))) return done('error', 'اختاري ملف Excel بصيغة xlsx');
    const buf = fs.readFileSync(req.file.path);
    try { fillVatTemplate(buf, { year: 2026, quarter: 1, rows: [] }); } catch (e) { return done('error', `الملف لا يصلح نموذجاً: ${e.message}`); }
    const storedName = path.join('vat-template', `${crypto.randomUUID()}.xlsx`);
    fs.mkdirSync(path.dirname(storedPath(storedName)), { recursive: true });
    fs.writeFileSync(storedPath(storedName), buf);
    const old = q.get("SELECT value FROM settings WHERE key = 'vat_template'")?.value;
    for (const [k, v] of [['vat_template', storedName], ['vat_template_name', fixName(req.file.originalname)]]) {
      q.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v);
    }
    if (old) removeStored(old);
    audit(req, { action: 'invoice_settings', summary: `تحديث نموذج تقرير الضريبة: ${fixName(req.file.originalname)}` });
    done('success', 'تم حفظ النموذج، والتنزيل صار بنفس شكله');
  });
});

router.post('/admin/vat/ack/:readId', (req, res) => {
  ackNonTax(toInt(req.params.readId), req.user.id);
  res.redirect(`/admin/vat?year=${toInt(req.body.year, 0) || ''}&q=${toInt(req.body.q, 0) || ''}#alerts`);
});

router.post('/admin/vat/read-all', (req, res) => {
  if (!aiReady()) { flash(req, 'error', aiBlocked()); return res.redirect('/admin/vat'); }
  const subs = [...new Set(unreadFiles().map((f) => f.submission_id))];
  let n = 0;
  for (const id of subs) n += queueSubmission(id, req.user.id, { force: true });
  audit(req, { action: 'invoice_read', summary: `قراءة ${n} ملف فواتير لم تُقرأ` });
  flash(req, 'success', n ? `بدأت قراءة ${n} ملف في الخلفية` : 'لا توجد ملفات تنتظر القراءة');
  res.redirect('/admin/vat');
});

// الموافقة على القراءة بالذكاء الاصطناعي (أو سحبها)
router.post('/admin/vat/ai-consent', (req, res) => {
  if (req.body.on === '1') {
    if (req.body.ack !== '1') { flash(req, 'error', 'ضعي علامة الإقرار بإشعار الخصوصية أولاً'); return res.redirect('/admin/vat#auto-read'); }
    setAiConsent(req.user);
    if (req.body.auto === '1') setAutoRead(true);
    audit(req, { action: 'invoice_settings', summary: `الموافقة على قراءة الفواتير بالذكاء الاصطناعي (إرسالها لخدمة Anthropic) والإقرار بإشعار الخصوصية${req.body.auto === '1' ? '، مع تشغيل القراءة التلقائية' : ''}` });
    flash(req, 'success', 'فُعّلت القراءة بالذكاء الاصطناعي');
  } else {
    const n = setAiConsent(null);
    audit(req, { action: 'invoice_settings', summary: `سحب الموافقة على قراءة الفواتير بالذكاء الاصطناعي${n ? ` وإلغاء ${n} ملف كان ينتظر القراءة` : ''}` });
    flash(req, 'success', 'أُوقفت القراءة بالذكاء الاصطناعي، ولن يُرسل أي ملف');
  }
  res.redirect('/admin/vat#auto-read');
});

router.post('/admin/vat/auto', (req, res) => {
  if (req.body.on === '1' && !aiReady()) { flash(req, 'error', aiBlocked()); return res.redirect('/admin/vat#auto-read'); }
  setAutoRead(req.body.on === '1');
  audit(req, { action: 'invoice_settings', summary: req.body.on === '1' ? 'تشغيل القراءة التلقائية للفواتير' : 'إيقاف القراءة التلقائية للفواتير' });
  res.redirect('/admin/vat');
});

/** عدد تنبيهات الفواتير غير الضريبية (للقائمة) */
export function vatBadge(req, res, next) {
  if (req.user?.isAdmin) res.locals.vatAlerts = alertsCount();
  next();
}
export { readsForSubmission, READ_KINDS };
