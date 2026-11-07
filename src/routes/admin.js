import { Router } from 'express';
import fs from 'node:fs';
import { ZipArchive } from 'archiver';
import XLSX from 'xlsx';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, flash, hashPassword, passwordProblem, destroyUserSessions } from '../auth.js';
import { audit, diff, ACTION_LABELS, CHANGE_ACTIONS } from '../audit.js';
import { storedPath, contentDisposition } from '../files.js';
import {
  parseFilters, filterSql, listSubmissions, attachFiles, allBranches, activeBranches, groupByCity,
} from '../queries.js';
import { currentPeriod, fmtPeriod, fmtDateTime, toInt, str, ROLE_LABELS, MONTHS_AR } from '../util.js';

export const router = Router();
router.use('/admin', requireLogin, requireAdmin);

function yearsList() {
  const cur = Number(currentPeriod().slice(0, 4));
  const ys = new Set(q.all(`SELECT DISTINCT substr(period,1,4) AS y FROM submissions`).map((r) => Number(r.y)));
  ys.add(cur);
  return [...ys].filter(Boolean).sort((a, b) => b - a);
}

function uploadersList() {
  return q.all(`SELECT id, full_name, username, role, is_active FROM users ORDER BY role DESC, full_name`);
}

// ======================= لوحة المتابعة =======================
router.get('/admin', (req, res) => {
  const cur = currentPeriod();
  const year = toInt(req.query.year, Number(cur.slice(0, 4)));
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
  res.render('admin/dashboard', {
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

  res.render('admin/browse', {
    title: 'تصفح الملفات', f, rows, total, pages, tree,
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
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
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
  res.render('admin/trash', { title: 'سلة المحذوفات', subs, files, f });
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
      FROM users u ORDER BY u.is_active DESC, u.role, u.full_name`);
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
  else if (form.role === 'uploader' && !form.branch_ids.length) error = 'اختر فرعاً واحداً على الأقل لهذا المستخدم';
  else error = passwordProblem(form.password);
  if (error) return res.status(400).render('admin/user-form', userFormData(null, form, error));

  tx(() => {
    const r = q.run(
      `INSERT INTO users (username, full_name, password_hash, role, is_active, must_change_password, created_by) VALUES (?,?,?,?,?,1,?)`,
      form.username, form.full_name, hashPassword(form.password), form.role, form.is_active, req.user.id,
    );
    const id = Number(r.lastInsertRowid);
    for (const b of form.branch_ids) q.run('INSERT INTO user_branches (user_id, branch_id) VALUES (?,?)', id, b);
    audit(req, {
      action: 'user_create', entityType: 'user', entityId: id,
      summary: `إنشاء ${ROLE_LABELS[form.role]} جديد: ${form.full_name} (${form.username})`,
      details: { الدور: ROLE_LABELS[form.role], الفروع: branchNames(form.branch_ids) || '—' },
    });
  });
  flash(req, 'success', `تم إنشاء المستخدم ${form.full_name}. سيُطلب منه تغيير كلمة المرور عند أول دخول.`);
  res.redirect('/admin/users');
});

router.get('/admin/users/:id', (req, res) => {
  const user = q.get('SELECT * FROM users WHERE id = ?', toInt(req.params.id));
  if (!user) return res.redirect('/admin/users');
  res.render('admin/user-form', userFormData(user));
});

router.post('/admin/users/:id', (req, res) => {
  const user = q.get('SELECT * FROM users WHERE id = ?', toInt(req.params.id));
  if (!user) return res.redirect('/admin/users');
  const form = readUserForm(req.body);
  form.username = user.username;
  let error = null;
  if (!form.full_name) error = 'الاسم الكامل مطلوب';
  else if (form.role === 'uploader' && !form.branch_ids.length && form.is_active) error = 'اختر فرعاً واحداً على الأقل لهذا المستخدم';
  else if (user.id === req.user.id && (form.role !== 'admin' || !form.is_active)) error = 'لا يمكنك إلغاء صلاحية المشرف أو إيقاف حسابك أنت';
  else if (user.role === 'admin' && (form.role !== 'admin' || !form.is_active)
    && q.get(`SELECT COUNT(*) AS n FROM users WHERE role='admin' AND is_active=1 AND id <> ?`, user.id).n === 0) error = 'يجب أن يبقى مشرف واحد نشط على الأقل';
  if (error) return res.status(400).render('admin/user-form', userFormData(user, { ...form, id: user.id }, error));

  const beforeBranches = userBranches(user.id).map((b) => b.id);
  const before = { full_name: user.full_name, role: ROLE_LABELS[user.role], is_active: user.is_active ? 'نشط' : 'موقوف', branches: branchNames(beforeBranches) };
  const after = { full_name: form.full_name, role: ROLE_LABELS[form.role], is_active: form.is_active ? 'نشط' : 'موقوف', branches: branchNames(form.branch_ids) };
  const changes = diff(before, after, { full_name: 'الاسم', role: 'الدور', is_active: 'الحالة', branches: 'الفروع' });
  tx(() => {
    q.run('UPDATE users SET full_name = ?, role = ?, is_active = ? WHERE id = ?', form.full_name, form.role, form.is_active, user.id);
    q.run('DELETE FROM user_branches WHERE user_id = ?', user.id);
    for (const b of form.branch_ids) q.run('INSERT INTO user_branches (user_id, branch_id) VALUES (?,?)', user.id, b);
    if (Object.keys(changes).length) {
      audit(req, {
        action: 'user_update', entityType: 'user', entityId: user.id,
        summary: `تعديل المستخدم ${form.full_name} (${user.username}): ${Object.keys(changes).join('، ')}`, details: changes,
      });
    }
  });
  if (!form.is_active || form.role !== user.role) destroyUserSessions(user.id);
  flash(req, 'success', 'تم حفظ بيانات المستخدم');
  res.redirect('/admin/users');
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
      return q.run('INSERT INTO branches (city_id, name) VALUES (?, ?)', city.id, name);
    },
    describe(req, name) {
      return `${q.get('SELECT name FROM cities WHERE id = ?', toInt(req.body.city_id))?.name} / ${name}`;
    },
    update(req, row, name, isActive) {
      const cityId = toInt(req.body.city_id) || row.city_id;
      const cityName = (id) => q.get('SELECT name FROM cities WHERE id = ?', id)?.name;
      if (!cityName(cityId)) return {};
      q.run('UPDATE branches SET name = ?, city_id = ?, is_active = ? WHERE id = ?', name, cityId, isActive, row.id);
      return diff(
        { name: row.name, city: cityName(row.city_id), s: row.is_active ? 'نشط' : 'موقوف' },
        { name, city: cityName(cityId), s: isActive ? 'نشط' : 'موقوف' },
        { name: 'الاسم', city: 'المدينة', s: 'الحالة' },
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

