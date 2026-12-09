// صفحة "تقارير الحالات": رفع ملف بيان الدور الشهري، مراجعة الأيام، وتنزيل تقارير الدور والفاتورة والمستخلصات
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import { ZipArchive } from 'archiver';
import { q, tx } from '../db.js';
import { config } from '../config.js';
import { requireLogin, requireAdmin, flash, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import { upload, cleanupTemp, validateAndStore, storedPath, removeStored, contentDisposition, fixName, UserError } from '../files.js';
import { currentPeriod, isValidPeriod, shiftPeriod, fmtPeriod, fmtDateTime, fmtAmount, str, MONTHS_AR } from '../util.js';
import { parseCasesWorkbook, monthReport, REGIONS, DARS, saveAlias, fmtDay, monthBounds, loadFixes, saveFix, clearFix, isoDay } from '../cases.js';
import { darReportXlsx, invoiceXlsx, fillExtract, readExtractTemplate, templateSupervisor, readExtractValues } from '../casesOut.js';
import { monthRevenue, signedFor, getRates, setRates } from '../caseRevenue.js';

export const router = Router();
router.use('/admin/cases', requireLogin, requireAdmin);

/** الشهر المطلوب، والافتراضي: الشهر السابق (التقارير تُعد بعد انتهاء الشهر) */
const pickPeriod = (v) => (isValidPeriod(v) ? v : shiftPeriod(currentPeriod(), -1));
const back = (period) => `/admin/cases?period=${period}`;

const activeUpload = (period) => q.get(
  `SELECT cu.*, u.full_name AS uploader FROM case_uploads cu JOIN users u ON u.id = cu.uploaded_by
    WHERE cu.period = ? AND cu.deleted_at IS NULL ORDER BY cu.id DESC LIMIT 1`, period,
);
const templates = () => new Map(q.all('SELECT * FROM case_templates').map((t) => [t.region_key, t]));

/** رقم التقرير لشهر معيّن: رقم النموذج + عدد الأشهر بين شهر النموذج والشهر المطلوب */
function reportNoFor(tpl, period) {
  if (!tpl?.report_no || !tpl.period) return null;
  const [y1, m1] = tpl.period.split('-').map(Number);
  const [y2, m2] = period.split('-').map(Number);
  const n = tpl.report_no + (y2 * 12 + m2) - (y1 * 12 + m1);
  return n > 0 ? n : null;
}

function loadReport(up, period) {
  const parsed = parseCasesWorkbook(fs.readFileSync(storedPath(up.stored_name)));
  return { parsed, report: monthReport(parsed, period) };
}

/** إيرادات شهر من تقرير الحالات (بعد خصم المؤشرات)، أو null إن لم يُرفع بيان الدور لذلك الشهر */
export function caseRevenueFor(period) {
  const up = activeUpload(period);
  if (!up) return null;
  try { return monthRevenue(loadReport(up, period).report, extractEdits(period), signedFor(period)); } catch { return null; }
}

/** عدد الحالات وأيام الإقامة لكل دار في شهر (من تقرير الحالات)، أو null إن لم يُرفع بيان الدور لذلك الشهر */
export function caseStatsFor(period) {
  const up = activeUpload(period);
  if (!up) return null;
  try {
    const { report } = loadReport(up, period);
    return new Map(report.dars.map((d) => [d.dar, { cases: new Set(d.lines.map((l) => l.key)).size, days: d.adult + d.child }]));
  } catch { return null; }
}

// أشهر للاختيار: من بداية سنوات النظام السابقة حتى الشهر الحالي
/** السنوات في قائمة الاختيار: من 2024 حتى السنة القادمة، مع سنة الشهر المعروض */
function yearChoices(period) {
  const cur = Number(currentPeriod().slice(0, 4));
  const set = new Set([Number(period.slice(0, 4))]);
  for (let y = 2024; y <= cur + 1; y++) set.add(y);
  return [...set].sort((a, b) => b - a);
}

function periodChoices() {
  const out = [];
  const cur = currentPeriod();
  for (let p = cur, i = 0; i < 30; i++, p = shiftPeriod(p, -1)) out.push(p);
  return out;
}

router.get('/admin/cases', (req, res) => {
  // الشهر والسنة من قائمتين منفصلتين، أو period=YYYY-MM من الروابط
  const ym = /^\d{4}$/.test(str(req.query.year, 4)) && /^(0[1-9]|1[0-2])$/.test(str(req.query.month, 2)) ? `${str(req.query.year, 4)}-${str(req.query.month, 2)}` : '';
  const period = pickPeriod(ym || str(req.query.period, 7));
  const up = activeUpload(period);
  let report = null; let parseError = null; let sheets = [];
  if (up) {
    try {
      const r = loadReport(up, period);
      report = r.report; sheets = r.parsed.sheets;
    } catch (e) {
      parseError = 'تعذّرت قراءة الملف المرفوع. تأكدي أنه ملف "بيان الدور" بصيغة Excel.';
      console.error('cases parse', e);
    }
  }
  const tpls = templates();
  const history = q.all(
    `SELECT cu.id, cu.period, cu.original_name, cu.created_at, u.full_name AS uploader FROM case_uploads cu JOIN users u ON u.id = cu.uploaded_by
      WHERE cu.deleted_at IS NULL ORDER BY cu.period DESC, cu.id DESC LIMIT 24`,
  );
  const nos = REGIONS.map((r) => reportNoFor(tpls.get(r.key), period)).filter(Boolean);
  res.render('admin/cases', {
    title: 'تقارير الحالات', period, periods: periodChoices(), monthNames: MONTHS_AR, years: yearChoices(period), up, report, parseError, sheets, history,
    regions: REGIONS, dars: DARS, tpls, supervisors: templateSupervisors(tpls), defaultNo: nos.length && nos.every((n) => n === nos[0]) ? nos[0] : '',
    extracts: extractEdits(period), reportNoFor,
    revenue: report ? monthRevenue(report, extractEdits(period), signedFor(period)) : null, fmtAmount,
    fixes: [...loadFixes().values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at)), isoDay,
    fmtDay, fmtPeriod, fmtDateTime, shiftPeriod, monthName: MONTHS_AR[Number(period.slice(5)) - 1],
    ...(config.monthlyDir ? (() => { const d = monthFolder(period); return { desktopPath: path.relative(config.monthlyDir, d), desktopFolder: path.basename(d) }; })() : { desktopPath: '', desktopFolder: '' }),
  });
});

// ---------- رفع ملف بيان الدور ----------
router.post('/admin/cases/upload', (req, res) => {
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const period = pickPeriod(str(req.body?.period, 7));
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(back(period)); };
    if (err) return fail('تعذّر استلام الملف (قد يكون أكبر من الحد المسموح)');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّثي الصفحة');
    if (!req.file) return fail('اختاري ملف بيان الدور');
    if (!/\.xlsx?$/i.test(fixName(req.file.originalname))) return fail('الملف لازم يكون Excel (نزّليه من قوقل شيت: ملف ← تنزيل ← Microsoft Excel)');
    // يُقرأ قبل الحفظ للتأكد أنه ملف بيان الدور
    let parsed;
    try { parsed = parseCasesWorkbook(fs.readFileSync(req.file.path)); } catch { return fail('تعذّرت قراءة الملف، تأكدي أنه ملف Excel سليم'); }
    if (!parsed.cases.length) return fail('ما لقيت حالات في الملف: لازم يكون فيه عمود "اسم الحالة" و"تاريخ الدخول"');
    let s;
    try { s = validateAndStore(req.file); } catch (e) {
      if (e instanceof UserError) return fail(e.message);
      throw e;
    }
    tx(() => {
      const r = q.run('INSERT INTO case_uploads (period, original_name, stored_name, size, sha256, uploaded_by) VALUES (?,?,?,?,?,?)',
        period, s.originalName, s.storedName, s.size, s.sha256, req.user.id);
      audit(req, { action: 'cases_upload', entityType: 'cases', entityId: Number(r.lastInsertRowid), summary: `رفع بيان الدور لشهر ${fmtPeriod(period)} (${parsed.cases.length} حالة)`, details: { الملف: s.originalName } });
    });
    flash(req, 'success', `تم رفع ${s.originalName}: ${parsed.cases.length} حالة في ${parsed.sheets.length} ورقة`);
    res.redirect(back(period));
  });
});

// ---------- ربط اسم مدينة مكتوب في الشيت بدار ----------
router.post('/admin/cases/alias', (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  const raw = str(req.body.raw, 100);
  const dar = str(req.body.dar, 50);
  if (!raw || !(dar === '-' || DARS.includes(dar))) { flash(req, 'error', 'اختاري الدار'); return res.redirect(back(period)); }
  saveAlias(raw, dar);
  audit(req, { action: 'cases_alias', entityType: 'cases', summary: dar === '-' ? `استبعاد "${raw}" من تقارير الحالات` : `ربط "${raw}" بدار ${dar} في تقارير الحالات` });
  flash(req, 'success', dar === '-' ? `"${raw}" لن تُحسب في التقارير` : `حالات "${raw}" صارت تُحسب في دار ${dar}`);
  res.redirect(back(period));
});

// ---------- الرد على التنبيهات وتصحيحها (يبقى التصحيح للأشهر القادمة) ----------
const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** تاريخ مكتوب سنة/شهر/يوم (أو يوم/شهر/سنة، بأرقام عربية أو لاتينية) → YYYY-MM-DD، وإلا كما هو */
function ymd(s) {
  const t = String(s || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[‎‏\s]/g, '');
  if (!t) return '';
  let m = t.match(/^(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})$/);
  if (!m) { const r = t.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/); if (r) m = [r[0], r[3], r[2], r[1]]; }
  if (!m) return t;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return t; // تاريخ غير موجود مثل 31/2
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
router.post('/admin/cases/fix', (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  const go = (type, msg) => { flash(req, type, msg); res.redirect(back(period) + '#' + (str(req.body.anchor, 30) || 'alerts')); };
  const key = str(req.body.key, 400);
  const name = str(req.body.name, 200);
  const sheet = str(req.body.sheet, 100);
  if (!key || !name || !sheet) return go('error', 'بيانات الحالة ناقصة');
  const fields = { note: str(req.body.note, 500) || null };
  const what = str(req.body.what, 20);
  if (what === 'stay') {
    const si = str(req.body.stay, 1) === '2' ? 2 : 1;
    if (req.body.skip === '1') {
      Object.assign(fields, { [`s${si}_skip`]: 1, [`s${si}_in`]: null, [`s${si}_out`]: null });
    } else {
      const din = ymd(str(req.body.in, 20)); const dout = ymd(str(req.body.out, 20));
      if (!ISO.test(din)) return go('error', 'اكتبي تاريخ الدخول بصيغة سنة/شهر/يوم، مثل 2026/10/05');
      if (dout && !ISO.test(dout)) return go('error', 'تاريخ الخروج غير صحيح: اكتبيه بصيغة سنة/شهر/يوم');
      if (dout && dout < din) return go('error', 'تاريخ الخروج قبل تاريخ الدخول');
      const today = new Date().toISOString().slice(0, 10);
      if (din > today || (dout && dout > today)) return go('error', `التاريخ بعد اليوم (${dout > today ? dout : din}): تأكدي من السنة`);
      Object.assign(fields, { [`s${si}_in`]: din, [`s${si}_out`]: dout || null, [`s${si}_skip`]: null });
    }
  } else if (what === 'category') {
    const cat = str(req.body.category, 10);
    if (!['child', 'adult'].includes(cat)) return go('error', 'اختاري الفئة');
    Object.assign(fields, { category: cat, adult_from: null });
  } else if (what === 'case') {
    // تعديل حالة من جدول الدار: الفئة (أو بالغة ابتداءً من تاريخ) وتاريخا الإقامة
    const labels = [];
    const cat = str(req.body.category, 10);
    if (cat === 'split') {
      const af = ymd(str(req.body.adult_from, 20));
      if (!ISO.test(af)) return go('error', 'اكتبي تاريخ البلوغ (أول يوم تُحسب فيه بالغة) بصيغة سنة/شهر/يوم، مثل 2026/11/15');
      Object.assign(fields, { category: null, adult_from: af });
      labels.push(`بالغة ابتداءً من ${af}`);
    } else if (cat === 'child' || cat === 'adult') {
      Object.assign(fields, { category: cat, adult_from: null });
      labels.push(`الفئة: ${cat === 'child' ? 'طفل' : 'بالغ'}`);
    } else if (cat === 'sheet') {
      Object.assign(fields, { category: null, adult_from: null });
      labels.push('الفئة كما في الشيت');
    } else return go('error', 'اختاري الفئة');
    const si = str(req.body.stay, 1) === '2' ? 2 : 1;
    const din = ymd(str(req.body.in, 20)); const dout = ymd(str(req.body.out, 20));
    if (req.body.skip === '1') {
      Object.assign(fields, { [`s${si}_skip`]: 1, [`s${si}_in`]: null, [`s${si}_out`]: null });
      labels.push('استبعاد الإقامة');
    } else if (din !== str(req.body.orig_in, 20) || dout !== str(req.body.orig_out, 20)) {
      if (!ISO.test(din)) return go('error', 'اكتبي تاريخ الدخول بصيغة سنة/شهر/يوم، مثل 2026/10/05');
      if (dout && !ISO.test(dout)) return go('error', 'تاريخ الخروج غير صحيح: اكتبيه بصيغة سنة/شهر/يوم');
      if (dout && dout < din) return go('error', 'تاريخ الخروج قبل تاريخ الدخول');
      const today = new Date().toISOString().slice(0, 10);
      if (din > today || (dout && dout > today)) return go('error', `التاريخ بعد اليوم (${dout > today ? dout : din}): تأكدي من السنة`);
      Object.assign(fields, { [`s${si}_in`]: din, [`s${si}_out`]: dout || null, [`s${si}_skip`]: null });
      labels.push(`تاريخ الإقامة: ${din} ← ${dout || 'بدون خروج'}`);
    }
    fields.label = labels.join('، ');
  } else if (what !== 'note') return go('error', 'نوع التعديل غير معروف');
  const caseLabel = fields.label; delete fields.label;
  saveFix({ key, name, sheet, reportNo: str(req.body.report_no, 60), ...fields }, req.user.id);
  const label = what === 'case' ? `تعديل حالة (${caseLabel})` : what === 'stay' ? (req.body.skip === '1' ? 'استبعاد إقامة' : 'تصحيح تاريخ إقامة') : what === 'category' ? `تحديد الفئة: ${fields.category === 'child' ? 'طفل' : 'بالغ'}` : 'رد على تنبيه';
  audit(req, { action: 'cases_fix', entityType: 'cases', summary: `${label} — ${name} (${sheet})`, details: { ...(fields.note ? { الرد: fields.note } : {}) } });
  go('success', `تم الحفظ: ${label} للحالة ${name}`);
});

router.post('/admin/cases/fix/clear', (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  const key = str(req.body.key, 400);
  clearFix(key);
  audit(req, { action: 'cases_fix', entityType: 'cases', summary: `إلغاء تعديل الحالة ${str(req.body.name, 200)}` });
  flash(req, 'success', 'ألغي التعديل، ورجعت الحالة كما في الشيت');
  res.redirect(back(period) + '#fixes');
});

// ---------- نماذج المستخلصات (Word) ----------
const regionWord = (r) => r.title.replace(/^(المنطقة|منطقة)\s+/, '');
function detectRegion(fileName, regionText) {
  const hay = `${fileName} ${regionText}`;
  const found = REGIONS.filter((r) => hay.includes(regionWord(r)));
  return found.length === 1 ? found[0] : null;
}

router.post('/admin/cases/templates', (req, res) => {
  upload.array('files', 20)(req, res, (err) => {
    const tmp = req.files || [];
    const period = pickPeriod(str(req.body?.period, 7));
    const done = () => { cleanupTemp(tmp); res.redirect(back(period) + '#templates'); };
    if (err) { flash(req, 'error', 'تعذّر استلام الملفات'); return done(); }
    if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return done(); }
    if (!tmp.length) { flash(req, 'error', 'اختاري ملفات المستخلصات (Word)'); return done(); }
    const forced = REGIONS.find((r) => r.key === str(req.body.region, 20));
    const ok = []; const bad = [];
    const dir = path.join(config.uploadDir, 'case-templates');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of tmp) {
      const name = fixName(f.originalname);
      if (!/\.docx$/i.test(name)) { bad.push(`${name}: لازم يكون Word بصيغة docx`); continue; }
      const buf = fs.readFileSync(f.path);
      let info;
      try {
        info = readExtractTemplate(buf);
        fillExtract(buf, { period: info.period || '2026-01', reportNo: 1, adult: 0, child: 0 }); // يتأكد أن الخانات موجودة
      } catch (e) { bad.push(`${name}: ${e.message}`); continue; }
      const region = forced || detectRegion(name, info.region);
      if (!region) { bad.push(`${name}: ما عرفت أي منطقة، ارفعيه مع اختيار المنطقة`); continue; }
      const storedName = path.join('case-templates', `${region.key}-${crypto.randomUUID()}.docx`);
      fs.writeFileSync(storedPath(storedName), buf);
      const old = q.get('SELECT stored_name FROM case_templates WHERE region_key = ?', region.key);
      q.run(`INSERT INTO case_templates (region_key, original_name, stored_name, report_no, period, uploaded_by, updated_at)
             VALUES (?,?,?,?,?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
             ON CONFLICT(region_key) DO UPDATE SET original_name = excluded.original_name, stored_name = excluded.stored_name,
               report_no = excluded.report_no, period = excluded.period, uploaded_by = excluded.uploaded_by, updated_at = excluded.updated_at`,
      region.key, name, storedName, info.reportNo, info.period, req.user.id);
      if (old) removeStored(old.stored_name);
      ok.push(`${region.title}${info.reportNo ? ` (رقم ${info.reportNo} — ${fmtPeriod(info.period)})` : ''}`);
    }
    if (ok.length) {
      audit(req, { action: 'cases_template', entityType: 'cases', summary: `تحديث نماذج المستخلصات: ${ok.join('، ')}` });
      flash(req, 'success', `تم حفظ نموذج: ${ok.join('، ')}`);
    }
    if (bad.length) flash(req, 'error', bad.join(' | '));
    done();
  });
});

// ---------- تنزيل الملفات ----------
const safeSeg = (s) => String(s).replace(/[\\/:*?"<>|]/g, '_');

/** ملفات الشهر كاملة: تقرير كل دار، وفاتورة جميع المدن، ومستخلص كل منطقة. dir: المجلد داخل الملف المضغوط */
function monthFiles(up, period, override) {
  const { report } = loadReport(up, period);
  const month = monthBounds(period).name;
  const tpls = templates();
  const parts = [];
  for (const d of report.dars) {
    if (!d.lines.length) continue; // دار بدون حالات: تظهر في الفاتورة فقط
    parts.push({ dir: 'تقارير بيان الحالات', name: `تقرير بيان حالات ${month} (${safeSeg(d.dar)}).xlsx`, buf: darReportXlsx(d, period) });
  }
  parts.push({ dir: '', name: `فاتورة شهر ${month}- جميع المدن.xlsx`, buf: invoiceXlsx(report) });
  const missing = [];
  const edits = extractEdits(period);
  for (const r of report.regions) {
    if (r.empty) continue; // لا حالات: في فاتورة جميع المدن فقط
    const t = tpls.get(r.key);
    if (!t) { missing.push(r.title); continue; }
    try {
      const buf = fillExtract(fs.readFileSync(storedPath(t.stored_name)), extractValues(r, period, t, edits.get(r.key), override));
      parts.push({ dir: 'المستخلصات', name: `مستخلص شهر ${month} ${safeSeg(r.title)}.docx`, buf });
    } catch (e) { missing.push(`${r.title} (${e.code === 'ENOENT' ? 'ملف النموذج مفقود: أعيدي رفعه' : e.message})`); }
  }
  return { parts, missing, month };
}

/** مجلد فواتير الشهر على سطح المكتب: <السنة>\<رقم الشهر><اسمه>\فواتير <الشهر> (يُستخدم الموجود إن وُجد) */
function monthFolder(period) {
  const [y, m] = period.split('-');
  const name = monthBounds(period).name;
  const yearDir = path.join(config.monthlyDir, y);
  const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
  const monthName = dirs(yearDir).find((n) => new RegExp(`^0?${Number(m)}(?!\\d)`).test(n.trim()) || n.includes(name)) || `${Number(m)}${name}`;
  const monthDir = path.join(yearDir, monthName);
  const inv = dirs(monthDir).find((n) => n.includes('فواتير')) || `فواتير ${name}`;
  return path.join(monthDir, inv);
}

/** هل الملف موجود ومقفول (مفتوح في Excel أو برنامج آخر)؟ */
function isLocked(file) {
  if (!fs.existsSync(file)) return false;
  try { fs.closeSync(fs.openSync(file, 'r+')); return false; } catch (e) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) return true;
    throw e;
  }
}

/** يحفظ ملفات الشهر في مجلده على سطح المكتب، ويزيل ملفات النظام القديمة التي لم تعد مطلوبة */
export function saveMonthToDesktop(period, override = null) {
  const up = activeUpload(period);
  if (!up) throw new UserError('ارفعي ملف بيان الدور لهذا الشهر أولاً');
  if (!config.monthlyDir) throw new UserError('لم يُحدد مجلد سطح المكتب في إعدادات النظام (MONTHLY_DIR)');
  const { parts, missing } = monthFiles(up, period, override);
  const dir = monthFolder(period);
  fs.mkdirSync(dir, { recursive: true });
  // الملف الموجود بنفس الاسم يُحفظ نسخة منه داخل النظام قبل استبداله
  const keep = path.join(config.dataDir, 'backups', 'desktop-replaced', new Date().toISOString().replace(/[:.]/g, '-'));
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const track = (target, buf) => q.run(`INSERT INTO desktop_files (path, sha256, period) VALUES (?,?,?)
    ON CONFLICT(path) DO UPDATE SET sha256 = excluded.sha256, period = excluded.period, saved_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`, target, sha(buf), period);
  // ملف مفتوح في Excel مقفول ولا يمكن استبداله: نتوقف قبل كتابة أي ملف ونذكر اسمه
  const locked = parts.filter((p) => isLocked(path.join(dir, p.name))).map((p) => p.name);
  if (locked.length) {
    throw new UserError(`${locked.length > 1 ? 'هذه الملفات مفتوحة' : 'هذا الملف مفتوح'} في Excel على الجهاز: ${locked.map((n) => `«${n}»`).join('، ')}. أغلقيه${locked.length > 1 ? 'ا' : ''} ثم اضغطي «حفظ في سطح المكتب» مرة أخرى — لم يُحفظ أي ملف.`);
  }
  let replaced = 0;
  const written = new Set();
  for (const p of parts) {
    const target = path.join(dir, p.name);
    written.add(target);
    if (fs.existsSync(target)) {
      if (fs.readFileSync(target).equals(p.buf)) { track(target, p.buf); continue; }
      fs.mkdirSync(keep, { recursive: true }); fs.copyFileSync(target, path.join(keep, p.name)); replaced++;
    }
    fs.writeFileSync(target, p.buf);
    track(target, p.buf);
  }
  // ملفات حفظها النظام سابقاً لهذا الشهر ولم تعد مطلوبة (مثل مستخلص منطقة أصبحت بلا حالات): تُنقل لنسخة داخل النظام.
  // الملف الذي عدّلته المشرفة بعد الحفظ لا يُمس
  let removed = 0; const keptEdited = [];
  for (const row of q.all('SELECT * FROM desktop_files WHERE period = ?', period)) {
    if (written.has(row.path) || path.dirname(row.path) !== dir) continue;
    if (fs.existsSync(row.path)) {
      if (sha(fs.readFileSync(row.path)) !== row.sha256) { keptEdited.push(path.basename(row.path)); q.run('DELETE FROM desktop_files WHERE path = ?', row.path); continue; }
      fs.mkdirSync(keep, { recursive: true }); fs.copyFileSync(row.path, path.join(keep, path.basename(row.path))); fs.rmSync(row.path); removed++;
    }
    q.run('DELETE FROM desktop_files WHERE path = ?', row.path);
  }
  return { up, dir, count: parts.length, replaced, removed, keptEdited, missing };
}

// حفظ ملفات الشهر في مجلد "فواتير الشهر" على سطح المكتب (كما ترتبها المشرفة كل شهر)
router.post('/admin/cases/save-desktop', (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  let r;
  try { r = saveMonthToDesktop(period, Number(str(req.body.no, 6)) || null); } catch (e) {
    if (!(e instanceof UserError)) throw e;
    flash(req, 'error', e.message); return res.redirect(back(period));
  }
  audit(req, { action: 'cases_download', entityType: 'cases', entityId: r.up.id, summary: `حفظ تقارير الحالات لشهر ${fmtPeriod(period)} في سطح المكتب: ${r.dir}` });
  flash(req, 'success', `تم حفظ ${r.count} ملف في: ${r.dir}${r.replaced ? ` (استُبدل ${r.replaced} ملف قديم بنفس الاسم، ونسخته محفوظة في النظام)` : ''}`);
  if (r.removed) flash(req, 'success', `أُزيل ${r.removed} ملف قديم لم يعد مطلوباً (مثل مستخلص منطقة ليس فيها حالات)، ونسخته محفوظة في النظام`);
  if (r.keptEdited.length) flash(req, 'error', `ملفات قديمة لم تعد مطلوبة لكنها عُدّلت بعد الحفظ فتُركت كما هي: ${r.keptEdited.join('، ')}`);
  if (r.missing.length) flash(req, 'error', `مستخلصات لم تُجهز لعدم وجود نموذج لها: ${r.missing.join('، ')}`);
  res.redirect(back(period));
});

// ---------- الإيرادات: المستخلصات الموقعة وأسعار الأيام ----------
const SIGNED_EXT = { '.pdf': /^%PDF/, '.docx': /^PK/, '.jpg': /^\xFF\xD8/, '.jpeg': /^\xFF\xD8/, '.png': /^\x89PNG/ };
const SIGNED_MIME = { '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };

router.post('/admin/cases/signed', (req, res) => {
  upload.array('files', 20)(req, res, (err) => {
    const tmp = req.files || [];
    const period = pickPeriod(str(req.body?.period, 7));
    const done = () => { cleanupTemp(tmp); res.redirect(back(period) + '#revenue'); };
    if (err) { flash(req, 'error', 'تعذّر استلام الملفات'); return done(); }
    if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return done(); }
    if (!tmp.length) { flash(req, 'error', 'اختاري ملفات المستخلصات الموقعة'); return done(); }
    const forced = REGIONS.find((r) => r.key === str(req.body.region, 20));
    const up = activeUpload(period);
    const calc = up ? loadReport(up, period).report.regions : [];
    const dir = path.join(config.uploadDir, 'case-signed');
    fs.mkdirSync(dir, { recursive: true });
    const ok = []; const bad = [];
    for (const f of tmp) {
      const name = fixName(f.originalname);
      const ext = path.extname(name).toLowerCase();
      const buf = fs.readFileSync(f.path);
      if (!SIGNED_EXT[ext] || !SIGNED_EXT[ext].test(buf.subarray(0, 4).toString('latin1'))) { bad.push(`${name}: المسموح PDF أو Word أو صورة`); continue; }
      let vals = null; let regionText = '';
      if (ext === '.docx') {
        try { vals = readExtractValues(buf); regionText = readExtractTemplate(buf).region; } catch (e) { bad.push(`${name}: ${e.message}`); continue; }
      }
      const region = forced || detectRegion(name, regionText);
      if (!region) { bad.push(`${name}: ما عرفت أي منطقة، ارفعيه مع اختيار المنطقة`); continue; }
      const storedName = path.join('case-signed', `${period}-${region.key}-${crypto.randomUUID()}${ext}`);
      fs.writeFileSync(storedPath(storedName), buf);
      tx(() => {
        q.run("UPDATE case_signed SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE period = ? AND region_key = ? AND deleted_at IS NULL", period, region.key);
        q.run('INSERT INTO case_signed (period, region_key, original_name, stored_name, uploaded_by) VALUES (?,?,?,?,?)', period, region.key, name, storedName, req.user.id);
        // مستخلص Word: أيامه ومؤشراته تُعتمد للإيراد (المساوي للمحسوب لا يُحفظ كتعديل)
        if (vals) {
          const c = calc.find((x) => x.key === region.key);
          const adult = vals.adult != null && vals.adult !== c?.adult ? vals.adult : null;
          const child = vals.child != null && vals.child !== c?.child ? vals.child : null;
          q.run(`INSERT INTO case_extracts (period, region_key, adult, child, ind1, ind2, updated_by, updated_at) VALUES (?,?,?,?,?,?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
                 ON CONFLICT(period, region_key) DO UPDATE SET adult = excluded.adult, child = excluded.child, ind1 = excluded.ind1, ind2 = excluded.ind2,
                   updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
          period, region.key, adult, child, vals.ind1 != null ? String(vals.ind1) : null, vals.ind2 != null ? String(vals.ind2) : null, req.user.id);
        }
      });
      ok.push(`${region.title}${vals ? ` (بالغين ${vals.adult ?? '—'}، أطفال ${vals.child ?? '—'}، مؤشرات ${vals.ind1 ?? 0}+${vals.ind2 ?? 0})` : ''}`);
    }
    if (ok.length) {
      audit(req, { action: 'cases_extract', entityType: 'cases', summary: `رفع مستخلصات موقعة لشهر ${fmtPeriod(period)}: ${ok.join('، ')}` });
      flash(req, 'success', `تم رفع المستخلص الموقّع: ${ok.join('، ')}${tmp.some((f) => !/\.docx$/i.test(f.originalname)) ? '. ملفات PDF والصور: اكتبي المؤشرات من "تعديلات المستخلصات" إن وُجدت' : ''}`);
    }
    if (bad.length) flash(req, 'error', bad.join(' | '));
    done();
  });
});

router.get('/admin/cases/signed/:id', (req, res) => {
  const s = q.get('SELECT * FROM case_signed WHERE id = ? AND deleted_at IS NULL', Number(req.params.id) || 0);
  if (!s) return res.status(404).render('error', { title: 'غير موجود', message: 'الملف غير موجود.' });
  const ext = path.extname(s.stored_name).toLowerCase();
  res.set({ 'Content-Type': SIGNED_MIME[ext] || 'application/octet-stream', 'Content-Disposition': contentDisposition(ext === '.docx' ? 'attachment' : 'inline', s.original_name) });
  res.sendFile(storedPath(s.stored_name));
});

router.post('/admin/cases/signed/:id/delete', (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  const s = q.get('SELECT * FROM case_signed WHERE id = ? AND deleted_at IS NULL', Number(req.params.id) || 0);
  if (s) {
    q.run("UPDATE case_signed SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", s.id);
    const region = REGIONS.find((r) => r.key === s.region_key);
    audit(req, { action: 'cases_extract', entityType: 'cases', summary: `حذف المستخلص الموقّع: ${region?.title || s.region_key} — ${fmtPeriod(s.period)}` });
    flash(req, 'success', `تم حذف المستخلص الموقّع لـ${region?.title || ''}`);
  }
  res.redirect(back(period) + '#revenue');
});

router.post('/admin/cases/rates', (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  const n = (k) => Number(String(req.body[k] ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[,٬\s]/g, ''));
  const r = { adult: n('adult'), child: n('child'), deduct: n('deduct'), fixedGross: n('fixedGross'), vatPct: n('vatPct') };
  if (Object.values(r).some((v) => !Number.isFinite(v) || v < 0) || r.vatPct > 100) { flash(req, 'error', 'الأسعار لازم تكون أرقاماً صحيحة'); return res.redirect(back(period) + '#revenue'); }
  const old = getRates();
  setRates(r);
  audit(req, { action: 'cases_extract', entityType: 'cases', summary: 'تعديل أسعار إيرادات الحالات',
    details: Object.fromEntries(Object.keys(r).filter((k) => r[k] !== old[k]).map((k) => [k, [old[k], r[k]]])) });
  flash(req, 'success', 'تم حفظ الأسعار');
  res.redirect(back(period) + '#revenue');
});

router.get('/admin/cases/download', (req, res) => {
  const period = pickPeriod(str(req.query.period, 7));
  const up = activeUpload(period);
  if (!up) { flash(req, 'error', 'ارفعي ملف بيان الدور لهذا الشهر أولاً'); return res.redirect(back(period)); }
  const override = Number(str(req.query.no, 6)) || null;
  const built = monthFiles(up, period, override);
  const parts = built.parts.map((p) => ({ name: p.dir ? `${p.dir}/${p.name}` : p.name, buf: p.buf }));
  const { missing } = built;
  if (missing.length) parts.push({ name: 'ملاحظات.txt', buf: Buffer.from(`﻿مستخلصات لم تُجهز لعدم وجود نموذج لها:\r\n${missing.join('\r\n')}\r\n`, 'utf8') });
  audit(req, { action: 'cases_download', entityType: 'cases', entityId: up.id, summary: `تنزيل تقارير الحالات لشهر ${fmtPeriod(period)}`, details: { ...(override ? { 'رقم التقرير': override } : {}) } });
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': contentDisposition('attachment', `تقارير الحالات - ${fmtPeriod(period)}.zip`) });
  const zip = new ZipArchive({ zlib: { level: 6 } });
  zip.on('error', (e) => { console.error('zip error', e); res.destroy(e); });
  zip.pipe(res);
  for (const p of parts) zip.append(p.buf, { name: p.name });
  zip.finalize();
});

// ---------- تعديلات المستخلصات وملاحظاتها (لكل منطقة في كل شهر) ----------
function extractEdits(period) {
  return new Map(q.all('SELECT e.*, u.full_name AS by_name FROM case_extracts e LEFT JOIN users u ON u.id = e.updated_by WHERE e.period = ?', period).map((e) => [e.region_key, e]));
}
/** القيم التي تُكتب في المستخلص: تعديل المشرفة إن وُجد، وإلا المحسوب */
function extractValues(r, period, tpl, e, override = null) {
  return {
    period,
    reportNo: e?.report_no ?? override ?? reportNoFor(tpl, period) ?? '',
    adult: e?.adult ?? r.adult,
    child: e?.child ?? r.child,
    reportDate: e?.report_date || null,
    ind1: e?.ind1 ?? '', ind2: e?.ind2 ?? '', note: e?.note ?? '',
    supervisor: tpl?.supervisor && (!tpl.supervisor_from || period >= tpl.supervisor_from) ? tpl.supervisor : '',
  };
}

// اسم رئيس الفريق المشرف المكتوب في كل نموذج (محفوظ مؤقتاً حسب ملف النموذج)
const supCache = new Map();
function templateSupervisors(tpls) {
  const out = new Map();
  for (const [key, t] of tpls) {
    if (!supCache.has(t.stored_name)) { try { supCache.set(t.stored_name, templateSupervisor(fs.readFileSync(storedPath(t.stored_name)))); } catch { supCache.set(t.stored_name, ''); } }
    out.set(key, supCache.get(t.stored_name));
  }
  return out;
}

// اسم رئيس الفريق المشرف لمنطقة (يُكتب في كل مستخلصاتها)
router.post('/admin/cases/supervisor', (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  const region = REGIONS.find((r) => r.key === str(req.body.region, 20));
  const t = region && templates().get(region.key);
  if (!t) { flash(req, 'error', 'ارفعي نموذج المنطقة أولاً'); return res.redirect(back(period) + '#templates'); }
  const name = str(req.body.supervisor, 80).replace(/\s+/g, ' ') || null;
  // يبدأ من الشهر المختار (الأشهر قبله تبقى كما كانت)
  const from = name && isValidPeriod(str(req.body.from, 7)) ? str(req.body.from, 7) : null;
  q.run('UPDATE case_templates SET supervisor = ?, supervisor_from = ? WHERE region_key = ?', name, from, region.key);
  const when = from ? ` ابتداءً من ${fmtPeriod(from)}` : '';
  audit(req, { action: 'cases_template', entityType: 'cases', summary: `رئيس الفريق المشرف في ${region.title}: ${name || 'كما في النموذج'}${when}` });
  flash(req, 'success', `تم حفظ رئيس الفريق المشرف في ${region.title}: ${name || 'كما في النموذج'}${when}`);
  res.redirect(back(period) + '#templates');
});
const intOrNull = (v) => { const t = String(v ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).trim(); return /^\d+$/.test(t) ? Number(t) : null; };

router.post('/admin/cases/extract', (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  const region = REGIONS.find((r) => r.key === str(req.body.region, 20));
  const go = (type, msg) => { flash(req, type, msg); res.redirect(back(period) + '#extracts'); };
  if (!region) return go('error', 'المنطقة غير معروفة');
  if (req.body.clear === '1') {
    q.run('DELETE FROM case_extracts WHERE period = ? AND region_key = ?', period, region.key);
    audit(req, { action: 'cases_extract', entityType: 'cases', summary: `إلغاء تعديلات مستخلص ${region.title} لشهر ${fmtPeriod(period)}` });
    return go('success', `رجع مستخلص ${region.title} للقيم المحسوبة`);
  }
  const dateRaw = str(req.body.report_date, 20);
  const reportDate = dateRaw ? ymd(dateRaw) : null;
  if (dateRaw && !ISO.test(reportDate)) return go('error', 'تاريخ التقرير غير صحيح: اكتبيه بصيغة سنة/شهر/يوم');
  const v = {
    adult: intOrNull(req.body.adult), child: intOrNull(req.body.child), report_no: intOrNull(req.body.report_no), report_date: reportDate,
    ind1: str(req.body.ind1, 20) || null, ind2: str(req.body.ind2, 20) || null, note: str(req.body.note, 2000) || null, internal_note: str(req.body.internal_note, 2000) || null,
  };
  // القيمة المساوية للمحسوب لا تُحفظ كتعديل (حتى يتحدث المستخلص إذا تغيّر الشيت)
  const up = activeUpload(period);
  const calc = up ? loadReport(up, period).report.regions.find((x) => x.key === region.key) : null;
  if (calc && v.adult === calc.adult) v.adult = null;
  if (calc && v.child === calc.child) v.child = null;
  if (v.report_no != null && v.report_no === reportNoFor(templates().get(region.key), period)) v.report_no = null;
  const [py, pm] = period.split('-').map(Number);
  const defDate = `${pm === 12 ? py + 1 : py}-${String(pm === 12 ? 1 : pm + 1).padStart(2, '0')}-01`;
  if (v.report_date === defDate) v.report_date = null;
  q.run(`INSERT INTO case_extracts (period, region_key, adult, child, report_no, report_date, ind1, ind2, note, internal_note, updated_by, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(period, region_key) DO UPDATE SET adult = excluded.adult, child = excluded.child, report_no = excluded.report_no,
           report_date = excluded.report_date, ind1 = excluded.ind1, ind2 = excluded.ind2, note = excluded.note, internal_note = excluded.internal_note,
           updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  period, region.key, v.adult, v.child, v.report_no, v.report_date, v.ind1, v.ind2, v.note, v.internal_note, req.user.id);
  const changed = [v.adult != null && `البالغين ${v.adult}`, v.child != null && `الأطفال ${v.child}`, v.report_no != null && `رقم التقرير ${v.report_no}`,
    v.report_date && `التاريخ ${v.report_date}`, v.ind1 && `المؤشر 1: ${v.ind1}`, v.ind2 && `المؤشر 2: ${v.ind2}`].filter(Boolean);
  audit(req, { action: 'cases_extract', entityType: 'cases', summary: `تعديل مستخلص ${region.title} لشهر ${fmtPeriod(period)}`,
    details: { ...(changed.length ? { التعديلات: changed.join('، ') } : {}), ...(v.note ? { الملاحظات: v.note } : {}), ...(v.internal_note ? { 'ملاحظة داخلية': v.internal_note } : {}) } });
  go('success', `تم حفظ مستخلص ${region.title}`);
});

/** رقم المستخلص لشهر معيّن لكل المناطق: يصبح هو المرجع، والأشهر التالية تزيد واحداً */
router.post('/admin/cases/report-no', (req, res) => {
  const period = pickPeriod(str(req.body.period, 7));
  const n = intOrNull(req.body.no);
  if (!n) { flash(req, 'error', 'اكتبي رقم المستخلص'); return res.redirect(back(period) + '#extracts'); }
  const count = q.get('SELECT COUNT(*) AS n FROM case_templates').n;
  if (!count) { flash(req, 'error', 'ارفعي نماذج المستخلصات أولاً'); return res.redirect(back(period) + '#templates'); }
  tx(() => {
    q.run('UPDATE case_templates SET report_no = ?, period = ?', n, period);
    // رقم المنطقة المعدّل يدوياً ويساوي الرقم الجديد لم يعد تعديلاً
    q.run('UPDATE case_extracts SET report_no = NULL WHERE period = ? AND report_no = ?', period, n);
  });
  audit(req, { action: 'cases_extract', entityType: 'cases', summary: `رقم مستخلصات شهر ${fmtPeriod(period)} صار ${n} لكل المناطق` });
  flash(req, 'success', `صار رقم مستخلصات ${fmtPeriod(period)} = ${n}، والشهر اللي بعده ${n + 1}`);
  res.redirect(back(period) + '#extracts');
});

// مستخلص منطقة واحدة (للمراجعة قبل التنزيل الكامل)
router.get('/admin/cases/extract', (req, res) => {
  const period = pickPeriod(str(req.query.period, 7));
  const region = REGIONS.find((r) => r.key === str(req.query.region, 20));
  const up = activeUpload(period);
  const t = region && templates().get(region.key);
  if (!up || !t) { flash(req, 'error', 'ارفعي بيان الدور ونموذج المستخلص أولاً'); return res.redirect(back(period) + '#extracts'); }
  const r = loadReport(up, period).report.regions.find((x) => x.key === region.key);
  if (r.empty) { flash(req, 'error', `${region.title} ليس فيها حالات هذا الشهر، فلا يُعد لها مستخلص`); return res.redirect(back(period) + '#extracts'); }
  const buf = fillExtract(fs.readFileSync(storedPath(t.stored_name)), extractValues(r, period, t, extractEdits(period).get(region.key)));
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Content-Disposition': contentDisposition('attachment', `مستخلص شهر ${monthBounds(period).name} ${region.title}.docx`) });
  res.send(buf);
});

// تقرير دار واحدة (للمراجعة السريعة)
router.get('/admin/cases/dar', (req, res) => {
  const period = pickPeriod(str(req.query.period, 7));
  const dar = str(req.query.dar, 50);
  const up = activeUpload(period);
  if (!up || !DARS.includes(dar)) return res.redirect(back(period));
  const d = loadReport(up, period).report.dars.find((x) => x.dar === dar);
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': contentDisposition('attachment', `تقرير بيان حالات ${monthBounds(period).name} (${dar}).xlsx`),
  });
  res.send(darReportXlsx(d, period));
});

// الملف الأصلي المرفوع
router.get('/admin/cases/source/:id', (req, res) => {
  const up = q.get('SELECT * FROM case_uploads WHERE id = ? AND deleted_at IS NULL', Number(req.params.id) || 0);
  if (!up) return res.status(404).render('error', { title: 'غير موجود', message: 'الملف غير موجود.' });
  res.set({ 'Content-Disposition': contentDisposition('attachment', up.original_name) });
  res.sendFile(storedPath(up.stored_name));
});
