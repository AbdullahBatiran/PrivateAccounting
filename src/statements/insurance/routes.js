// صفحة "بيان التأمينات": رفع الفاتورة التفصيلية للتأمينات، معاينة البيان ومطابقته لمستحقات الشهر، ثم التنزيل أو الحفظ في سطح المكتب
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { config } from '../../config.js';
import { flash, csrfOk } from '../../auth.js';
import { audit } from '../../audit.js';
import { upload, cleanupTemp, contentDisposition, fixName } from '../../files.js';
import { currentPeriod, isValidPeriod, shiftPeriod, fmtPeriod, fmtDateTime, fmtAmount, str } from '../../util.js';
import { MONTHS, SECTIONS, CITY_ORDER, normCity, saveToSalaryFolder, salaryFolder } from '../common.js';
import { employeeById, upsertEmployee } from '../employees.js';
import {
  storeInvoice, invoiceById, moveInvoice, buildModel, seedEmployees, writeXlsx, fileName, saveLink, setMonthSection, SECTION_LABEL, UNKNOWN_CITY,
} from './build.js';

export const router = Router();
const BASE = '/admin/statements/insurance';
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const pickPeriod = (v) => (isValidPeriod(v) ? v : currentPeriod());
const back = (period, hash = '') => `${BASE}?period=${period}${hash}`;
function yearChoices(period) {
  const cur = Number(currentPeriod().slice(0, 4));
  const set = new Set([Number(period.slice(0, 4))]);
  for (let y = 2025; y <= cur + 1; y++) set.add(y);
  return [...set].sort((a, b) => b - a);
}
function safeBuild(period) {
  try { return { model: buildModel(period), error: null }; } catch (e) { console.error('insurance build', e); return { model: null, error: e.message }; }
}

router.get(BASE, (req, res) => {
  const ym = /^\d{4}$/.test(str(req.query.year, 4)) && /^(0[1-9]|1[0-2])$/.test(str(req.query.month, 2)) ? `${str(req.query.year, 4)}-${str(req.query.month, 2)}` : '';
  const period = pickPeriod(ym || str(req.query.period, 7));
  const { model, error } = safeBuild(period);
  const allCities = [...new Set([...CITY_ORDER, ...(model?.rows || []).map((r) => r.city).filter(Boolean)])];
  res.render('admin/statements/insurance', {
    title: 'بيان التأمينات', period, monthNames: MONTHS, years: yearChoices(period), model, error, fmtAmount, fmtPeriod, fmtDateTime, shiftPeriod,
    sections: SECTIONS, SECTION_LABEL, cities: allCities, UNKNOWN_CITY, fileName: fileName(period), desktopOn: !!config.monthlyDir,
    salaryDir: config.monthlyDir ? path.relative(config.monthlyDir, salaryFolder(period)) : '',
  });
});

// ---------- رفع الفاتورة التفصيلية ----------
router.post(`${BASE}/upload`, (req, res) => {
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const period = pickPeriod(str(req.body?.period, 7));
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(back(period)); };
    if (err) return fail('تعذّر استلام الملف (قد يكون أكبر من الحد المسموح)');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّثي الصفحة');
    if (!req.file) return fail('اختاري ملف الفاتورة التفصيلية');
    const name = fixName(req.file.originalname);
    if (!/\.xlsx?$/i.test(name)) return fail('الملف لازم يكون Excel (الفاتورة التفصيلية من موقع التأمينات)');
    let r;
    try {
      const buf = fs.readFileSync(req.file.path);
      // شهر البيان = شهر الفاتورة + 1 (شهر السداد) ما لم تختر المشرفة الشهر المفتوح
      const dest = str(req.body.target, 10) === 'page' ? period : null;
      r = storeInvoice({ period: dest, fallback: period, originalName: name, buf, userId: req.user.id });
    } catch (e) { return fail(`تعذّرت قراءة الفاتورة: ${e.message}`); }
    cleanupTemp(tmp);
    if (!r.parsed.subs.length) flash(req, 'error', 'ما لقيت مشتركات في ورقة «الاشتراكات»');
    try { seedEmployees(buildModel(r.period)); } catch (e) { console.error('insurance seed', e); }
    audit(req, { action: 'statement_insurance', entityType: 'statement', entityId: r.id, summary: `رفع الفاتورة التفصيلية للتأمينات (${r.parsed.periodText || '—'}) لبيان ${fmtPeriod(r.period)}`, details: { الملف: name, المشتركات: r.parsed.subs.length, التسويات: r.parsed.adjs.length } });
    const invMonth = r.parsed.invoicePeriod ? fmtPeriod(r.parsed.invoicePeriod) : 'غير معروف';
    flash(req, 'success', `تم رفع الفاتورة: شهر الفاتورة ${invMonth}، ${r.parsed.subs.length} مشتركة${r.parsed.adjs.length ? ` و${r.parsed.adjs.length} تسوية مدينة` : ''}، وتظهر في بيان ${fmtPeriod(r.period)}`);
    res.redirect(back(r.period));
  });
});

// نقل الفاتورة لبيان شهر آخر
router.post(`${BASE}/move`, (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return res.redirect(back(period)); }
  const inv = invoiceById(req.body.id);
  const to = str(req.body.to, 7);
  if (!inv || !isValidPeriod(to)) { flash(req, 'error', 'اختاري الشهر'); return res.redirect(back(period)); }
  moveInvoice(inv.id, to);
  audit(req, { action: 'statement_insurance', entityType: 'statement', entityId: inv.id, summary: `نقل فاتورة التأمينات من بيان ${fmtPeriod(inv.period)} إلى بيان ${fmtPeriod(to)}` });
  flash(req, 'success', `الفاتورة الآن في بيان ${fmtPeriod(to)}`);
  res.redirect(back(to));
});

// تنزيل الفاتورة الأصلية المرفوعة
router.get(`${BASE}/invoice/:id`, (req, res) => {
  const inv = invoiceById(req.params.id);
  if (!inv || !fs.existsSync(inv.stored)) return res.status(404).send('غير موجود');
  res.set({ 'Content-Type': XLSX_TYPE, 'Content-Disposition': contentDisposition('attachment', inv.original_name) });
  res.send(fs.readFileSync(inv.stored));
});

// ---------- قرارات المشرفة ----------
// ربط اسم من البيان السابق برقم هوية في الفاتورة
router.post(`${BASE}/link`, (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return res.redirect(back(period)); }
  const { model } = safeBuild(period);
  const prevName = str(req.body.prev_name, 200).trim();
  const nid = str(req.body.nid, 20).trim();
  const row = model?.rows.find((r) => r.nid === nid);
  if (!model || !prevName || !row) { flash(req, 'error', 'اختاري الاسمين للربط'); return res.redirect(back(period, '#decisions')); }
  saveLink(prevName, nid);
  const m = model.missing.find((x) => x.name === prevName);
  const e = employeeById(nid);
  upsertEmployee(nid, { gosi_name: row.name, name_ar: e?.name_ar ? undefined : prevName, section: e?.section ? undefined : m?.key, city: e?.city || !m?.city ? undefined : m.city });
  audit(req, { action: 'statement_insurance', entityType: 'employee', summary: `ربط اسم في بيان التأمينات السابق باسم التأمينات (${fmtPeriod(period)})` });
  flash(req, 'success', `تم الربط: «${prevName}» = «${row.name}»`);
  res.redirect(back(period, '#decisions'));
});

// مدينة (وقسم) موظفة جديدة أو مدينتها غير معروفة — تُحفظ في سجل الموظفات
router.post(`${BASE}/city`, (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return res.redirect(back(period)); }
  const nid = str(req.body.nid, 20).trim();
  const city = normCity(str(req.body.city, 40));
  const section = SECTION_LABEL[str(req.body.section, 20)] ? str(req.body.section, 20) : undefined;
  const { model } = safeBuild(period);
  const row = model?.rows.find((r) => r.nid === nid);
  if (!row || (!city && !section)) { flash(req, 'error', 'اختاري المدينة'); return res.redirect(back(period, '#decisions')); }
  upsertEmployee(nid, { gosi_name: row.name, city: city || undefined, section });
  audit(req, { action: 'statement_insurance', entityType: 'employee', summary: `تحديد ${section ? 'قسم ومدينة' : 'مدينة'} موظفة في بيان التأمينات (${fmtPeriod(period)})` });
  flash(req, 'success', `تم حفظ ${city ? `مدينة «${city}»` : ''}${section ? ` وقسم «${SECTION_LABEL[section]}»` : ''} لـ ${row.name}`);
  res.redirect(back(period, '#decisions'));
});

// تغيير قسم موظفة لهذا الشهر فقط (مثل الموظفتين اللتين تتنقلان بين الأقسام)
router.post(`${BASE}/placement`, (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return res.redirect(back(period)); }
  const nid = str(req.body.nid, 20).trim();
  const section = SECTION_LABEL[str(req.body.section, 20)] ? str(req.body.section, 20) : '';
  const city = req.body.city !== undefined ? normCity(str(req.body.city, 40)) : undefined;
  const { model } = safeBuild(period);
  const row = model?.rows.find((r) => r.nid === nid);
  if (!row) { flash(req, 'error', 'اختاري الموظفة'); return res.redirect(back(period, '#placement')); }
  setMonthSection(nid, period, section, city);
  audit(req, { action: 'statement_insurance', entityType: 'employee', summary: section ? `قسم موظفة لشهر ${fmtPeriod(period)}: ${SECTION_LABEL[section]}` : `إلغاء تغيير قسم موظفة لشهر ${fmtPeriod(period)}` });
  flash(req, 'success', section ? `${row.name} في «${SECTION_LABEL[section]}» لشهر ${fmtPeriod(period)} فقط` : `${row.name} رجعت لقسمها المعتاد`);
  res.redirect(back(period, '#placement'));
});

// ---------- الملف ----------
router.get(`${BASE}/excel`, (req, res) => {
  const period = pickPeriod(str(req.query.period, 7));
  const { model, error } = safeBuild(period);
  if (!model) { flash(req, 'error', error || 'ارفعي الفاتورة التفصيلية أولاً'); return res.redirect(back(period)); }
  const buf = writeXlsx(model);
  audit(req, { action: 'statement_insurance', entityType: 'statement', summary: `تنزيل ${fileName(period)}` });
  res.set({ 'Content-Type': XLSX_TYPE, 'Content-Disposition': contentDisposition('attachment', fileName(period)) });
  res.send(buf);
});

router.post(`${BASE}/save`, (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return res.redirect(back(period)); }
  const { model, error } = safeBuild(period);
  if (!model) { flash(req, 'error', error || 'ارفعي الفاتورة التفصيلية أولاً'); return res.redirect(back(period)); }
  if (!model.ok) { flash(req, 'error', `ما حفظت الملف: الإجمالي ${fmtAmount(model.total)} لا يطابق مستحقات الشهر ${fmtAmount(model.target)} (الفرق ${fmtAmount(model.diff)})`); return res.redirect(back(period)); }
  try {
    seedEmployees(model);
    const { file, replaced } = saveToSalaryFolder(period, fileName(period), writeXlsx(model));
    audit(req, { action: 'statement_insurance', entityType: 'statement', summary: `حفظ ${fileName(period)} في سطح المكتب`, details: { المسار: path.relative(config.monthlyDir, file), 'استبدل ملفاً سابقاً': replaced ? 'نعم' : 'لا' } });
    flash(req, 'success', `تم الحفظ في ${path.relative(config.monthlyDir, file)}${replaced ? ' (الملف السابق محفوظ نسخة منه في النظام)' : ''}`);
  } catch (e) { flash(req, 'error', `تعذّر الحفظ: ${e.message}`); }
  res.redirect(back(period));
});
