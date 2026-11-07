import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireLogin, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import { upload, validateAndStore, cleanupTemp, removeStored, UserError, ACCEPT_ATTR, ALLOWED_LABEL } from '../files.js';
import { branchesForUser, activeCategories, groupByCity, listSubmissions, parseFilters } from '../queries.js';
import { currentPeriod, shiftPeriod, isValidPeriod, fmtPeriod, str, toInt, parseAmount } from '../util.js';
import { config } from '../config.js';

export const router = Router();
router.use(requireLogin);

/** قائمة الأشهر المتاحة للرفع: الشهر الحالي و 23 شهراً قبله */
function periodOptions() {
  const cur = currentPeriod();
  return Array.from({ length: 24 }, (_, i) => shiftPeriod(cur, -i));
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
    form: { period: currentPeriod(), ...form },
  });
}

router.get('/upload', (req, res) => renderForm(req, res));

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

    const allowed = branchesForUser(req.user);
    const branch = allowed.find((b) => b.id === branchId);
    if (!branch) return fail('اختر الفرع');
    if (!isValidPeriod(period)) return fail('اختر الشهر (الفترة المحاسبية)');
    if (!req.user.isAdmin && !periodOptions().includes(period)) return fail('الشهر المختار غير متاح');
    if (categoryId && !activeCategories().some((c) => c.id === categoryId)) return fail('التصنيف غير صحيح');
    if (amount !== null && !Number.isFinite(amount)) return fail('المبلغ يجب أن يكون رقماً');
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

    let submissionId;
    try {
      submissionId = tx(() => {
        const r = q.run(
          `INSERT INTO submissions (branch_id, period, category_id, amount, notes, uploaded_by) VALUES (?,?,?,?,?,?)`,
          branch.id, period, categoryId || null, amount, notes || null, req.user.id,
        );
        const sid = Number(r.lastInsertRowid);
        for (const s of stored) {
          q.run(
            `INSERT INTO files (submission_id, original_name, stored_name, kind, mime, size, sha256, uploaded_by)
             VALUES (?,?,?,?,?,?,?,?)`,
            sid, s.originalName, s.storedName, s.kind, s.mime, s.size, s.sha256, req.user.id,
          );
        }
        audit(req, {
          action: 'submission_create', entityType: 'submission', entityId: sid, submissionId: sid,
          summary: `رفع ${stored.length} ملف لفرع ${branch.city_name} / ${branch.name} عن شهر ${fmtPeriod(period)}`,
          details: { الملفات: stored.map((s) => s.originalName).join('، ') },
        });
        return sid;
      });
    } catch (e) {
      stored.forEach((s) => removeStored(s.storedName));
      throw e;
    }

    const redirect = `/uploaded/${submissionId}`;
    if (wantsJson) return res.json({ ok: true, id: submissionId, redirect });
    res.redirect(redirect);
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
  const files = q.all(`SELECT original_name, size, kind FROM files WHERE submission_id = ? AND status = 'active'`, id);
  res.render('uploaded', { title: 'تم الرفع بنجاح', sub, files });
});

/** سجل رفعات المستخدم الحالي فقط (للاطلاع، بدون تعديل) */
router.get('/my', (req, res) => {
  const f = parseFilters(req.query);
  f.uploader = req.user.id; // لا يرى إلا ما رفعه هو
  f.city = null; f.category = null; f.kind = ''; f.q = '';
  const { rows, total, pages } = listSubmissions(f, { perPage: 20 });
  const years = q.all(
    `SELECT DISTINCT substr(period,1,4) AS y FROM submissions WHERE uploaded_by = ? AND deleted_at IS NULL ORDER BY y DESC`,
    req.user.id,
  ).map((r) => Number(r.y));
  res.render('my-uploads', {
    title: 'رفعاتي', rows, total, pages, f, years, branches: branchesForUser(req.user),
  });
});

router.get('/', (req, res) => {
  res.redirect(req.user.isAdmin ? '/admin' : '/upload');
});

