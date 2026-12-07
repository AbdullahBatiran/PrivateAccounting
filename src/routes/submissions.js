import { Router } from 'express';
import fs from 'node:fs';
import XLSX from 'xlsx';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, csrfOk, flash } from '../auth.js';
import { audit, diff } from '../audit.js';
import {
  upload, validateAndStore, cleanupTemp, removeStored, storedPath, contentDisposition, UserError,
  BROWSER_IMAGES, ACCEPT_ATTR,
} from '../files.js';
import {
  getSubmission, getFile, canViewFile, canViewSubmission, activeBranches, activeCategories, groupByCity,
  periodFromParts, duplicatesFor,
} from '../queries.js';
import { fmtPeriod, toInt, str, parseAmount, inSystemRange, systemYears } from '../util.js';
import { linkExpense, unlinkExpense, branchKind } from '../expenses.js';
import { autoQueue, READ_KINDS, hasKey } from '../invoices.js';
import { ACTION_LABELS } from '../audit.js';
import { config } from '../config.js';

export const router = Router();
router.use(requireLogin);

const notFound = (res) => res.status(404).render('error', { title: 'غير موجود', message: 'العنصر المطلوب غير موجود أو لا تملك صلاحية الاطلاع عليه.' });

// ---------- عرض إرسال ----------
router.get('/submissions/:id', (req, res) => {
  const sub = getSubmission(toInt(req.params.id));
  if (!canViewSubmission(req.user, sub)) return notFound(res);
  const data = { title: `إرسال رقم ${sub.id}`, sub };
  if (req.user.isAdmin) {
    data.history = q.all(`SELECT * FROM audit_log WHERE submission_id = ? ORDER BY id DESC`, sub.id);
    data.cities = groupByCity(activeBranches());
    data.categories = activeCategories();
    data.duplicates = duplicatesFor(sub.files);
    data.accept = ACCEPT_ATTR;
    data.ACTION_LABELS = ACTION_LABELS;
    data.years = systemYears().reverse();
    // أمر صرف مكتوب في النظام (صفحة «أمر صرف»)
    data.paymentOrderId = q.get('SELECT id FROM payment_orders WHERE submission_id = ? AND deleted_at IS NULL', sub.id)?.id || null;
    // زر قراءة الفواتير: لإرسالات العهد والمشتريات
    const kind = branchKind({ id: sub.branch_id, name: sub.branch_name, city_id: sub.city_id, city_name: sub.city_name });
    data.invoiceKind = READ_KINDS.has(kind) ? kind : null;
    data.invoiceRead = data.invoiceKind && q.get('SELECT 1 FROM invoice_reads WHERE submission_id = ? LIMIT 1', sub.id);
    data.invoiceKeyOk = hasKey();
  }
  res.render('submission', data);
});

// ---------- عرض/تنزيل ملف ----------
router.get('/files/:id/raw', (req, res) => {
  const file = getFile(toInt(req.params.id));
  if (!canViewFile(req.user, file)) return notFound(res);
  let p;
  try { p = storedPath(file.stored_name); } catch { return notFound(res); }
  if (!fs.existsSync(p)) return res.status(410).render('error', { title: 'الملف غير متوفر', message: 'الملف غير موجود على الخادم.' });

  const download = req.query.download === '1';
  const inline = !download && (file.kind === 'pdf' || BROWSER_IMAGES.has(file.mime));
  if (download) {
    audit(req, { action: 'file_download', entityType: 'file', entityId: file.id, submissionId: file.submission_id, summary: `تنزيل الملف "${file.original_name}"` });
  }
  res.set({
    'Content-Type': file.mime,
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', file.original_name),
    'Content-Length': file.size,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=300',
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'",
  });
  fs.createReadStream(p).pipe(res);
});

/** معاينة جدول Excel/CSV كجدول HTML */
function excelPreview(file, sheetIndex) {
  const p = storedPath(file.stored_name);
  const opts = { sheetRows: 501, cellDates: true, dense: true };
  const wb = file.kind === 'csv'
    ? XLSX.read(fs.readFileSync(p, 'utf8').replace(/^﻿/, ''), { ...opts, type: 'string' })
    : XLSX.read(fs.readFileSync(p), { ...opts, type: 'buffer' });
  const names = wb.SheetNames;
  const idx = Math.min(Math.max(0, sheetIndex), names.length - 1);
  const ws = wb.Sheets[names[idx]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: false });
  const width = Math.min(60, rows.reduce((m, r) => Math.max(m, r.length), 0));
  return { names, idx, rows: rows.slice(0, 500).map((r) => r.slice(0, width)), width, truncated: rows.length > 500 };
}

router.get('/files/:id/view', (req, res) => {
  const file = getFile(toInt(req.params.id));
  if (!canViewFile(req.user, file)) return notFound(res);
  const sub = getSubmission(file.submission_id);
  const siblings = sub.files;
  const pos = siblings.findIndex((f) => f.id === file.id);
  let preview = null;
  let previewError = null;
  if (file.kind === 'excel' || file.kind === 'csv') {
    try { preview = excelPreview(file, toInt(req.query.sheet, 0)); } catch (e) { console.warn('preview failed', file.id, e.message); previewError = 'تعذّرت معاينة هذا الملف، يمكنك تنزيله وفتحه في Excel.'; }
  }
  res.render('file-view', {
    title: file.original_name, file, sub,
    prev: pos > 0 ? siblings[pos - 1] : null,
    next: pos >= 0 && pos < siblings.length - 1 ? siblings[pos + 1] : null,
    pos, count: siblings.length,
    browserImage: BROWSER_IMAGES.has(file.mime),
    preview, previewError,
    paymentOrderId: req.user.isAdmin && file.kind === 'word' ? q.get('SELECT id FROM payment_orders WHERE submission_id = ? AND deleted_at IS NULL', file.submission_id)?.id || null : null,
  });
});

// =====================================================================
//                 إجراءات المشرف فقط (تعديل / حذف / استرجاع)
// =====================================================================
const admin = Router();
router.use(admin);

const SUB_LABELS = {
  branch: 'الفرع', period: 'الفترة', category: 'التصنيف', amount: 'المبلغ', notes: 'الملاحظات',
  expense_type: 'النوع', expense_reason: 'سبب الصرف', payee: 'الجهة المحوَّل لها', expense_date: 'تاريخ الصرف',
};

function snapshot(subId) {
  const s = q.get(
    `SELECT s.*, b.name AS branch_name, c.name AS city_name, cat.name AS category_name
       FROM submissions s JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id
       LEFT JOIN categories cat ON cat.id = s.category_id WHERE s.id = ?`, subId,
  );
  if (!s) return null;
  return {
    raw: s,
    view: {
      branch: `${s.city_name} / ${s.branch_name}`,
      period: fmtPeriod(s.period),
      category: s.category_name || '',
      amount: s.amount,
      notes: s.notes || '',
      expense_type: s.expense_type || '',
      expense_reason: s.expense_reason || '',
      payee: s.payee || '',
      expense_date: s.expense_date || '',
    },
  };
}

admin.post('/submissions/:id/edit', requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const before = snapshot(id);
  if (!before || before.raw.deleted_at) return notFound(res);
  const back = `/submissions/${id}`;

  const branchId = toInt(req.body.branch_id);
  const period = periodFromParts(req.body.year, req.body.month);
  const categoryId = toInt(req.body.category_id) || null;
  const amount = parseAmount(req.body.amount);
  const notes = str(req.body.notes, 2000) || null;
  const expenseType = str(req.body.expense_type, 60) || null;
  const expenseReason = str(req.body.expense_reason, 200) || null;
  const payee = str(req.body.payee, 200) || null;
  const expenseDate = str(req.body.expense_date, 10) || null;

  const branchOk = branchId === before.raw.branch_id || activeBranches().some((b) => b.id === branchId);
  if (!branchOk) { flash(req, 'error', 'الفرع غير صحيح'); return res.redirect(back); }
  if (!period) { flash(req, 'error', 'الفترة غير صحيحة'); return res.redirect(back); }
  if (Number.isNaN(amount)) { flash(req, 'error', 'المبلغ يجب أن يكون رقماً'); return res.redirect(back); }
  if (expenseDate && !/^\d{4}-\d{2}-\d{2}$/.test(expenseDate)) { flash(req, 'error', 'تاريخ الصرف غير صحيح'); return res.redirect(back); }

  tx(() => {
    q.run(
      `UPDATE submissions SET branch_id = ?, period = ?, category_id = ?, amount = ?, notes = ?,
         expense_type = ?, expense_reason = ?, payee = ?, expense_date = ?, updated_at = ?, updated_by = ? WHERE id = ?`,
      branchId, period, categoryId, amount, notes, expenseType, expenseReason, payee, expenseDate, new Date().toISOString(), req.user.id, id,
    );
    linkExpense(id); // إن لم يكن في التقرير المالي بعد (مثلاً أُضيف سبب الصرف الآن) يُضاف
    const after = snapshot(id);
    const changes = diff(before.view, after.view, SUB_LABELS);
    if (Object.keys(changes).length) {
      audit(req, {
        action: 'submission_update', entityType: 'submission', entityId: id, submissionId: id,
        summary: `تعديل بيانات الإرسال #${id}: ${Object.keys(changes).join('، ')}`, details: changes,
      });
    }
  });
  flash(req, 'success', 'تم حفظ التعديلات');
  res.redirect(back);
});

admin.post('/submissions/:id/delete', requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const s = snapshot(id);
  if (!s || s.raw.deleted_at) return notFound(res);
  tx(() => {
    q.run('UPDATE submissions SET deleted_at = ?, deleted_by = ? WHERE id = ?', new Date().toISOString(), req.user.id, id);
    audit(req, {
      action: 'submission_delete', entityType: 'submission', entityId: id, submissionId: id,
      summary: `حذف الإرسال #${id} (${s.view.branch} – ${s.view.period}) ونقله لسلة المحذوفات`,
      details: s.view,
    });
  });
  flash(req, 'success', `تم نقل الإرسال #${id} إلى سلة المحذوفات`);
  res.redirect(str(req.body.back, 300).startsWith('/admin') ? req.body.back : '/admin/browse');
});

admin.post('/submissions/:id/restore', requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const s = snapshot(id);
  if (!s || !s.raw.deleted_at) return notFound(res);
  tx(() => {
    q.run('UPDATE submissions SET deleted_at = NULL, deleted_by = NULL WHERE id = ?', id);
    audit(req, { action: 'submission_restore', entityType: 'submission', entityId: id, submissionId: id, summary: `استرجاع الإرسال #${id} من سلة المحذوفات` });
  });
  flash(req, 'success', `تم استرجاع الإرسال #${id}`);
  res.redirect(str(req.body.back, 300).startsWith('/admin') ? req.body.back : `/submissions/${id}`);
});

admin.post('/submissions/:id/purge', requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const s = snapshot(id);
  if (!s || !s.raw.deleted_at) return notFound(res);
  const files = q.all('SELECT id, original_name, stored_name FROM files WHERE submission_id = ?', id);
  tx(() => {
    q.run('UPDATE files SET replaced_by = NULL WHERE submission_id = ?', id);
    q.run('DELETE FROM files WHERE submission_id = ?', id);
    unlinkExpense(id); // يُفك من التقرير المالي قبل الحذف النهائي
    q.run('DELETE FROM submissions WHERE id = ?', id);
    audit(req, {
      action: 'submission_purge', entityType: 'submission', entityId: id, submissionId: id,
      summary: `حذف نهائي للإرسال #${id} (${s.view.branch} – ${s.view.period}) مع ${files.length} ملف`,
      details: { ...s.view, الملفات: files.map((f) => f.original_name).join('، ') },
    });
  });
  files.forEach((f) => removeStored(f.stored_name));
  flash(req, 'success', `تم الحذف النهائي للإرسال #${id}`);
  res.redirect('/admin/trash');
});

/** إضافة ملفات إلى إرسال موجود (للمشرف) */
admin.post('/submissions/:id/files', requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  upload.array('files', config.maxFilesPerUpload)(req, res, (err) => {
    const tmp = req.files || [];
    const back = `/submissions/${id}`;
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(back); };
    if (err) return fail('تعذّر استلام الملفات (تحقق من الحجم والعدد)');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّث الصفحة');
    const s = q.get('SELECT id FROM submissions WHERE id = ? AND deleted_at IS NULL', id);
    if (!s) return fail('الإرسال غير موجود');
    if (!tmp.length) return fail('اختر ملفاً');
    const stored = [];
    try { for (const f of tmp) stored.push(validateAndStore(f)); } catch (e) {
      stored.forEach((x) => removeStored(x.storedName));
      if (e instanceof UserError) return fail(e.message);
      throw e;
    }
    tx(() => {
      for (const x of stored) {
        const r = q.run(
          `INSERT INTO files (submission_id, original_name, stored_name, kind, mime, size, sha256, uploaded_by) VALUES (?,?,?,?,?,?,?,?)`,
          id, x.originalName, x.storedName, x.kind, x.mime, x.size, x.sha256, req.user.id,
        );
        audit(req, { action: 'file_add', entityType: 'file', entityId: Number(r.lastInsertRowid), submissionId: id, summary: `إضافة الملف "${x.originalName}" إلى الإرسال #${id}` });
      }
      q.run('UPDATE submissions SET updated_at = ?, updated_by = ? WHERE id = ?', new Date().toISOString(), req.user.id, id);
    });
    autoQueue(id, req.user.id);
    flash(req, 'success', `تمت إضافة ${stored.length} ملف`);
    res.redirect(back);
  });
});

/** استبدال ملف بنسخة جديدة؛ تبقى النسخة القديمة محفوظة في السجل */
admin.post('/files/:id/replace', requireAdmin, (req, res) => {
  const fileId = toInt(req.params.id);
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const old = getFile(fileId);
    const back = old ? `/submissions/${old.submission_id}` : '/admin/browse';
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(back); };
    if (err) return fail('تعذّر استلام الملف (تحقق من الحجم)');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّث الصفحة');
    if (!old || old.status !== 'active' || old.submission_deleted_at) return fail('الملف غير موجود');
    if (!req.file) return fail('اختر الملف الجديد');
    let x;
    try { x = validateAndStore(req.file); } catch (e) {
      if (e instanceof UserError) return fail(e.message);
      throw e;
    }
    tx(() => {
      const r = q.run(
        `INSERT INTO files (submission_id, original_name, stored_name, kind, mime, size, sha256, uploaded_by) VALUES (?,?,?,?,?,?,?,?)`,
        old.submission_id, x.originalName, x.storedName, x.kind, x.mime, x.size, x.sha256, req.user.id,
      );
      const newId = Number(r.lastInsertRowid);
      q.run(`UPDATE files SET status = 'replaced', replaced_by = ?, deleted_at = ?, deleted_by = ? WHERE id = ?`, newId, new Date().toISOString(), req.user.id, old.id);
      q.run('UPDATE submissions SET updated_at = ?, updated_by = ? WHERE id = ?', new Date().toISOString(), req.user.id, old.submission_id);
      audit(req, {
        action: 'file_replace', entityType: 'file', entityId: newId, submissionId: old.submission_id,
        summary: `استبدال الملف "${old.original_name}" بالملف "${x.originalName}"`,
        details: { 'الملف': [old.original_name, x.originalName] },
      });
    });
    flash(req, 'success', 'تم استبدال الملف، والنسخة القديمة محفوظة في سجل الإرسال');
    res.redirect(back);
  });
});

admin.post('/files/:id/rename', requireAdmin, (req, res) => {
  const file = getFile(toInt(req.params.id));
  if (!file || file.status !== 'active') return notFound(res);
  const back = `/submissions/${file.submission_id}`;
  let name = str(req.body.name, 200).replace(/[\u0000-\u001f\u007f/\\]/g, '_');
  const ext = file.original_name.match(/\.[^.]+$/)?.[0] || '';
  if (!name) { flash(req, 'error', 'الاسم مطلوب'); return res.redirect(back); }
  if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) name += ext;
  if (name !== file.original_name) {
    tx(() => {
      q.run('UPDATE files SET original_name = ? WHERE id = ?', name, file.id);
      audit(req, {
        action: 'file_rename', entityType: 'file', entityId: file.id, submissionId: file.submission_id,
        summary: `إعادة تسمية "${file.original_name}" إلى "${name}"`, details: { 'اسم الملف': [file.original_name, name] },
      });
    });
    flash(req, 'success', 'تم تغيير اسم الملف');
  }
  res.redirect(back);
});

admin.post('/files/:id/delete', requireAdmin, (req, res) => {
  const file = getFile(toInt(req.params.id));
  if (!file || file.status !== 'active') return notFound(res);
  tx(() => {
    q.run(`UPDATE files SET status = 'deleted', deleted_at = ?, deleted_by = ? WHERE id = ?`, new Date().toISOString(), req.user.id, file.id);
    q.run('UPDATE submissions SET updated_at = ?, updated_by = ? WHERE id = ?', new Date().toISOString(), req.user.id, file.submission_id);
    audit(req, { action: 'file_delete', entityType: 'file', entityId: file.id, submissionId: file.submission_id, summary: `حذف الملف "${file.original_name}" من الإرسال #${file.submission_id}` });
  });
  flash(req, 'success', 'تم حذف الملف (يمكن استرجاعه من سجل الإرسال أو سلة المحذوفات)');
  res.redirect(`/submissions/${file.submission_id}`);
});

admin.post('/files/:id/restore', requireAdmin, (req, res) => {
  const file = getFile(toInt(req.params.id));
  if (!file || file.status !== 'deleted') return notFound(res);
  tx(() => {
    q.run(`UPDATE files SET status = 'active', deleted_at = NULL, deleted_by = NULL WHERE id = ?`, file.id);
    audit(req, { action: 'file_restore', entityType: 'file', entityId: file.id, submissionId: file.submission_id, summary: `استرجاع الملف "${file.original_name}"` });
  });
  flash(req, 'success', 'تم استرجاع الملف');
  res.redirect(`/submissions/${file.submission_id}`);
});

/** حذف نهائي لملف محذوف (من سلة المحذوفات) */
admin.post('/files/:id/purge', requireAdmin, (req, res) => {
  const file = getFile(toInt(req.params.id));
  if (!file || file.status !== 'deleted') return notFound(res);
  tx(() => {
    q.run('UPDATE files SET replaced_by = NULL WHERE replaced_by = ?', file.id);
    q.run('DELETE FROM files WHERE id = ?', file.id);
    audit(req, { action: 'file_purge', entityType: 'file', entityId: file.id, submissionId: file.submission_id, summary: `حذف نهائي للملف "${file.original_name}" من الإرسال #${file.submission_id}` });
  });
  removeStored(file.stored_name);
  flash(req, 'success', 'تم حذف الملف نهائياً');
  res.redirect(str(req.body.back, 300).startsWith('/') && !str(req.body.back, 300).startsWith('//') ? req.body.back : '/admin/trash');
});
