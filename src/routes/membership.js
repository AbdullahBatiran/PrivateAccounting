// صفحة "سندات اشتراك العضوية": الموظفة المخوّلة تصدر السند بنفس شكل الإيصال الورقي، ويُطابق في التسوية البنكية للأهلي
import fs from 'node:fs';
import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireLogin, flash, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import { upload, validateAndStore, cleanupTemp, storedPath, contentDisposition, UserError } from '../files.js';
import { toInt, str, parseAmount, fmtAmount, fmtDateTime, fmtDate, currentPeriod } from '../util.js';
import { RichBook } from '../xlsxRich.js';
import { METHODS, TYPES, nextNumber, hijri, amountWords, getSetting, setSetting } from '../membership.js';
import { syncRevenues } from '../statements/bank/revenueSync.js';

export const router = Router();
const canUse = (req, res, next) => {
  if (!req.user?.canMembership) return res.status(403).render('error', { title: 'غير مسموح', message: 'صفحة سندات اشتراك العضوية للمشرفين ومن خوّلوه فقط.' });
  next();
};
router.use('/membership', requireLogin, canUse);

const get = (id) => q.get(`SELECT v.*, u.full_name AS creator FROM membership_vouchers v LEFT JOIN users u ON u.id = v.created_by WHERE v.id = ? AND v.deleted_at IS NULL`, id);
const canEdit = (user, v) => user.isAdmin || v.created_by === user.id;
const isoOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));

function filters(query) {
  const year = toInt(query.year) || Number(currentPeriod().slice(0, 4));
  const month = toInt(query.month) || 0;
  return { year, month: month >= 1 && month <= 12 ? month : 0, q: str(query.q, 100), method: METHODS[query.method] ? query.method : '' };
}
function list(f) {
  const where = ['v.deleted_at IS NULL', "substr(v.date, 1, 4) = ?"]; const args = [String(f.year)];
  if (f.month) { where.push('substr(v.date, 6, 2) = ?'); args.push(String(f.month).padStart(2, '0')); }
  if (f.method) { where.push('v.method = ?'); args.push(f.method); }
  if (f.q) { where.push("(v.member_name LIKE ? OR CAST(v.number AS TEXT) = ? OR v.purpose LIKE ?)"); args.push(`%${f.q}%`, f.q, `%${f.q}%`); }
  return q.all(`SELECT v.*, u.full_name AS creator FROM membership_vouchers v LEFT JOIN users u ON u.id = v.created_by WHERE ${where.join(' AND ')} ORDER BY v.number DESC`, ...args);
}

router.get('/membership', (req, res) => {
  const f = filters(req.query);
  const rows = list(f);
  const total = Math.round(rows.reduce((s, r) => s + r.amount * 100, 0)) / 100;
  const cur = Number(currentPeriod().slice(0, 4));
  res.render('membership/index', {
    title: 'سندات اشتراك العضوية', rows, total, f, years: [cur + 1, cur, cur - 1, cur - 2], METHODS, fmtAmount, fmtDateTime,
    settings: { start_number: getSetting('start_number', '1'), manager: getSetting('manager'), collector: getSetting('collector') },
  });
});

function blank(req) {
  const today = fmtDate(new Date());
  const year = Number(today.slice(0, 4));
  return {
    number: nextNumber(), date: today, method: 'transfer', amount: '', member_name: '', cheque_no: '', pay_date: today, bank_name: 'البنك الأهلي',
    membership_type: 'عضوية منتسب', membership_year: year, purpose: '', collector: getSetting('collector') || req.user.full_name, manager: getSetting('manager'), notes: '',
  };
}
const renderForm = (req, res, { v = null, form, error = null, status = 200 }) => res.status(status).render('membership/form', {
  title: v ? `تعديل سند #${v.number}` : 'سند اشتراك عضوية جديد', v, form, error, METHODS, TYPES, hijri, amountWords,
});

router.get('/membership/new', (req, res) => renderForm(req, res, { form: blank(req) }));

/** يقرأ النموذج ويتحقق منه */
function readForm(body, excludeId = 0) {
  const f = {
    number: toInt(body.number), date: str(body.date, 10), method: METHODS[body.method] ? body.method : 'transfer',
    amount: parseAmount(body.amount), member_name: str(body.member_name, 150).replace(/\s+/g, ' '),
    cheque_no: str(body.cheque_no, 60), pay_date: str(body.pay_date, 10), bank_name: str(body.bank_name, 80),
    membership_type: str(body.membership_type, 60), membership_year: toInt(body.membership_year),
    purpose: str(body.purpose, 200), collector: str(body.collector, 100), manager: str(body.manager, 100), notes: str(body.notes, 1000),
  };
  if (f.method === 'cash') { f.cheque_no = ''; f.pay_date = ''; f.bank_name = ''; }
  if (!f.purpose) f.purpose = [f.membership_type, f.membership_year ? `لعام ${f.membership_year}` : ''].filter(Boolean).join(' ');
  let error = null;
  if (!(f.number > 0)) error = 'اكتبي رقم الإيصال';
  else if (q.get('SELECT id FROM membership_vouchers WHERE number = ? AND deleted_at IS NULL AND id <> ?', f.number, excludeId)) error = `رقم الإيصال ${f.number} مستخدم في سند آخر`;
  else if (!isoOk(f.date)) error = 'اختاري تاريخ السند';
  else if (!f.member_name) error = 'اكتبي اسم المكرم/المكرمة (العضو)';
  else if (!(f.amount > 0)) error = 'اكتبي المبلغ (رقم أكبر من صفر)';
  else if (f.method !== 'cash' && f.pay_date && !isoOk(f.pay_date)) error = 'تاريخ التحويل أو الشيك غير صحيح';
  else if (f.membership_year && (f.membership_year < 2000 || f.membership_year > 2100)) error = 'سنة العضوية غير صحيحة';
  return { f, error };
}

/** صورة السند الموقّع (اختياري): PDF أو صورة */
function storeScan(req) {
  if (!req.file) return null;
  const s = validateAndStore(req.file);
  if (!['pdf', 'image'].includes(s.kind)) throw new UserError('صورة السند يجب أن تكون PDF أو صورة');
  return s;
}

function save(req, res, v) {
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const body = req.body || {};
    if (err) { cleanupTemp(tmp); flash(req, 'error', 'تعذّر استلام صورة السند (قد تكون أكبر من الحد المسموح)'); return res.redirect(v ? `/membership/${v.id}/edit` : '/membership/new'); }
    if (!csrfOk(req)) { cleanupTemp(tmp); return res.status(403).render('error', { title: 'انتهت صلاحية النموذج', message: 'حدّثي الصفحة وحاولي مجدداً.' }); }
    const { f, error } = readForm(body, v?.id || 0);
    if (error) { cleanupTemp(tmp); return renderForm(req, res, { v, form: { ...f, amount: body.amount }, error, status: 400 }); }
    let scan = null;
    try { scan = storeScan(req); } catch (e) {
      cleanupTemp(tmp);
      if (e instanceof UserError) return renderForm(req, res, { v, form: { ...f, amount: body.amount }, error: e.message, status: 400 });
      throw e;
    }
    const cols = ['number', 'date', 'method', 'amount', 'member_name', 'cheque_no', 'pay_date', 'bank_name', 'membership_type', 'membership_year', 'purpose', 'collector', 'manager', 'notes'];
    let id = v?.id;
    tx(() => {
      if (v) {
        q.run(`UPDATE membership_vouchers SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
          ...cols.map((c) => f[c] ?? null), req.user.id, v.id);
      } else {
        id = Number(q.run(`INSERT INTO membership_vouchers (${cols.join(', ')}, created_by) VALUES (${cols.map(() => '?').join(', ')}, ?)`, ...cols.map((c) => f[c] ?? null), req.user.id).lastInsertRowid);
      }
      if (scan) q.run('UPDATE membership_vouchers SET file_name = ?, file_stored = ? WHERE id = ?', scan.originalName, scan.storedName, id);
      audit(req, {
        action: v ? 'membership_update' : 'membership_create', entityType: 'membership_voucher', entityId: id,
        summary: `${v ? 'تعديل' : 'إصدار'} سند اشتراك عضوية #${f.number}: ${f.member_name} — ${f.amount} (${METHODS[f.method]})`,
        details: { التاريخ: f.date, البيان: f.purpose, ...(f.method !== 'cash' ? { 'على بنك': f.bank_name, 'بتاريخ': f.pay_date } : {}) },
      });
    });
    syncRevenues(req, 'ahli'); // قد يتغير تصنيف إيداع في كشف الأهلي (اشتراك عضوية بدل تبرع)
    flash(req, 'success', `${v ? 'حُفظ' : 'صدر'} سند اشتراك العضوية رقم ${f.number}`);
    res.redirect(`/membership/${id}`);
  });
}

router.post('/membership/new', (req, res) => save(req, res, null));

router.get('/membership/export.xlsx', (req, res) => {
  const f = filters(req.query);
  const rows = list(f).reverse();
  const wb = new RichBook({ defaultFont: { name: 'Arial', sz: 11 } });
  const sh = wb.sheet('سندات العضوية', { rtl: true, cols: [10, 12, 14, 30, 12, 10, 14, 16, 28, 16], freeze: 'A2', autoFilter: `A1:J${rows.length + 1}`, landscape: true, fitWidth: true });
  const H = { font: { b: true, color: '1F3864' }, fill: 'DDEBF7', border: 'thin', align: { h: 'center', v: 'center', wrap: true, rtl: true } };
  const T = { border: 'thin', align: { h: 'right', v: 'center', wrap: true, rtl: true } };
  const C = { border: 'thin', align: { h: 'center', v: 'center' } };
  const M = { border: 'thin', numFmt: '#,##0.00', align: { h: 'center', v: 'center' } };
  ['رقم الإيصال', 'التاريخ', 'التاريخ الهجري', 'العضو', 'المبلغ', 'الطريقة', 'رقم الشيك/التحويل', 'على بنك', 'وذلك قيمة', 'المحصلة'].forEach((h, j) => sh.cell([1, j], h, H));
  rows.forEach((v, i) => {
    const r = i + 2;
    sh.cell([r, 0], v.number, C).cell([r, 1], v.date, C).cell([r, 2], hijri(v.date), C).cell([r, 3], v.member_name, T).cell([r, 4], v.amount, M)
      .cell([r, 5], METHODS[v.method], C).cell([r, 6], v.cheque_no || '', C).cell([r, 7], v.bank_name || '', T).cell([r, 8], v.purpose || '', T).cell([r, 9], v.collector || '', T);
  });
  const t = rows.length + 2;
  sh.cell([t, 3], 'الإجمالي', { ...H, align: { h: 'right', v: 'center', rtl: true } }).cell([t, 4], Math.round(rows.reduce((s, v) => s + v.amount * 100, 0)) / 100, { ...M, font: { b: true } });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', contentDisposition('attachment', `سندات اشتراك العضوية ${f.year}${f.month ? '-' + String(f.month).padStart(2, '0') : ''}.xlsx`));
  res.send(wb.build());
});

// إعدادات: رقم البداية (لمتابعة دفتر السندات الورقي) واسم مدير الجمعية والمحصلة — للمشرف
router.post('/membership/settings', (req, res) => {
  if (!req.user.isAdmin) return res.status(403).render('error', { title: 'غير مسموح', message: 'للمشرفين فقط.' });
  const start = toInt(req.body.start_number);
  if (start > 0) setSetting('start_number', start);
  setSetting('manager', str(req.body.manager, 100));
  setSetting('collector', str(req.body.collector, 100));
  audit(req, { action: 'membership_settings', entityType: 'membership_voucher', summary: `إعدادات سندات العضوية: رقم البداية ${start || '—'}` });
  flash(req, 'success', 'حُفظت إعدادات السندات');
  res.redirect('/membership');
});

router.get('/membership/:id', (req, res) => {
  const v = get(toInt(req.params.id));
  if (!v) return res.status(404).render('error', { title: 'غير موجود', message: 'السند غير موجود.' });
  res.render('membership/view', { title: `سند اشتراك عضوية #${v.number}`, v, METHODS, hijri, amountWords, fmtAmount, fmtDateTime, canEdit: canEdit(req.user, v) });
});

router.get('/membership/:id/file', (req, res) => {
  const v = get(toInt(req.params.id));
  if (!v?.file_stored) return res.status(404).send('لا توجد صورة للسند');
  let p; try { p = storedPath(v.file_stored); } catch { return res.status(404).send('غير موجود'); }
  if (!fs.existsSync(p)) return res.status(404).send('غير موجود');
  res.setHeader('Content-Disposition', contentDisposition('inline', v.file_name || 'سند.pdf'));
  res.sendFile(p);
});

router.get('/membership/:id/edit', (req, res) => {
  const v = get(toInt(req.params.id));
  if (!v || !canEdit(req.user, v)) return res.status(404).render('error', { title: 'غير موجود', message: 'السند غير موجود أو لا تملكين تعديله.' });
  renderForm(req, res, { v, form: v });
});
router.post('/membership/:id/edit', (req, res) => {
  const v = get(toInt(req.params.id));
  if (!v || !canEdit(req.user, v)) return res.status(404).render('error', { title: 'غير موجود', message: 'السند غير موجود أو لا تملكين تعديله.' });
  save(req, res, v);
});

router.post('/membership/:id/delete', (req, res) => {
  const v = get(toInt(req.params.id));
  if (!v || !req.user.isAdmin) return res.status(403).render('error', { title: 'غير مسموح', message: 'حذف السندات للمشرفين فقط.' });
  q.run("UPDATE membership_vouchers SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), deleted_by = ? WHERE id = ?", req.user.id, v.id);
  audit(req, { action: 'membership_delete', entityType: 'membership_voucher', entityId: v.id, summary: `حذف سند اشتراك عضوية #${v.number}: ${v.member_name} — ${v.amount}` });
  syncRevenues(req, 'ahli');
  flash(req, 'success', `حُذف السند رقم ${v.number}`);
  res.redirect('/membership');
});
