import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireLogin, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import { upload, validateAndStore, cleanupTemp, removeStored, storedPath, UserError, ACCEPT_ATTR, ALLOWED_LABEL, fixName } from '../files.js';
import { branchesForUser, activeCategories, groupByCity, listSubmissions, parseFilters } from '../queries.js';
import { isValidPeriod, fmtPeriod, str, toInt, parseAmount, openPeriods, systemYears } from '../util.js';
import { config } from '../config.js';
import { linkExpense, expenseName, suggestions, EXPENSE_TYPES, inferType, ordersCityId, branchKind, defaultReason, isOrderBranch } from '../expenses.js';
import { autoQueue } from '../invoices.js';
import { fmtDate } from '../util.js';
import { readDocument } from '../orderReader.js';
import { findDuplicates, duplicateMessage, normName } from '../duplicates.js';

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
    form: { period: periodOptions()[0] || '', expense_type: '', expense_date: fmtDate(new Date()), ...form },
  });
}

router.get('/upload', (req, res) => renderForm(req, res));

/**
 * الخدمات التطوعية: سطر في ورقة "الخدمات التطوعية" بالتقرير المالي، ومستنداته تُنسخ لمرفقاته
 * (اسم الملف فيه "عقد" ← العقد، "تسعير" ← محضر التسعير، غيره ← مرفقات إضافية)
 */
/** اسم المتطوع من اسم ملف العقد: «عقد سارة أحمد (2).pdf» → «سارة أحمد» */
export function volunteerFromFile(f) {
  const name = fixName(f?.originalname || f?.originalName || '');
  return name.replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/\(\s*\d+\s*\)|[_\-–—()[\]{}]+/g, ' ')
    .replace(/(^|\s)(عقد|عقود|تطوع[ي]?[ه]?|التطوعيه|التطوعية|خدمه|خدمة|خدمات|محضر|تسعير|اتفاقيه|اتفاقية|مذكرة تعاون|وثيقة)(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 200);
}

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
    // النوع: «تلقائي» (فارغ) يُستنتج لكل أمر صرف من الفرع وسبب الصرف (عهدة/مساعدات/مخزون/قيود يومية)
    const chosenType = EXPENSE_TYPES.includes(str(req.body.expense_type, 60)) ? str(req.body.expense_type, 60) : '';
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
    const donation = /^donation_/.test(kind);
    if (!tmpFiles.length) return fail('أرفق ملفاً واحداً على الأقل');

    // كل رفع = إرسال واحد. أوامر الصرف بأكثر من ملف: كل ملف أمر صرف مستقل ببياناته (تُقرأ من كل ملف على حدة)
    let entries;
    if (kind === 'order' && tmpFiles.length > 1) {
      let arr = null;
      try { arr = JSON.parse(String(req.body.orders_json || '')); } catch { arr = null; }
      if (!Array.isArray(arr) || arr.length !== tmpFiles.length) return fail('بيانات أوامر الصرف لا تطابق عدد الملفات؛ أعد اختيار الملفات');
      entries = arr.map((o, i) => ({
        label: `أمر الصرف رقم ${i + 1}`,
        expenseReason: str(o?.expense_reason, 200).replace(/\s+/g, ' '),
        payee: str(o?.payee, 200).replace(/\s+/g, ' '),
        amount: parseAmount(o?.amount),
        expenseDate: str(o?.expense_date, 10),
        idx: [i],
      }));
    } else {
      entries = [{ label: '', expenseReason, payee, amount, expenseDate, idx: tmpFiles.map((_, i) => i) }];
    }
    for (const e of entries) {
      const pre = e.label ? `${e.label}: ` : '';
      if (kind === 'order' && !e.expenseReason) return fail(pre + 'اكتب سبب الصرف كما في أمر الصرف');
      if (!e.expenseReason) e.expenseReason = defaultReason(branch);
      if (kind === 'volunteer') {
        // أي عقد يُرفع في الخدمات التطوعية يدخل التقرير: الاسم من اسم الملف إن لم يُكتب، والعائد المالي يُكمَّل لاحقاً في التقرير
        if (!e.payee) e.payee = volunteerFromFile(tmpFiles[e.idx[0]]) || 'متطوع';
        if (e.amount !== null && (!Number.isFinite(e.amount) || e.amount < 0)) return fail(pre + 'العائد المالي يجب أن يكون رقماً');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(e.expenseDate) || Number.isNaN(Date.parse(e.expenseDate))) return fail(pre + 'اختر تاريخ التطوع');
        continue;
      }
      if (!e.payee) return fail(pre + (kind === 'volunteer' ? 'اكتب اسم المتطوع' : kind === 'custody' ? 'اكتب اسم الشخص المحوَّل له (العهدة)' : kind === 'aid' ? 'اكتب اسم المستفيد' : kind === 'order' ? 'اكتب اسم الجهة المحوَّل لها' : kind === 'donation_in' ? 'اكتب اسم الجهة المتبرعة' : kind === 'donation_out' ? 'اكتب اسم الجهة المستلمة' : 'اكتب اسم الشركة'));
      if (e.amount === null) return fail(pre + (donation ? 'اكتب قيمة التبرع حسب محضر التسعير' : kind === 'volunteer' ? 'اكتب العائد المالي التقديري للتطوع' : 'اكتب مبلغ التحويل'));
      if (!Number.isFinite(e.amount) || e.amount <= 0) return fail(pre + 'المبلغ يجب أن يكون رقماً أكبر من صفر');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(e.expenseDate) || Number.isNaN(Date.parse(e.expenseDate))) return fail(pre + 'اختر تاريخ التحويل');
    }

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

    // تنبيه التكرار: نفس الاسم والمبلغ والتاريخ أو نفس الملف سبق رفعه (أو تكرر في نفس الرفعة)
    const dupMsgs = [];
    entries.forEach((e, i) => {
      e.files = e.idx.map((k) => stored[k]);
      e.dups = findDuplicates({ payee: e.payee, amount: e.amount, expenseDate: e.expenseDate, hashes: e.files.map((s) => s.sha256) });
      const msg = duplicateMessage(e.dups, { isAdmin: req.user.isAdmin, label: e.label, userId: req.user.id });
      if (msg) dupMsgs.push(msg);
      const twin = entries.slice(0, i).find((o) => (normName(o.payee) === normName(e.payee) && Math.abs(o.amount - e.amount) < 0.005 && o.expenseDate === e.expenseDate)
        || o.files.some((s) => e.files.some((t) => t.sha256 === s.sha256)));
      if (twin) { e.twin = twin.label; dupMsgs.push(`${e.label}: مكرر مع ${twin.label} في نفس الرفعة (نفس البيانات أو نفس الملف).`); }
    });
    // اختيار ملفين متطابقين في رفع واحد (غير أوامر الصرف)
    if (entries.length === 1) {
      const seen = new Set();
      for (const s of stored) { if (seen.has(s.sha256)) dupMsgs.push(`الملف «${s.originalName}» مكرر في نفس الرفعة.`); seen.add(s.sha256); }
    }
    if (dupMsgs.length && req.body.confirm_dup !== '1') {
      stored.forEach((s) => removeStored(s.storedName));
      cleanupTemp(tmpFiles);
      const error = `تنبيه: ${dupMsgs.join(' ')} إن كان الرفع مقصوداً فعلّم خيار «أريد رفعها رغم التكرار» أسفل النموذج ثم ارفع مرة أخرى.`;
      if (wantsJson) return res.status(409).json({ ok: false, duplicate: true, error });
      return renderForm(req, res, { error, form: { ...(req.body || {}), duplicate: true }, status: 409 });
    }

    const ids = [];
    try {
      tx(() => {
        for (const e of entries) {
          // الرفع المكرر المقصود يُذكر في الملاحظات ليظهر في التقرير المالي
          const dupNote = e.dups.length || e.twin ? `مكرر مع ${[...e.dups.map((d) => `رفع #${d.id}`), ...(e.twin ? [e.twin] : [])].join('، ')}` : '';
          const subNotes = [notes, dupNote].filter(Boolean).join(' — ') || null;
          const r = q.run(
            `INSERT INTO submissions (branch_id, period, category_id, amount, notes, uploaded_by, expense_type, expense_reason, payee, expense_date)
             VALUES (?,?,?,?,?,?,?,?,?,?)`,
            branch.id, period, categoryId || null, e.amount, subNotes, req.user.id, donation ? 'المخزون' : chosenType || inferType(kind, e.expenseReason), e.expenseReason, e.payee, e.expenseDate,
          );
          const sid = Number(r.lastInsertRowid);
          if (kind === 'volunteer') addVolunteerRow(sid, req, e.files, { volunteer: e.payee, amount: e.amount, date: e.expenseDate, notes });
          else linkExpense(sid); // يدخل التقرير المالي تلقائياً: فاتورة، أو أمر صرف إن كان الفرع في مجلد أوامر الصرف
          for (const s of e.files) {
            q.run(
              `INSERT INTO files (submission_id, original_name, stored_name, kind, mime, size, sha256, uploaded_by)
               VALUES (?,?,?,?,?,?,?,?)`,
              sid, s.originalName, s.storedName, s.kind, s.mime, s.size, s.sha256, req.user.id,
            );
          }
          audit(req, {
            action: 'submission_create', entityType: 'submission', entityId: sid, submissionId: sid,
            summary: `رفع ${e.files.length} ملف لفرع ${branch.city_name} / ${branch.name} عن شهر ${fmtPeriod(period)}: ${expenseName(e.expenseReason, e.payee)} — ${e.amount ?? 'بدون عائد مالي'}${dupNote ? ` (${dupNote})` : ''}`,
            details: { الملفات: e.files.map((s) => s.originalName).join('، '), 'اسم الصرف': expenseName(e.expenseReason, e.payee), المبلغ: e.amount, التاريخ: e.expenseDate, ...(dupNote ? { التكرار: dupNote } : {}) },
          });
          ids.push(sid);
        }
      });
    } catch (e) {
      stored.forEach((s) => removeStored(s.storedName));
      throw e;
    }

    for (const id of ids) autoQueue(id, req.user.id); // قراءة فواتير العهد والمشتريات في الخلفية
    const submissionId = ids[0];
    const redirect = ids.length > 1 ? `/uploaded/${submissionId}?more=${ids.length - 1}` : `/uploaded/${submissionId}`;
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
      const { fields, reason } = await readDocument(req.file.path, str(req.body?.kind, 20) || 'order');
      const messages = {
        not_pdf: 'الملف ليس PDF؛ اكتب بيانات أمر الصرف يدوياً.',
        no_text: 'الملف صورة ممسوحة لا تحتوي نصاً؛ اكتب بيانات أمر الصرف يدوياً.',
        unreadable: 'تعذّرت قراءة الملف؛ اكتب بيانات أمر الصرف يدوياً.',
      };
      // تنبيه مبكر: نفس الملف أو نفس الاسم والمبلغ والتاريخ سبق رفعه
      const hash = crypto.createHash('sha256').update(fs.readFileSync(req.file.path)).digest('hex');
      const dups = findDuplicates({ payee: fields.payee, amount: fields.amount, expenseDate: fields.expense_date, hashes: [hash] });
      const duplicate = duplicateMessage(dups, { isAdmin: req.user.isAdmin, userId: req.user.id }) || null;
      res.json({ ok: true, fields, found: Object.keys(fields).length, message: reason ? messages[reason] : null, duplicate });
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
  res.render('uploaded', { title: 'تم الرفع بنجاح', sub, files, more: Math.max(0, Math.min(toInt(req.query.more, 0), 100)) });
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
    title: 'السجل', rows, total, pages, f, years, branches: branchesForUser(req.user),
  });
});

router.get('/', (req, res) => {
  if (req.user.isAdmin) return res.redirect('/admin/report'); // التقرير المالي أمام المشرف دائماً
  // موظفة سندات العضوية فقط (بلا فروع رفع): تبدأ من صفحة السندات
  if (req.user.canMembership && !branchesForUser(req.user).length) return res.redirect('/membership');
  // حساب تنمية الموارد (إيرادات المشاريع فقط، بلا فروع رفع)
  if (req.user.canProjectRevenue && !branchesForUser(req.user).length) return res.redirect('/project-revenue');
  res.redirect('/upload');
});

