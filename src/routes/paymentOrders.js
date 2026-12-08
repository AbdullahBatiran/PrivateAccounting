// صفحة «أمر صرف» (للمشرفين): كتابة أمر الصرف بنفس شكل نموذج الوورد، وإرفاق التواقيع، ورفعه تلقائياً إلى التقرير المالي.
// التواقيع: كل مشرف يرى ويستخدم تواقيعه فقط (حتى المشرفون الآخرون لا يصلون إليها).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, flash, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import { storedPath, removeStored, contentDisposition } from '../files.js';
import { config } from '../config.js';
import { toInt, str, parseAmount, fmtAmount, fmtDate, fmtDateTime, openPeriods } from '../util.js';
import { linkExpense, inferType, ordersCityId } from '../expenses.js';
import { findDuplicates, duplicateMessage } from '../duplicates.js';
import {
  SECTIONS, METHODS, DEFAULT_SIGNER_TITLES, DEFAULT_ADDRESSEE_TITLE, REQUEST_LINE, greeting,
  addSignature, ownSignature, ownSignatures, signatureFile, removeSignature,
  getOrder, parseOrder, buildDocx, signatureImages, orderFileName, amountText, dateText,
} from '../paymentOrders.js';

export const router = Router();
router.use('/payment-orders', requireLogin, requireAdmin);

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const SLOTS = 3;
const isoOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
const notFound = (res) => res.status(404).render('error', { title: 'غير موجود', message: 'أمر الصرف غير موجود.' });
const canEdit = (user, o) => o.created_by === user.id; // التواقيع لصاحب الأمر، فالتعديل له وحده

// صورة التوقيع في الذاكرة (لا تمر بمجلد الرفعات)
const sigUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });

function orderBranch() {
  const city = ordersCityId();
  return city ? q.get('SELECT id FROM branches WHERE city_id = ? AND is_active = 1 ORDER BY id LIMIT 1', city) : null;
}

// ---------------------------- القائمة ----------------------------
router.get('/payment-orders', (req, res) => {
  const qs = str(req.query.q, 100);
  const where = ['p.deleted_at IS NULL']; const args = [];
  if (qs) { where.push('(p.payee LIKE ? OR p.reason LIKE ? OR CAST(p.id AS TEXT) = ?)'); args.push(`%${qs}%`, `%${qs}%`, qs); }
  const rows = q.all(`SELECT p.*, u.full_name AS creator FROM payment_orders p LEFT JOIN users u ON u.id = p.created_by
    WHERE ${where.join(' AND ')} ORDER BY p.date DESC, p.id DESC LIMIT 500`, ...args).map(parseOrder);
  res.render('payment-orders/index', {
    title: 'أمر صرف', rows, qs, fmtAmount, fmtDateTime, signatures: ownSignatures(req.user.id), hasBranch: !!orderBranch(),
  });
});

// ---------------------------- النموذج ----------------------------
/** آخر أمر كتبه المشرف: يُعاد استخدام المخاطَب والموقّعين وتواقيعهم */
function lastOf(userId) {
  const o = q.get('SELECT * FROM payment_orders WHERE created_by = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', userId);
  return o ? parseOrder(o) : null;
}
/** آخر أمر في النظام كله: أسماء الموقّعين ثابتة غالباً، فيأخذها المشرف في أول أمر له (بدون التواقيع) */
function lastAny() {
  const o = q.get('SELECT * FROM payment_orders WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1');
  return o ? parseOrder(o) : null;
}
function blank(req) {
  const last = lastOf(req.user.id);
  const from = last || lastAny();
  const mine = ownSignatures(req.user.id);
  const signers = DEFAULT_SIGNER_TITLES.map((title, i) => {
    const s = from?.signers[i] || { title, name: '' };
    // التوقيع المحفوظ باسم الموقّع يُختار تلقائياً (ولا يُؤخذ توقيع من أمر مشرف آخر)
    const sig = (last && s.signature_id && mine.find((x) => x.id === Number(s.signature_id))) || mine.find((x) => s.name && x.label.trim() === s.name.trim());
    return { title: s.title || '', name: s.name || '', signature_id: sig ? sig.id : '' };
  });
  return {
    addressee_gender: from?.addressee_gender || 'f', addressee_name: from?.addressee_name || '', addressee_title: from?.addressee_title || DEFAULT_ADDRESSEE_TITLE,
    payee: '', sections: [], reason: '', amount: '', method: 'حوالة', date: fmtDate(new Date()), signers, notes: '',
  };
}
const renderForm = (req, res, { o = null, form, error = null, dup = false, status = 200 }) => res.status(status).render('payment-orders/form', {
  title: o ? `تعديل أمر الصرف #${o.id}` : 'أمر صرف جديد', o, form, error, dup, SECTIONS, METHODS, REQUEST_LINE, greeting,
  signatures: ownSignatures(req.user.id),
});

router.get('/payment-orders/new', (req, res) => renderForm(req, res, { form: blank(req) }));

function readForm(req) {
  const b = req.body || {};
  const sections = [].concat(b.sections || []).map((s) => str(s, 80)).filter((s) => SECTIONS.includes(s));
  const signers = [];
  for (let i = 0; i < SLOTS; i++) {
    const sigId = toInt(b[`signer_sig_${i}`]);
    signers.push({
      title: str(b[`signer_title_${i}`], 80), name: str(b[`signer_name_${i}`], 100),
      // لا يُقبل إلا توقيع يملكه المشرف نفسه
      signature_id: sigId && ownSignature(req.user.id, sigId) ? sigId : '',
    });
  }
  const f = {
    addressee_gender: b.addressee_gender === 'm' ? 'm' : 'f',
    addressee_name: str(b.addressee_name, 100).replace(/\s+/g, ' '),
    addressee_title: str(b.addressee_title, 150).replace(/\s+/g, ' '),
    payee: str(b.payee, 200).replace(/\s+/g, ' '),
    sections, reason: str(b.reason, 200).replace(/\s+/g, ' '),
    amount: parseAmount(b.amount), method: str(b.method, 60), date: str(b.date, 10), signers, notes: str(b.notes, 1000),
  };
  let error = null;
  if (!f.payee) error = 'اكتبي اسم الجهة';
  else if (!f.reason) error = 'اكتبي سبب الصرف';
  else if (!(f.amount > 0)) error = 'اكتبي المبلغ (رقم أكبر من صفر)';
  else if (!isoOk(f.date)) error = 'اختاري تاريخ العملية';
  else if (!openPeriods().includes(f.date.slice(0, 7))) error = 'تاريخ العملية خارج الأشهر المتاحة في النظام';
  else if (!f.addressee_name) error = 'اكتبي اسم المدير المالي (المخاطَب)';
  return { f, error };
}

/** يحفظ ملف الوورد في مجلد الرفعات ويرجع بياناته */
function storeDocx(buf, o) {
  const now = new Date();
  const sub = path.join(String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, '0'));
  fs.mkdirSync(path.join(config.uploadDir, sub), { recursive: true });
  const storedName = path.join(sub, `${crypto.randomUUID()}.docx`);
  fs.writeFileSync(storedPath(storedName), buf);
  return { originalName: orderFileName(o), storedName, kind: 'word', mime: DOCX_MIME, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

async function save(req, res, o) {
  if (!csrfOk(req)) return res.status(403).render('error', { title: 'انتهت صلاحية النموذج', message: 'حدّثي الصفحة وحاولي مجدداً.' });
  const { f, error } = readForm(req);
  const formBack = { ...f, amount: req.body?.amount };
  if (error) return renderForm(req, res, { o, form: formBack, error, status: 400 });
  const branch = orderBranch();
  if (!branch) return renderForm(req, res, { o, form: formBack, error: 'لا يوجد مجلد «أوامر الصرف» في الإعدادات، فلا يمكن رفع الأمر للتقرير المالي', status: 400 });

  // تنبيه التكرار: نفس الجهة والمبلغ والتاريخ سبق رفعها
  const dups = findDuplicates({ payee: f.payee, amount: f.amount, expenseDate: f.date }).filter((d) => d.id !== o?.submission_id);
  if (dups.length && req.body.confirm_dup !== '1') {
    const msg = `تنبيه: ${duplicateMessage(dups, { isAdmin: true })} إن كان مقصوداً فعلّمي «أريد حفظه رغم التكرار» ثم احفظي.`;
    return renderForm(req, res, { o, form: formBack, error: msg, dup: true, status: 409 });
  }

  const order = { ...f, id: o?.id };
  const docx = storeDocx(await buildDocx(order, signatureImages(req.user.id, f.signers)), order);
  const cols = ['addressee_gender', 'addressee_name', 'addressee_title', 'payee', 'sections', 'reason', 'amount', 'method', 'date', 'signers', 'notes'];
  const val = (c) => (c === 'sections' || c === 'signers' ? JSON.stringify(f[c]) : f[c] ?? null);
  const period = f.date.slice(0, 7);
  const nowIso = new Date().toISOString();
  let id = o?.id;
  try {
    tx(() => {
      if (o) q.run(`UPDATE payment_orders SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...cols.map(val), nowIso, o.id);
      else id = Number(q.run(`INSERT INTO payment_orders (${cols.join(', ')}, created_by) VALUES (${cols.map(() => '?').join(', ')}, ?)`, ...cols.map(val), req.user.id).lastInsertRowid);

      // الرفع إلى «أوامر الصرف»: إرسال جديد، أو تحديث إرسال الأمر نفسه واستبدال ملفه (القديم يبقى في سجل الإرسال)
      let sid = o?.submission_id && q.get('SELECT id FROM submissions WHERE id = ? AND deleted_at IS NULL', o.submission_id) ? o.submission_id : null;
      if (sid) {
        q.run('UPDATE submissions SET period = ?, amount = ?, expense_reason = ?, payee = ?, expense_date = ?, updated_at = ?, updated_by = ? WHERE id = ?',
          period, f.amount, f.reason, f.payee, f.date, nowIso, req.user.id, sid);
      } else {
        sid = Number(q.run(
          `INSERT INTO submissions (branch_id, period, amount, notes, uploaded_by, expense_type, expense_reason, payee, expense_date) VALUES (?,?,?,?,?,?,?,?,?)`,
          branch.id, period, f.amount, `أمر صرف من النظام #${id}`, req.user.id, inferType('order', f.reason), f.reason, f.payee, f.date,
        ).lastInsertRowid);
        linkExpense(sid); // يدخل التقرير المالي (ويُربط بفاتورته إن كانت تنتظره)
      }
      const fileId = Number(q.run(`INSERT INTO files (submission_id, original_name, stored_name, kind, mime, size, sha256, uploaded_by) VALUES (?,?,?,?,?,?,?,?)`,
        sid, docx.originalName, docx.storedName, docx.kind, docx.mime, docx.size, docx.sha256, req.user.id).lastInsertRowid);
      if (o?.file_id) {
        q.run(`UPDATE files SET status = 'replaced', replaced_by = ?, deleted_at = ?, deleted_by = ? WHERE id = ? AND status = 'active'`, fileId, nowIso, req.user.id, o.file_id);
      }
      q.run('UPDATE payment_orders SET submission_id = ?, file_id = ? WHERE id = ?', sid, fileId, id);
      const signed = f.signers.filter((s) => s.signature_id).map((s) => s.name || s.title);
      audit(req, {
        action: o ? 'payment_order_update' : 'payment_order_create', entityType: 'payment_order', entityId: id, submissionId: sid,
        summary: `${o ? 'تعديل' : 'كتابة'} أمر صرف #${id}: ${f.payee} — ${f.amount} (${f.reason})، ورفعه إلى أوامر الصرف (الإرسال #${sid})`,
        details: { التاريخ: f.date, 'طريقة الدفع': f.method, 'قسم الصرف': f.sections.join('، '), 'التواقيع المرفقة': signed.join('، ') || 'بدون' },
      });
    });
  } catch (e) {
    removeStored(docx.storedName);
    throw e;
  }
  flash(req, 'success', `${o ? 'حُفظ' : 'كُتب'} أمر الصرف #${id} ورُفع إلى التقرير المالي (أوامر الصرف) كملف وورد`);
  res.redirect(`/payment-orders/${id}`);
}

router.post('/payment-orders/new', (req, res) => save(req, res, null));

// ---------------------------- التواقيع ----------------------------
router.post('/payment-orders/signatures', (req, res) => {
  sigUpload.single('file')(req, res, (err) => {
    const back = str(req.body?.back, 200).startsWith('/payment-orders') ? req.body.back : '/payment-orders#signatures';
    if (err) { flash(req, 'error', 'تعذّر استلام صورة التوقيع (الحد 2 م.ب)'); return res.redirect(back); }
    if (!csrfOk(req)) return res.status(403).render('error', { title: 'انتهت صلاحية النموذج', message: 'حدّثي الصفحة وحاولي مجدداً.' });
    const label = str(req.body.label, 100).replace(/\s+/g, ' ');
    if (!label) { flash(req, 'error', 'اكتبي اسم صاحبة التوقيع'); return res.redirect(back); }
    if (!req.file) { flash(req, 'error', 'اختاري صورة التوقيع'); return res.redirect(back); }
    let id;
    try { id = addSignature(req.user.id, label, req.file.buffer); } catch (e) { flash(req, 'error', e.message); return res.redirect(back); }
    audit(req, { action: 'signature_add', entityType: 'signature', entityId: id, summary: `إضافة توقيع «${label}» (خاص بمن رفعه)` });
    flash(req, 'success', `أُضيف توقيع «${label}» — لا يراه ولا يستخدمه غيرك`);
    res.redirect(back);
  });
});

router.get('/payment-orders/signatures/:id/image', (req, res) => {
  const sig = ownSignature(req.user.id, toInt(req.params.id));
  if (!sig) return res.status(404).send('غير موجود');
  let p; try { p = signatureFile(sig); } catch { return res.status(404).send('غير موجود'); }
  if (!fs.existsSync(p)) return res.status(404).send('غير موجود');
  res.set({ 'Content-Type': sig.mime, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  res.sendFile(p);
});

router.post('/payment-orders/signatures/:id/delete', (req, res) => {
  const s = removeSignature(req.user.id, toInt(req.params.id));
  if (!s) return res.status(404).render('error', { title: 'غير موجود', message: 'التوقيع غير موجود.' });
  audit(req, { action: 'signature_delete', entityType: 'signature', entityId: s.id, summary: `حذف توقيع «${s.label}»` });
  flash(req, 'success', `حُذف توقيع «${s.label}» من الخادم (أوامر الصرف السابقة تبقى كما هي)`);
  res.redirect('/payment-orders#signatures');
});

// ---------------------------- عرض / تعديل / حذف ----------------------------
router.get('/payment-orders/:id', (req, res) => {
  const o = getOrder(toInt(req.params.id));
  if (!o) return notFound(res);
  // صور التواقيع تظهر لصاحبها فقط؛ غيره يرى «موقّع»
  const mine = new Set(ownSignatures(req.user.id).map((s) => s.id));
  const sub = o.submission_id ? q.get('SELECT id, deleted_at FROM submissions WHERE id = ?', o.submission_id) : null;
  res.render('payment-orders/view', {
    title: `أمر صرف #${o.id}`, o, mine, sub, canEdit: canEdit(req.user, o), greeting, REQUEST_LINE, DEFAULT_ADDRESSEE_TITLE, amountText, dateText, fmtDateTime,
  });
});

router.get('/payment-orders/:id/word', (req, res) => {
  const o = getOrder(toInt(req.params.id));
  const file = o?.file_id ? q.get("SELECT * FROM files WHERE id = ?", o.file_id) : null;
  if (!file) return notFound(res);
  let p; try { p = storedPath(file.stored_name); } catch { return notFound(res); }
  if (!fs.existsSync(p)) return notFound(res);
  audit(req, { action: 'file_download', entityType: 'file', entityId: file.id, submissionId: file.submission_id, summary: `تنزيل أمر الصرف "${file.original_name}"` });
  res.set({ 'Content-Type': DOCX_MIME, 'Content-Disposition': contentDisposition('attachment', file.original_name), 'X-Content-Type-Options': 'nosniff' });
  res.sendFile(p);
});

router.get('/payment-orders/:id/edit', (req, res) => {
  const o = getOrder(toInt(req.params.id));
  if (!o || !canEdit(req.user, o)) return res.status(404).render('error', { title: 'غير موجود', message: 'أمر الصرف غير موجود، أو كتبته مشرفة أخرى (يعدّله من كتبه فقط لأن التواقيع خاصة به).' });
  const mine = new Set(ownSignatures(req.user.id).map((s) => s.id));
  const signers = Array.from({ length: SLOTS }, (_, i) => {
    const s = o.signers[i] || {};
    return { title: s.title || '', name: s.name || '', signature_id: mine.has(Number(s.signature_id)) ? Number(s.signature_id) : '' };
  });
  renderForm(req, res, { o, form: { ...o, signers } });
});
router.post('/payment-orders/:id/edit', (req, res) => {
  const o = getOrder(toInt(req.params.id));
  if (!o || !canEdit(req.user, o)) return res.status(404).render('error', { title: 'غير موجود', message: 'أمر الصرف غير موجود أو لا تملكين تعديله.' });
  return save(req, res, o);
});

router.post('/payment-orders/:id/delete', (req, res) => {
  const o = getOrder(toInt(req.params.id));
  if (!o || !canEdit(req.user, o)) return res.status(404).render('error', { title: 'غير موجود', message: 'أمر الصرف غير موجود أو لا تملكين حذفه.' });
  const nowIso = new Date().toISOString();
  tx(() => {
    q.run('UPDATE payment_orders SET deleted_at = ?, deleted_by = ? WHERE id = ?', nowIso, req.user.id, o.id);
    // إرساله في «أوامر الصرف» ينتقل لسلة المحذوفات (يُسترجع منها)
    if (o.submission_id) q.run('UPDATE submissions SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL', nowIso, req.user.id, o.submission_id);
    audit(req, {
      action: 'payment_order_delete', entityType: 'payment_order', entityId: o.id, submissionId: o.submission_id,
      summary: `حذف أمر الصرف #${o.id}: ${o.payee} — ${o.amount}، ونقل إرساله #${o.submission_id || '—'} لسلة المحذوفات`,
    });
  });
  flash(req, 'success', `حُذف أمر الصرف #${o.id} ونُقل إرساله إلى سلة المحذوفات`);
  res.redirect('/payment-orders');
});
