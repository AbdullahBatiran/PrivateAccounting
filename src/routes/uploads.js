import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireLogin, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import { upload, validateAndStore, cleanupTemp, removeStored, storedPath, UserError, ACCEPT_ATTR, ALLOWED_LABEL } from '../files.js';
import { branchesForUser, activeCategories, groupByCity, listSubmissions, parseFilters } from '../queries.js';
import { isValidPeriod, fmtPeriod, str, toInt, parseAmount, openPeriods, systemYears } from '../util.js';
import { config } from '../config.js';
import { linkExpense, expenseName, suggestions, DEFAULT_TYPES, ordersCityId, branchKind, defaultReason, isOrderBranch } from '../expenses.js';
import { autoQueue } from '../invoices.js';
import { fmtDate } from '../util.js';
import { readPaymentOrder } from '../orderReader.js';

export const router = Router();
router.use(requireLogin);

/** الأشهر المتاحة للرفع: ضمن سنوات عمل النظام وحتى الشهر الحالي */
function periodOptions() {
  return openPeriods();
}

function renderForm(req, res, { error = null, form = {}, status = 200 } = {}) {
  const branches = branchesForUser(req.user);
  res.status(status).render('upload', {
    title: 'رفع ملفات',
    cities: groupByCity(branches),
    branchCount: branches.length,
    categories: activeCategories(),
    periods: periodOptions(),
    accept: ACCEPT_ATTR,
    allowedLabel: ALLOWED_LABEL,
    maxFileMB: config.maxFileMB,
    maxFiles: config.maxFilesPerUpload,
    error,
    sugg: suggestions(req.user),
    kindOf: branchKind,
    form: { period: periodOptions()[0] || '', expense_type: DEFAULT_TYPES[0], expense_date: fmtDate(new Date()), ...form },
  });
}

router.get('/upload', (req, res) => renderForm(req, res));

/**
 * الخدمات التطوعية: سطر في ورقة "الخدمات التطوعية" بالتقرير المالي، ومستنداته تُنسخ لمرفقاته
 * (اسم الملف فيه "عقد" ← العقد، "تسعير" ← محضر التسعير، غيره ← مرفقات إضافية)
 */
function addVolunteerRow(sid, req, stored, { volunteer, amount, date, notes }) {
  const nationalId = str(req.body.national_id, 20).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)) || null;
  const hours = parseAmount(req.body.hours);
  const department = str(req.body.department, 100) || null;
  const r = q.run(
    `INSERT INTO volunteer_services (volunteer, national_id, financial_return, hours, date, department, status, notes, created_by, submission_id)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    volunteer, nationalId, amount, Number.isFinite(hours) ? hours : null, date, department, 'مرفوع', notes || null, req.user.id, sid,
  );
  const vid = Number(r.lastInsertRowid);
  for (const s of stored) {
    const field = /عقد/.test(s.originalName) ? 'contract' : /تسعير/.test(s.originalName) ? 'pricing' : 'extra';
    const copy = path.join(path.dirname(s.storedName), `${crypto.randomUUID()}${path.extname(s.storedName)}`);
    fs.copyFileSync(storedPath(s.storedName), storedPath(copy));
    q.run(
      `INSERT INTO report_files (entity_type, entity_id, field, original_name, stored_name, kind, mime, size, sha256, uploaded_by) VALUES ('volunteer',?,?,?,?,?,?,?,?,?)`,
      vid, field, s.originalName, copy, s.kind, s.mime, s.size, s.sha256, req.user.id,
    );
  }
  return vid;
}

/** يحوّل أخطاء multer إلى رسائل عربية */
function multerErrorMessage(err) {
  switch (err?.code) {
    case 'LIMIT_FILE_SIZE': return `حجم أحد الملفات أكبر من الحد المسموح (${config.maxFileMB} م.ب)`;
    case 'LIMIT_FILE_COUNT': return `عدد الملفات أكبر من الحد المسموح (${config.maxFilesPerUpload})`;
    default: return 'تعذّر استلام الملفات، حاول مرة أخرى';
  }
}

router.post('/upload', (req, res) => {
  upload.array('files', config.maxFilesPerUpload)(req, res, (err) => {
    const wantsJson = req.get('accept')?.includes('application/json');
    const tmpFiles = req.files || [];
    const fail = (message, status = 400) => {
      cleanupTemp(tmpFiles);
      if (wantsJson) return res.status(status).json({ ok: false, error: message });
      return renderForm(req, res, { error: message, form: req.body || {}, status });
    };

    if (err) return fail(multerErrorMessage(err));
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّث الصفحة وحاول مجدداً', 403);

    const branchId = toInt(req.body.branch_id);
    const period = str(req.body.period, 7);
    const categoryId = toInt(req.body.category_id);
    const notes = str(req.body.notes, 2000);
    const amount = parseAmount(req.body.amount);
    const expenseType = str(req.body.expense_type, 60) || DEFAULT_TYPES[0];
    let expenseReason = str(req.body.expense_reason, 200).replace(/\s+/g, ' ');
    const payee = str(req.body.payee, 200).replace(/\s+/g, ' ');
    const expenseDate = str(req.body.expense_date, 10);

    const allowed = branchesForUser(req.user);
    const branch = allowed.find((b) => b.id === branchId);
    if (!branch) return fail('اختر الفرع');
    if (!isValidPeriod(period)) return fail('اختر الشهر (الفترة المحاسبية)');
    if (!periodOptions().includes(period)) return fail('الشهر المختار غير متاح');
    if (categoryId && !activeCategories().some((c) => c.id === categoryId)) return fail('التصنيف غير صحيح');
    // الدور: اسم الشركة (مشتريات) أو اسم الشخص (عهدة) + تاريخ التحويل + مبلغه. أوامر الصرف: كل الحقول (تُقرأ من الملف تلقائياً)
    const kind = branchKind(branch);
    if (kind === 'order' && !expenseReason) return fail('اكتب سبب الصرف كما في أمر الصرف');
    if (!expenseReason) expenseReason = defaultReason(branch);
    if (!payee) return fail(kind === 'volunteer' ? 'اكتب اسم المتطوع' : kind === 'custody' ? 'اكتب اسم الشخص المحوَّل له (العهدة)' : kind === 'aid' ? 'اكتب اسم المستفيد' : kind === 'order' ? 'اكتب اسم الجهة المحوَّل لها' : kind === 'donation_in' ? 'اكتب اسم الجهة المتبرعة' : kind === 'donation_out' ? 'اكتب اسم الجهة المستلمة' : 'اكتب اسم الشركة');
    const donation = /^donation_/.test(kind);
    if (amount === null) return fail(donation ? 'اكتب قيمة التبرع حسب محضر التسعير' : kind === 'volunteer' ? 'اكتب العائد المالي التقديري للتطوع' : 'اكتب مبلغ التحويل');
    if (!Number.isFinite(amount) || amount <= 0) return fail('المبلغ يجب أن يكون رقماً أكبر من صفر');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expenseDate) || Number.isNaN(Date.parse(expenseDate))) return fail('اختر تاريخ التحويل');
    if (!tmpFiles.length) return fail('أرفق ملفاً واحداً على الأقل');

    // التحقق من كل الملفات قبل الحفظ؛ عند أي خطأ يُلغى الرفع كاملاً
    const stored = [];
    try {
      for (const f of tmpFiles) stored.push(validateAndStore(f));
    } catch (e) {
      stored.forEach((s) => removeStored(s.storedName));
      if (e instanceof UserError) return fail(e.message);
      throw e;
    }
    // أمر الصرف يكون دائماً PDF
    if (kind === 'order' && stored.some((s) => s.kind !== 'pdf')) {
      stored.forEach((s) => removeStored(s.storedName));
      return fail('أمر الصرف يجب أن يكون ملف PDF');
    }

    let submissionId;
    try {
      submissionId = tx(() => {
        const r = q.run(
          `INSERT INTO submissions (branch_id, period, category_id, amount, notes, uploaded_by, expense_type, expense_reason, payee, expense_date)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          branch.id, period, categoryId || null, amount, notes || null, req.user.id, donation ? 'المخزون' : expenseType, expenseReason, payee, expenseDate,
        );
        const sid = Number(r.lastInsertRowid);
        if (kind === 'volunteer') addVolunteerRow(sid, req, stored, { volunteer: payee, amount, date: expenseDate, notes });
        else linkExpense(sid); // يدخل التقرير المالي تلقائياً: فاتورة، أو أمر صرف إن كان الفرع في مجلد أوامر الصرف
        for (const s of stored) {
          q.run(
            `INSERT INTO files (submission_id, original_name, stored_name, kind, mime, size, sha256, uploaded_by)
             VALUES (?,?,?,?,?,?,?,?)`,
            sid, s.originalName, s.storedName, s.kind, s.mime, s.size, s.sha256, req.user.id,
          );
        }
        audit(req, {
          action: 'submission_create', entityType: 'submission', entityId: sid, submissionId: sid,
          summary: `رفع ${stored.length} ملف لفرع ${branch.city_name} / ${branch.name} عن شهر ${fmtPeriod(period)}: ${expenseName(expenseReason, payee)} — ${amount}`,
          details: { الملفات: stored.map((s) => s.originalName).join('، '), 'اسم الصرف': expenseName(expenseReason, payee), المبلغ: amount, التاريخ: expenseDate },
        });
        return sid;
      });
    } catch (e) {
      stored.forEach((s) => removeStored(s.storedName));
      throw e;
    }

    autoQueue(submissionId, req.user.id); // قراءة فواتير العهد والمشتريات في الخلفية
    const redirect = `/uploaded/${submissionId}`;
    if (wantsJson) return res.json({ ok: true, id: submissionId, redirect });
    res.redirect(redirect);
  });
});

/**
 * قراءة بيانات أمر الصرف من الملف قبل الرفع (لتعبئة الحقول تلقائياً ليراجعها المستخدم).
 * لا يُحفظ الملف هنا؛ يُحذف فور قراءته.
 */
router.post('/upload/extract', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    const tmp = req.file ? [req.file] : [];
    try {
      if (err) return res.status(400).json({ ok: false, error: multerErrorMessage(err) });
      if (!csrfOk(req)) return res.status(403).json({ ok: false, error: 'انتهت صلاحية النموذج، حدّث الصفحة' });
      if (!req.file) return res.status(400).json({ ok: false, error: 'لم يُرسل ملف' });
      const { fields, reason } = await readPaymentOrder(req.file.path);
      const messages = {
        not_pdf: 'الملف ليس PDF؛ اكتب بيانات أمر الصرف يدوياً.',
        no_text: 'الملف صورة ممسوحة لا تحتوي نصاً؛ اكتب بيانات أمر الصرف يدوياً.',
        unreadable: 'تعذّرت قراءة الملف؛ اكتب بيانات أمر الصرف يدوياً.',
      };
      res.json({ ok: true, fields, found: Object.keys(fields).length, message: reason ? messages[reason] : null });
    } finally {
      cleanupTemp(tmp);
    }
  });
});

/** صفحة تأكيد بعد الرفع */
router.get('/uploaded/:id', (req, res) => {
  const id = toInt(req.params.id);
  const sub = q.get(
    `SELECT s.*, b.name AS branch_name, c.name AS city_name, cat.name AS category_name
       FROM submissions s JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id
       LEFT JOIN categories cat ON cat.id = s.category_id
      WHERE s.id = ? AND s.uploaded_by = ? AND s.deleted_at IS NULL`, id, req.user.id,
  );
  if (!sub) return res.redirect('/my');
  // أوامر الصرف: لا تُعرض تفاصيلها حتى لمن رفعها
  const files = isOrderBranch(sub.branch_id) ? [] : q.all(`SELECT original_name, size, kind FROM files WHERE submission_id = ? AND status = 'active'`, id);
  res.render('uploaded', { title: 'تم الرفع بنجاح', sub, files });
});

/** سجل رفعات المستخدم الحالي فقط (للاطلاع، بدون تعديل) */
router.get('/my', (req, res) => {
  const f = parseFilters(req.query);
  f.uploader = req.user.id; // لا يرى إلا ما رفعه هو
  f.excludeCity = ordersCityId(); // وأوامر الصرف لا يراها بعد رفعها (للمشرفين فقط)
  f.city = null; f.category = null; f.kind = ''; f.q = '';
  const { rows, total, pages } = listSubmissions(f, { perPage: 20 });
  const years = systemYears().reverse();
  res.render('my-uploads', {
    title: 'رفعاتي', rows, total, pages, f, years, branches: branchesForUser(req.user),
  });
});

router.get('/', (req, res) => {
  res.redirect(req.user.isAdmin ? '/admin/report' : '/upload'); // التقرير المالي أمام المشرف دائماً
});

