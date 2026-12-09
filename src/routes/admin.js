import { Router } from 'express';
import fs from 'node:fs';
import { ZipArchive } from 'archiver';
import XLSX from 'xlsx';
import { brandXlsx } from '../xlsxBrand.js';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, flash, hashPassword, passwordProblem, destroyUserSessions } from '../auth.js';
import { audit, diff, ACTION_LABELS, CHANGE_ACTIONS } from '../audit.js';
import { storedPath, contentDisposition } from '../files.js';
import {
  parseFilters, filterSql, listSubmissions, attachFiles, allBranches, activeBranches, groupByCity,
} from '../queries.js';
import { currentPeriod, fmtPeriod, fmtDateTime, toInt, str, ROLE_LABELS, MONTHS_AR, systemYears, defaultYear } from '../util.js';
import { reportRows, reportTotals } from '../expenses.js';
import { createBackup, listBackups, backupPath, mirroredFilesCount, backupDir } from '../backup.js';

export const router = Router();
router.use('/admin', requireLogin, requireAdmin);

/** سنوات عمل النظام، الأحدث أولاً */
function yearsList() {
  return systemYears().reverse();
}

function uploadersList() {
  return q.all(`SELECT id, full_name, username, role, is_active FROM users ORDER BY role DESC, full_name`);
}

// ======================= لوحة المتابعة =======================
router.get('/admin', (req, res) => {
  const cur = currentPeriod();
  const year = systemYears().includes(toInt(req.query.year)) ? toInt(req.query.year) : defaultYear();
  const branches = activeBranches();
  const counts = q.all(
    `SELECT branch_id, period, COUNT(*) AS n FROM submissions WHERE deleted_at IS NULL AND period LIKE ? GROUP BY branch_id, period`,
    `${year}-%`,
  );
  const grid = new Map();
  for (const c of counts) grid.set(`${c.branch_id}|${c.period}`, c.n);

  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
  const thisMonth = new Set(q.all(`SELECT DISTINCT branch_id FROM submissions WHERE deleted_at IS NULL AND period = ?`, cur).map((r) => r.branch_id));
  const missing = branches.filter((b) => !thisMonth.has(b.id));

  const stats = {
    monthSubs: q.get(`SELECT COUNT(*) AS n FROM submissions WHERE deleted_at IS NULL AND period = ?`, cur).n,
    todaySubs: q.get(`SELECT COUNT(*) AS n FROM submissions WHERE deleted_at IS NULL AND created_at >= ?`, new Date(Date.now() - 86400_000).toISOString()).n,
    files: q.get(`SELECT COUNT(*) AS n, COALESCE(SUM(f.size),0) AS bytes FROM files f JOIN submissions s ON s.id=f.submission_id WHERE f.status='active' AND s.deleted_at IS NULL`),
    users: q.get(`SELECT COUNT(*) AS n FROM users WHERE is_active = 1 AND role = 'uploader'`).n,
    branches: branches.length,
  };
  const recent = q.all(
    `SELECT s.*, b.name AS branch_name, c.name AS city_name, cat.name AS category_name, u.full_name AS uploader_name
       FROM submissions s JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id
       LEFT JOIN categories cat ON cat.id = s.category_id JOIN users u ON u.id = s.uploaded_by
      WHERE s.deleted_at IS NULL ORDER BY s.created_at DESC LIMIT 8`,
  );
  attachFiles(recent);
  const reportAll = reportRows({ year });
  res.render('admin/dashboard', {
    report: { totals: reportTotals(reportAll), latest: reportAll.slice(-8).reverse() },
    title: 'لوحة المتابعة', year, years: yearsList(), months, cur, grid,
    cities: groupByCity(branches), missing, stats, recent,
    needsBranches: branches.length === 0,
    needsUsers: stats.users === 0,
  });
});

// ======================= تصفح الملفات =======================
router.get('/admin/browse', (req, res) => {
  const f = parseFilters(req.query);
  const { rows, total, pages } = listSubmissions(f, { perPage: 30 });

  // أعداد الإرسالات لكل فرع حسب بقية الفلاتر (لشجرة المدن والفروع)
  const treeF = { ...f, city: null, branch: null };
  const { where, params } = filterSql(treeF);
  const counts = new Map(q.all(
    `SELECT s.branch_id, COUNT(*) AS n FROM submissions s JOIN branches b ON b.id = s.branch_id WHERE ${where} GROUP BY s.branch_id`,
    ...params,
  ).map((r) => [r.branch_id, r.n]));
  const tree = groupByCity(allBranches().filter((b) => (b.is_active && b.city_active) || counts.has(b.id)))
    .map((c) => ({ ...c, n: c.branches.reduce((sum, b) => sum + (counts.get(b.id) || 0), 0), branches: c.branches.map((b) => ({ ...b, n: counts.get(b.id) || 0 })) }));

  const selectedBranch = f.branch ? allBranches().find((b) => b.id === f.branch) : null;
  const selectedCity = f.city ? q.get('SELECT * FROM cities WHERE id = ?', f.city) : null;

  // سلة المحذوفات الحديثة: ما حُذف خلال آخر شهر (يُسترجع من أسفل الصفحة)
  const since = new Date(Date.now() - 30 * 86400e3).toISOString();
  const recentTrash = q.all(
    `SELECT s.id, s.period, s.amount, s.deleted_at, b.name AS branch_name, c.name AS city_name, d.full_name AS deleted_by_name,
            (SELECT COUNT(*) FROM files f WHERE f.submission_id = s.id AND f.status = 'active') AS files
       FROM submissions s JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id LEFT JOIN users d ON d.id = s.deleted_by
      WHERE s.deleted_at IS NOT NULL AND s.deleted_at >= ? ORDER BY s.deleted_at DESC LIMIT 100`, since,
  );
  res.render('admin/browse', {
    title: 'تصفح الملفات', f, rows, total, pages, tree, recentTrash, here: req.originalUrl,
    treeTotal: [...counts.values()].reduce((a, b) => a + b, 0),
    years: yearsList(), categories: q.all('SELECT id, name FROM categories ORDER BY sort_order, name'),
    uploaders: uploadersList(), selectedBranch, selectedCity,
    query: req.query,
  });
});

function exportRows(f) {
  const { where, params } = filterSql(f);
  const rows = q.all(
    `SELECT s.*, b.name AS branch_name, c.name AS city_name, cat.name AS category_name, u.full_name AS uploader_name
       FROM submissions s JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id
       LEFT JOIN categories cat ON cat.id = s.category_id JOIN users u ON u.id = s.uploaded_by
      WHERE ${where} ORDER BY c.name, b.name, s.period, s.id LIMIT 20000`, ...params,
  );
  return attachFiles(rows);
}

function filterLabel(f) {
  const parts = [];
  if (f.city) parts.push(q.get('SELECT name FROM cities WHERE id = ?', f.city)?.name);
  if (f.branch) parts.push(q.get('SELECT name FROM branches WHERE id = ?', f.branch)?.name);
  if (f.year) parts.push(f.year);
  if (f.month) parts.push(MONTHS_AR[f.month - 1]);
  return parts.filter(Boolean).join(' - ') || 'الكل';
}

const safeSeg = (s) => String(s).replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_').trim().slice(0, 80) || '_';

router.get('/admin/export.zip', (req, res) => {
  const f = parseFilters(req.query);
  const rows = exportRows(f);
  const fileCount = rows.reduce((n, r) => n + r.files.length, 0);
  if (!fileCount) {
    flash(req, 'error', 'لا توجد ملفات مطابقة للتنزيل');
    return res.redirect(`/admin/browse?${new URLSearchParams(req.query)}`);
  }
  audit(req, { action: 'export_zip', summary: `تنزيل ${fileCount} ملف مضغوط (${filterLabel(f)})`, details: { الفلتر: filterLabel(f) } });

  const name = `ملفات - ${filterLabel(f)}.zip`;
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': contentDisposition('attachment', name) });
  const zip = new ZipArchive({ zlib: { level: 1 } });
  zip.on('warning', (e) => console.warn('zip warning', e.message));
  zip.on('error', (e) => { console.error('zip error', e); res.destroy(e); });
  zip.pipe(res);
  for (const r of rows) {
    const folder = [safeSeg(r.city_name), safeSeg(r.branch_name), r.period, safeSeg(`#${r.id}${r.category_name ? ' - ' + r.category_name : ''}`)].join('/');
    const used = new Set();
    for (const file of r.files) {
      let p;
      try { p = storedPath(file.stored_name); } catch { continue; }
      if (!fs.existsSync(p)) continue;
      let n = safeSeg(file.original_name);
      if (used.has(n)) n = `${file.id}-${n}`;
      used.add(n);
      zip.file(p, { name: `${folder}/${n}`, date: new Date(file.created_at) });
    }
  }
  zip.finalize();
});

router.get('/admin/export.xlsx', (req, res) => {
  const f = parseFilters(req.query);
  const rows = exportRows(f);
  const data = [[
    'رقم الإرسال', 'المدينة', 'الفرع', 'الفترة', 'الشهر', 'التصنيف', 'المبلغ', 'الملاحظات',
    'رفعه', 'تاريخ الرفع', 'عدد الملفات', 'أسماء الملفات',
  ]];
  for (const r of rows) {
    data.push([
      r.id, r.city_name, r.branch_name, r.period, fmtPeriod(r.period), r.category_name || '', r.amount ?? '', r.notes || '',
      r.uploader_name, fmtDateTime(r.created_at), r.files.length, r.files.map((x) => x.original_name).join('\n'),
    ]);
  }
  const ws = XLSX.utils.aoa_to_sheet(data);
  ws['!cols'] = [8, 14, 18, 10, 14, 18, 14, 40, 20, 18, 10, 50].map((wch) => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'الإرسالات');
  wb.Workbook = { Views: [{ RTL: true }] };
  const buf = brandXlsx(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })); // قالب الجمعية
  audit(req, { action: 'export_excel', summary: `تصدير قائمة ${rows.length} إرسال إلى Excel (${filterLabel(f)})` });
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': contentDisposition('attachment', `قائمة الإرسالات - ${filterLabel(f)}.xlsx`),
  });
  res.send(buf);
});

// ======================= سلة المحذوفات =======================
router.get('/admin/trash', (req, res) => {
  const f = parseFilters(req.query);
  const subs = listSubmissions(f, { perPage: 50, deleted: true });
  const files = q.all(
    `SELECT f.*, s.period, b.name AS branch_name, c.name AS city_name, d.full_name AS deleted_by_name
       FROM files f JOIN submissions s ON s.id = f.submission_id JOIN branches b ON b.id = s.branch_id
       JOIN cities c ON c.id = b.city_id LEFT JOIN users d ON d.id = f.deleted_by
      WHERE f.status = 'deleted' AND s.deleted_at IS NULL ORDER BY f.deleted_at DESC LIMIT 200`,
  );
  // التقرير المالي: السطور والمرفقات المحذوفة (قابلة للاسترجاع)
  const SHEETS = { expense: 'المصروفات', revenue: 'الإيرادات', volunteer: 'الخدمات التطوعية' };
  const reportRowsDeleted = [
    ...q.all(`
      SELECT e.id, e.deleted_at, COALESCE(e.m_amount, i.amount, o.amount) AS amount, COALESCE(e.m_date, i.expense_date, o.expense_date) AS date,
             COALESCE(e.m_name, COALESCE(o.expense_reason, i.expense_reason) || COALESCE(' (' || COALESCE(i.payee, o.payee) || ')', '')) AS label
        FROM expense_entries e LEFT JOIN submissions i ON i.id = e.invoice_submission_id LEFT JOIN submissions o ON o.id = e.order_submission_id
       WHERE e.deleted_at IS NOT NULL`).map((r) => ({ ...r, entity: 'expense' })),
    ...q.all('SELECT id, deleted_at, amount, date, name AS label FROM revenues WHERE deleted_at IS NOT NULL').map((r) => ({ ...r, entity: 'revenue' })),
    ...q.all('SELECT id, deleted_at, financial_return AS amount, date, volunteer AS label FROM volunteer_services WHERE deleted_at IS NOT NULL').map((r) => ({ ...r, entity: 'volunteer' })),
  ].map((r) => ({ ...r, sheet: SHEETS[r.entity] })).sort((a, b) => (a.deleted_at < b.deleted_at ? 1 : -1));
  const reportFilesDeleted = q.all(
    `SELECT rf.*, u.full_name AS deleted_by_name FROM report_files rf LEFT JOIN users u ON u.id = rf.deleted_by
      WHERE rf.deleted_at IS NOT NULL ORDER BY rf.deleted_at DESC LIMIT 200`,
  ).map((r) => ({ ...r, sheet: SHEETS[r.entity_type] }));
  // جرد المخزون المحذوف (يُسترجع بنسخة مطابقة)
  const inventoryDeleted = q.all(
    `SELECT ic.id, ic.period, ic.reopened_at AS deleted_at, ci.name AS city_name, u.full_name AS deleted_by_name,
            (SELECT COUNT(*) FROM inventory_lines l WHERE l.count_id = ic.id) AS items
       FROM inventory_counts ic JOIN cities ci ON ci.id = ic.city_id LEFT JOIN users u ON u.id = ic.reopened_by
      WHERE ic.closed_kind = 'delete' ORDER BY ic.reopened_at DESC LIMIT 200`,
  );
  const usersDeleted = q.all(
    `SELECT u.*, d.full_name AS deleted_by_name FROM users u LEFT JOIN users d ON d.id = u.deleted_by
      WHERE u.deleted_at IS NOT NULL ORDER BY u.deleted_at DESC`,
  ).map((u) => ({ ...u, activity: userActivity(u.id) }));
  res.render('admin/trash', { title: 'سلة المحذوفات', subs, files, f, reportRowsDeleted, reportFilesDeleted, inventoryDeleted, usersDeleted });
});

// ======================= النسخ الاحتياطية =======================
router.get('/admin/backups', (req, res) => {
  res.render('admin/backups', {
    title: 'النسخ الاحتياطية', list: listBackups(), mirrored: mirroredFilesCount(), dir: backupDir,
    keep: Number(process.env.BACKUP_KEEP || 90),
  });
});

router.post('/admin/backups', (req, res) => {
  const b = createBackup();
  audit(req, { action: 'backup_create', summary: `أخذ نسخة احتياطية يدوية ${b.name} (+${b.copiedFiles} ملف)` });
  flash(req, 'success', `تم أخذ نسخة احتياطية: ${b.name}`);
  res.redirect('/admin/backups');
});

router.get('/admin/backups/:name', (req, res) => {
  const p = backupPath(req.params.name);
  if (!p) return res.status(404).render('error', { title: 'غير موجود', message: 'النسخة غير موجودة.' });
  audit(req, { action: 'backup_download', summary: `تنزيل النسخة الاحتياطية ${req.params.name}` });
  res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': contentDisposition('attachment', req.params.name) });
  fs.createReadStream(p).pipe(res);
});

// ======================= سجل التغييرات =======================
router.get('/admin/audit', (req, res) => {
  const page = Math.max(1, toInt(req.query.page, 1));
  const perPage = 50;
  const fl = {
    user: toInt(req.query.user),
    action: ACTION_LABELS[req.query.action] ? req.query.action : '',
    scope: ['changes', 'all', 'access'].includes(req.query.scope) ? req.query.scope : 'changes',
    from: /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : '',
    to: /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : '',
    submission: toInt(String(req.query.submission || '').replace('#', '')),
  };
  const where = ['1=1'];
  const params = [];
  if (fl.user) { where.push('a.user_id = ?'); params.push(fl.user); }
  if (fl.action) { where.push('a.action = ?'); params.push(fl.action); }
  else if (fl.scope === 'changes') { where.push(`a.action IN (${CHANGE_ACTIONS.map(() => '?').join(',')})`); params.push(...CHANGE_ACTIONS); }
  else if (fl.scope === 'access') { where.push(`a.action IN ('login','login_failed','logout','file_download','export_zip','export_excel')`); }
  if (fl.from) { where.push('a.at >= ?'); params.push(new Date(`${fl.from}T00:00:00`).toISOString()); }
  if (fl.to) { where.push('a.at < ?'); params.push(new Date(new Date(`${fl.to}T00:00:00`).getTime() + 86400_000).toISOString()); }
  if (fl.submission) { where.push('a.submission_id = ?'); params.push(fl.submission); }
  const w = where.join(' AND ');
  const total = q.get(`SELECT COUNT(*) AS n FROM audit_log a WHERE ${w}`, ...params).n;
  const rows = q.all(`SELECT a.* FROM audit_log a WHERE ${w} ORDER BY a.id DESC LIMIT ? OFFSET ?`, ...params, perPage, (page - 1) * perPage);
  rows.forEach((r) => { try { r.detailsObj = r.details ? JSON.parse(r.details) : null; } catch { r.detailsObj = null; } });
  res.render('admin/audit', {
    title: 'سجل التغييرات', rows, total, page, pages: Math.max(1, Math.ceil(total / perPage)), fl,
    users: uploadersList(), ACTION_LABELS, query: req.query,
  });
});

// ======================= المستخدمون =======================
function userBranches(userId) {
  return q.all(
    `SELECT b.id, b.name, c.name AS city_name FROM user_branches ub JOIN branches b ON b.id = ub.branch_id
       JOIN cities c ON c.id = b.city_id WHERE ub.user_id = ? ORDER BY c.name, b.name`, userId,
  );
}

router.get('/admin/users', (req, res) => {
  const users = q.all(`
    SELECT u.*, (SELECT COUNT(*) FROM submissions s WHERE s.uploaded_by = u.id AND s.deleted_at IS NULL) AS subs,
           (SELECT MAX(created_at) FROM submissions s WHERE s.uploaded_by = u.id AND s.deleted_at IS NULL) AS last_upload
      FROM users u WHERE u.deleted_at IS NULL ORDER BY u.is_active DESC, u.role, u.full_name`);
  users.forEach((u) => { u.branches = userBranches(u.id); });
  res.render('admin/users', { title: 'المستخدمون', users });
});

function userFormData(user = null, form = null, error = null) {
  return {
    title: user ? `تعديل المستخدم: ${user.full_name}` : 'مستخدم جديد',
    editUser: user,
    form: form || (user ? { ...user, branch_ids: userBranches(user.id).map((b) => b.id) } : { role: 'uploader', is_active: 1, branch_ids: [] }),
    cities: groupByCity(allBranches()),
    error,
  };
}

function readUserForm(body) {
  const ids = [].concat(body.branch_ids || []).map((x) => toInt(x)).filter(Boolean);
  return {
    username: str(body.username, 50),
    full_name: str(body.full_name, 100),
    role: body.role === 'admin' ? 'admin' : 'uploader',
    is_active: body.is_active ? 1 : 0,
    can_membership: body.can_membership ? 1 : 0,
    password: String(body.password || ''),
    branch_ids: [...new Set(ids)],
  };
}

const branchNames = (ids) => {
  if (!ids.length) return '';
  return q.all(`SELECT b.name, c.name AS city FROM branches b JOIN cities c ON c.id = b.city_id WHERE b.id IN (${ids.map(() => '?').join(',')}) ORDER BY c.name, b.name`, ...ids)
    .map((b) => `${b.city} / ${b.name}`).join('، ');
};

router.get('/admin/users/new', (req, res) => res.render('admin/user-form', userFormData()));

router.post('/admin/users/new', (req, res) => {
  const form = readUserForm(req.body);
  let error = null;
  if (!/^[a-zA-Z0-9._-]{3,50}$/.test(form.username)) error = 'اسم المستخدم: 3 أحرف على الأقل، بالإنجليزية والأرقام والنقطة والشرطة فقط';
  else if (q.get('SELECT id FROM users WHERE username = ?', form.username)) error = 'اسم المستخدم مستخدم مسبقاً';
  else if (!form.full_name) error = 'الاسم الكامل مطلوب';
  else if (form.role === 'uploader' && !form.branch_ids.length && !form.can_membership) error = 'اختر فرعاً واحداً على الأقل لهذا المستخدم';
  else error = passwordProblem(form.password);
  if (error) return res.status(400).render('admin/user-form', userFormData(null, form, error));

  tx(() => {
    const r = q.run(
      `INSERT INTO users (username, full_name, password_hash, role, is_active, must_change_password, created_by, can_membership) VALUES (?,?,?,?,?,1,?,?)`,
      form.username, form.full_name, hashPassword(form.password), form.role, form.is_active, req.user.id, form.can_membership,
    );
    const id = Number(r.lastInsertRowid);
    for (const b of form.branch_ids) q.run('INSERT INTO user_branches (user_id, branch_id) VALUES (?,?)', id, b);
    audit(req, {
      action: 'user_create', entityType: 'user', entityId: id,
      summary: `إنشاء ${ROLE_LABELS[form.role]} جديد: ${form.full_name} (${form.username})`,
      details: { الدور: ROLE_LABELS[form.role], الفروع: branchNames(form.branch_ids) || '—', 'سندات العضوية': form.can_membership ? 'نعم' : 'لا' },
    });
  });
  flash(req, 'success', `تم إنشاء المستخدم ${form.full_name}. سيُطلب منه تغيير كلمة المرور عند أول دخول.`);
  res.redirect('/admin/users');
});

router.get('/admin/users/:id', (req, res) => {
  const user = q.get('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', toInt(req.params.id));
  if (!user) return res.redirect('/admin/users');
  res.render('admin/user-form', userFormData(user));
});

router.post('/admin/users/:id', (req, res) => {
  const user = q.get('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', toInt(req.params.id));
  if (!user) return res.redirect('/admin/users');
  const form = readUserForm(req.body);
  form.username = user.username;
  let error = null;
  if (!form.full_name) error = 'الاسم الكامل مطلوب';
  else if (form.role === 'uploader' && !form.branch_ids.length && form.is_active && !form.can_membership) error = 'اختر فرعاً واحداً على الأقل لهذا المستخدم';
  else if (user.id === req.user.id && (form.role !== 'admin' || !form.is_active)) error = 'لا يمكنك إلغاء صلاحية المشرف أو إيقاف حسابك أنت';
  else if (user.role === 'admin' && (form.role !== 'admin' || !form.is_active)
    && q.get(`SELECT COUNT(*) AS n FROM users WHERE role='admin' AND is_active=1 AND id <> ?`, user.id).n === 0) error = 'يجب أن يبقى مشرف واحد نشط على الأقل';
  if (error) return res.status(400).render('admin/user-form', userFormData(user, { ...form, id: user.id }, error));

  const beforeBranches = userBranches(user.id).map((b) => b.id);
  const before = { full_name: user.full_name, role: ROLE_LABELS[user.role], is_active: user.is_active ? 'نشط' : 'موقوف', branches: branchNames(beforeBranches), membership: user.can_membership ? 'نعم' : 'لا' };
  const after = { full_name: form.full_name, role: ROLE_LABELS[form.role], is_active: form.is_active ? 'نشط' : 'موقوف', branches: branchNames(form.branch_ids), membership: form.can_membership ? 'نعم' : 'لا' };
  const changes = diff(before, after, { full_name: 'الاسم', role: 'الدور', is_active: 'الحالة', branches: 'الفروع', membership: 'سندات اشتراك العضوية' });
  tx(() => {
    q.run('UPDATE users SET full_name = ?, role = ?, is_active = ?, can_membership = ? WHERE id = ?', form.full_name, form.role, form.is_active, form.can_membership, user.id);
    q.run('DELETE FROM user_branches WHERE user_id = ?', user.id);
    for (const b of form.branch_ids) q.run('INSERT INTO user_branches (user_id, branch_id) VALUES (?,?)', user.id, b);
    if (Object.keys(changes).length) {
      audit(req, {
        action: 'user_update', entityType: 'user', entityId: user.id,
        summary: `تعديل المستخدم ${form.full_name} (${user.username}): ${Object.keys(changes).join('، ')}`, details: changes,
      });
    }
  });
  if (!form.is_active || form.role !== user.role || form.can_membership !== (user.can_membership ? 1 : 0)) destroyUserSessions(user.id);
  flash(req, 'success', 'تم حفظ بيانات المستخدم');
  res.redirect('/admin/users');
});

/** ما يرتبط بالمستخدم في النظام (ما رفعه وما سجّله): إن وُجد لا يُحذف نهائياً حتى لا تضيع نسبة الملفات لأصحابها */
function userActivity(id) {
  const n = (sql) => q.get(sql, id).n;
  return n('SELECT COUNT(*) AS n FROM submissions WHERE uploaded_by = ?')
    + n('SELECT COUNT(*) AS n FROM files WHERE uploaded_by = ?')
    + n('SELECT COUNT(*) AS n FROM inventory_counts WHERE submitted_by = ?')
    + n('SELECT COUNT(*) AS n FROM report_files WHERE uploaded_by = ?')
    + n('SELECT COUNT(*) AS n FROM audit_log WHERE user_id = ?');
}

router.post('/admin/users/:id/delete', (req, res) => {
  const user = q.get('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', toInt(req.params.id));
  if (!user) return res.redirect('/admin/users');
  if (user.id === req.user.id) { flash(req, 'error', 'لا يمكنك حذف حسابك أنت'); return res.redirect(`/admin/users/${user.id}`); }
  if (user.role === 'admin' && q.get(`SELECT COUNT(*) AS n FROM users WHERE role='admin' AND is_active=1 AND deleted_at IS NULL AND id <> ?`, user.id).n === 0) {
    flash(req, 'error', 'يجب أن يبقى مشرف واحد نشط على الأقل');
    return res.redirect(`/admin/users/${user.id}`);
  }
  tx(() => {
    q.run('UPDATE users SET deleted_at = ?, deleted_by = ?, is_active = 0 WHERE id = ?', new Date().toISOString(), req.user.id, user.id);
    audit(req, {
      action: 'user_delete', entityType: 'user', entityId: user.id,
      summary: `حذف حساب ${user.full_name} (${user.username}) — ما رفعه يبقى محفوظاً، ويُسترجع الحساب من سلة المحذوفات`,
      details: { الدور: ROLE_LABELS[user.role], الفروع: userBranches(user.id).map((b) => `${b.city_name} / ${b.name}`).join('، ') || '—' },
    });
  });
  destroyUserSessions(user.id);
  flash(req, 'success', `حُذف حساب ${user.full_name}، ولم يعد يستطيع الدخول. ما رفعه باقٍ في النظام، ويمكن استرجاع الحساب من سلة المحذوفات.`);
  res.redirect('/admin/users');
});

router.post('/admin/users/:id/restore', (req, res) => {
  const user = q.get('SELECT * FROM users WHERE id = ? AND deleted_at IS NOT NULL', toInt(req.params.id));
  if (!user) return res.redirect('/admin/trash');
  tx(() => {
    q.run('UPDATE users SET deleted_at = NULL, deleted_by = NULL, is_active = 1 WHERE id = ?', user.id);
    audit(req, { action: 'user_restore', entityType: 'user', entityId: user.id, summary: `استرجاع حساب ${user.full_name} (${user.username}) من سلة المحذوفات` });
  });
  flash(req, 'success', `تم استرجاع حساب ${user.full_name} وتفعيله، بنفس فروعه السابقة.`);
  res.redirect(`/admin/users/${user.id}`);
});

/** حذف نهائي: فقط لحساب محذوف لم يرفع شيئاً ولم يُسجَّل له أي إجراء (مثل حساب أُنشئ بالخطأ) */
router.post('/admin/users/:id/purge', (req, res) => {
  const user = q.get('SELECT * FROM users WHERE id = ? AND deleted_at IS NOT NULL', toInt(req.params.id));
  if (!user) return res.redirect('/admin/trash');
  if (userActivity(user.id) > 0) {
    flash(req, 'error', `لا يمكن حذف حساب ${user.full_name} نهائياً لأن له ملفات أو إجراءات مسجلة في النظام. يبقى محذوفاً ولا يستطيع الدخول.`);
    return res.redirect('/admin/trash');
  }
  try {
    tx(() => {
      // حسابات أنشأها هذا المستخدم أو حذفها: يُزال الربط به فقط
      q.run('UPDATE users SET created_by = NULL WHERE created_by = ?', user.id);
      q.run('UPDATE users SET deleted_by = NULL WHERE deleted_by = ?', user.id);
      q.run('DELETE FROM users WHERE id = ?', user.id);
      audit(req, { action: 'user_purge', entityType: 'user', entityId: user.id, summary: `حذف نهائي لحساب ${user.full_name} (${user.username})` });
    });
  } catch (e) {
    if (!/FOREIGN KEY/i.test(String(e.message))) throw e;
    flash(req, 'error', `لا يمكن حذف حساب ${user.full_name} نهائياً لأنه مرتبط بسجلات في النظام. يبقى محذوفاً ولا يستطيع الدخول.`);
    return res.redirect('/admin/trash');
  }
  flash(req, 'success', `حُذف حساب ${user.full_name} نهائياً.`);
  res.redirect('/admin/trash');
});

router.post('/admin/users/:id/password', (req, res) => {
  const user = q.get('SELECT * FROM users WHERE id = ?', toInt(req.params.id));
  if (!user) return res.redirect('/admin/users');
  const pw = String(req.body.password || '');
  const problem = passwordProblem(pw);
  if (problem) { flash(req, 'error', problem); return res.redirect(`/admin/users/${user.id}`); }
  tx(() => {
    q.run('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?', hashPassword(pw), user.id);
    audit(req, { action: 'user_password_reset', entityType: 'user', entityId: user.id, summary: `إعادة تعيين كلمة مرور ${user.full_name} (${user.username})` });
  });
  destroyUserSessions(user.id, user.id === req.user.id ? req.session.tokenHash : null);
  flash(req, 'success', `تم تعيين كلمة مرور مؤقتة لـ ${user.full_name}. سيُطلب منه تغييرها عند الدخول.`);
  res.redirect(`/admin/users/${user.id}`);
});

// ======================= المدن والفروع والتصنيفات =======================
router.get('/admin/settings', (req, res) => {
  const cities = q.all(`SELECT c.*, (SELECT COUNT(*) FROM branches b WHERE b.city_id = c.id) AS n FROM cities c ORDER BY c.name`);
  const branches = q.all(`
    SELECT b.*, c.name AS city_name,
           (SELECT COUNT(*) FROM submissions s WHERE s.branch_id = b.id AND s.deleted_at IS NULL) AS subs,
           (SELECT COUNT(*) FROM user_branches ub JOIN users u ON u.id = ub.user_id WHERE ub.branch_id = b.id AND u.is_active = 1) AS users
      FROM branches b JOIN cities c ON c.id = b.city_id ORDER BY c.name, b.name`);
  const categories = q.all(`SELECT c.*, (SELECT COUNT(*) FROM submissions s WHERE s.category_id = c.id AND s.deleted_at IS NULL) AS subs FROM categories c ORDER BY sort_order, name`);
  res.render('admin/settings', { title: 'المدن والفروع والتصنيفات', cities, branches, categories });
});

function uniqueError(e) {
  return String(e?.message || '').includes('UNIQUE') ? 'الاسم موجود مسبقاً' : null;
}

function simpleEntity({ table, label, actionPrefix, extra }) {
  return {
    create(req, res) {
      const name = str(req.body.name, 100);
      if (!name) { flash(req, 'error', 'الاسم مطلوب'); return res.redirect('/admin/settings'); }
      try {
        tx(() => {
          const r = extra?.insert ? extra.insert(req, name) : q.run(`INSERT INTO ${table} (name) VALUES (?)`, name);
          audit(req, { action: `${actionPrefix}_create`, entityType: actionPrefix, entityId: Number(r.lastInsertRowid), summary: `إضافة ${label}: ${extra?.describe ? extra.describe(req, name) : name}` });
        });
        flash(req, 'success', `تمت إضافة ${label}: ${name}`);
      } catch (e) {
        const m = uniqueError(e) || (e.userMessage ?? null);
        if (!m) throw e;
        flash(req, 'error', m);
      }
      res.redirect('/admin/settings');
    },
    update(req, res) {
      const id = toInt(req.params.id);
      const row = q.get(`SELECT * FROM ${table} WHERE id = ?`, id);
      if (!row) return res.redirect('/admin/settings');
      const name = str(req.body.name, 100) || row.name;
      const isActive = req.body.is_active ? 1 : 0;
      try {
        tx(() => {
          const changes = extra?.update ? extra.update(req, row, name, isActive) : (() => {
            q.run(`UPDATE ${table} SET name = ?, is_active = ? WHERE id = ?`, name, isActive, id);
            return diff({ name: row.name, s: row.is_active ? 'نشط' : 'موقوف' }, { name, s: isActive ? 'نشط' : 'موقوف' }, { name: 'الاسم', s: 'الحالة' });
          })();
          if (Object.keys(changes).length) {
            audit(req, { action: `${actionPrefix}_update`, entityType: actionPrefix, entityId: id, summary: `تعديل ${label} "${row.name}": ${Object.keys(changes).join('، ')}`, details: changes });
          }
        });
        flash(req, 'success', 'تم الحفظ');
      } catch (e) {
        const m = uniqueError(e);
        if (!m) throw e;
        flash(req, 'error', m);
      }
      res.redirect('/admin/settings');
    },
  };
}

const cityH = simpleEntity({ table: 'cities', label: 'مدينة', actionPrefix: 'city' });
router.post('/admin/cities', cityH.create);
router.post('/admin/cities/:id', cityH.update);

const branchH = simpleEntity({
  table: 'branches', label: 'فرع', actionPrefix: 'branch',
  extra: {
    insert(req, name) {
      const city = q.get('SELECT * FROM cities WHERE id = ?', toInt(req.body.city_id));
      if (!city) { const e = new Error('no city'); e.userMessage = 'اختر المدينة'; throw e; }
      return q.run('INSERT INTO branches (city_id, name, section) VALUES (?, ?, ?)', city.id, name, str(req.body.section, 60).replace(/\s+/g, ' ') || null);
    },
    describe(req, name) {
      return `${q.get('SELECT name FROM cities WHERE id = ?', toInt(req.body.city_id))?.name} / ${name}`;
    },
    update(req, row, name, isActive) {
      const cityId = toInt(req.body.city_id) || row.city_id;
      const cityName = (id) => q.get('SELECT name FROM cities WHERE id = ?', id)?.name;
      if (!cityName(cityId)) return {};
      const section = str(req.body.section, 60).replace(/\s+/g, ' ') || null;
      q.run('UPDATE branches SET name = ?, city_id = ?, is_active = ?, section = ? WHERE id = ?', name, cityId, isActive, section, row.id);
      return diff(
        { name: row.name, city: cityName(row.city_id), sec: row.section || '—', s: row.is_active ? 'نشط' : 'موقوف' },
        { name, city: cityName(cityId), sec: section || '—', s: isActive ? 'نشط' : 'موقوف' },
        { name: 'الاسم', city: 'المدينة', sec: 'القسم', s: 'الحالة' },
      );
    },
  },
});
router.post('/admin/branches', branchH.create);
router.post('/admin/branches/:id', branchH.update);

const catH = simpleEntity({
  table: 'categories', label: 'تصنيف', actionPrefix: 'category',
  extra: {
    insert(_req, name) {
      const max = q.get('SELECT COALESCE(MAX(sort_order),0) AS m FROM categories').m;
      return q.run('INSERT INTO categories (name, sort_order) VALUES (?, ?)', name, max + 1);
    },
    update(req, row, name, isActive) {
      const sort = toInt(req.body.sort_order, row.sort_order);
      q.run('UPDATE categories SET name = ?, is_active = ?, sort_order = ? WHERE id = ?', name, isActive, sort, row.id);
      return diff(
        { name: row.name, s: row.is_active ? 'نشط' : 'موقوف', o: row.sort_order },
        { name, s: isActive ? 'نشط' : 'موقوف', o: sort },
        { name: 'الاسم', s: 'الحالة', o: 'الترتيب' },
      );
    },
  },
});
router.post('/admin/categories', catH.create);
router.post('/admin/categories/:id', catH.update);

