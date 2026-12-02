import { q } from './db.js';
import { toInt, str, isValidPeriod } from './util.js';
import { isOrderBranch } from './expenses.js';

/** الفروع النشطة مع مدنها، مرتبة */
export function activeBranches() {
  return q.all(`
    SELECT b.id, b.name, b.section, b.city_id, c.name AS city_name
      FROM branches b JOIN cities c ON c.id = b.city_id
     WHERE b.is_active = 1 AND c.is_active = 1
     ORDER BY c.name, b.section IS NOT NULL, b.section, b.name`);
}

export function allBranches() {
  return q.all(`
    SELECT b.id, b.name, b.section, b.city_id, b.is_active, c.name AS city_name, c.is_active AS city_active
      FROM branches b JOIN cities c ON c.id = b.city_id
     ORDER BY c.name, b.section IS NOT NULL, b.section, b.name`);
}

/** الفروع المسموح للمستخدم الرفع إليها (مجلد أوامر الصرف: للموظفة التي يربطها المشرف به فقط) */
export function branchesForUser(user) {
  if (user.isAdmin) return activeBranches();
  return q.all(`
    SELECT b.id, b.name, b.section, b.city_id, c.name AS city_name
      FROM user_branches ub
      JOIN branches b ON b.id = ub.branch_id
      JOIN cities c ON c.id = b.city_id
     WHERE ub.user_id = ? AND b.is_active = 1 AND c.is_active = 1
     ORDER BY c.name, b.section IS NOT NULL, b.section, b.name`, user.id);
}

export function activeCategories() {
  return q.all('SELECT id, name FROM categories WHERE is_active = 1 ORDER BY sort_order, name');
}

export function groupByCity(branches) {
  const map = new Map();
  for (const b of branches) {
    if (!map.has(b.city_id)) map.set(b.city_id, { id: b.city_id, name: b.city_name, branches: [] });
    map.get(b.city_id).branches.push(b);
  }
  return [...map.values()];
}

/** يقرأ فلاتر التصفح من الرابط */
export function parseFilters(query) {
  const f = {
    city: toInt(query.city),
    branch: toInt(query.branch),
    year: toInt(query.year),
    month: toInt(query.month),
    category: toInt(query.category),
    uploader: toInt(query.uploader),
    kind: ['image', 'pdf', 'excel', 'csv'].includes(query.kind) ? query.kind : '',
    q: str(query.q, 100),
    sort: ['period_desc', 'period_asc', 'created_desc', 'created_asc', 'branch'].includes(query.sort) ? query.sort : 'period_desc',
    page: Math.max(1, toInt(query.page, 1)),
  };
  if (f.month && (f.month < 1 || f.month > 12)) f.month = null;
  if (f.year && (f.year < 2000 || f.year > 2100)) f.year = null;
  return f;
}

/** يحوّل الفلاتر إلى شرط SQL على جدول الإرسالات s والفروع b */
export function filterSql(f, { deleted = false } = {}) {
  const where = [deleted ? 's.deleted_at IS NOT NULL' : 's.deleted_at IS NULL'];
  const params = [];
  if (f.city) { where.push('b.city_id = ?'); params.push(f.city); }
  if (f.branch) { where.push('s.branch_id = ?'); params.push(f.branch); }
  if (f.year && f.month) {
    where.push('s.period = ?'); params.push(`${f.year}-${String(f.month).padStart(2, '0')}`);
  } else if (f.year) {
    where.push('s.period LIKE ?'); params.push(`${f.year}-%`);
  } else if (f.month) {
    where.push('substr(s.period, 6, 2) = ?'); params.push(String(f.month).padStart(2, '0'));
  }
  if (f.category) { where.push('s.category_id = ?'); params.push(f.category); }
  if (f.uploader) { where.push('s.uploaded_by = ?'); params.push(f.uploader); }
  if (f.excludeCity) { where.push('b.city_id <> ?'); params.push(f.excludeCity); }
  if (f.kind) {
    where.push(`EXISTS (SELECT 1 FROM files fk WHERE fk.submission_id = s.id AND fk.status = 'active' AND fk.kind = ?)`);
    params.push(f.kind);
  }
  if (f.q) {
    const like = `%${f.q.replace(/[%_\\]/g, (m) => '\\' + m)}%`;
    where.push(`(s.notes LIKE ? ESCAPE '\\' OR CAST(s.id AS TEXT) = ? OR EXISTS (
      SELECT 1 FROM files fq WHERE fq.submission_id = s.id AND fq.status = 'active' AND fq.original_name LIKE ? ESCAPE '\\'))`);
    params.push(like, f.q.replace(/^#/, ''), like);
  }
  return { where: where.join(' AND '), params };
}

const ORDER = {
  period_desc: 's.period DESC, s.created_at DESC',
  period_asc: 's.period ASC, s.created_at ASC',
  created_desc: 's.created_at DESC',
  created_asc: 's.created_at ASC',
  branch: 'c.name, b.name, s.period DESC, s.created_at DESC',
};

const SUB_SELECT = `
  SELECT s.*, b.name AS branch_name, c.name AS city_name, c.id AS city_id,
         cat.name AS category_name, u.full_name AS uploader_name, u.username AS uploader_username,
         ub.full_name AS updated_by_name, ud.full_name AS deleted_by_name
    FROM submissions s
    JOIN branches b ON b.id = s.branch_id
    JOIN cities c ON c.id = b.city_id
    LEFT JOIN categories cat ON cat.id = s.category_id
    JOIN users u ON u.id = s.uploaded_by
    LEFT JOIN users ub ON ub.id = s.updated_by
    LEFT JOIN users ud ON ud.id = s.deleted_by`;

/** قائمة الإرسالات مع ملفاتها (مع ترقيم الصفحات) */
export function listSubmissions(f, { perPage = 30, deleted = false, limit = null } = {}) {
  const { where, params } = filterSql(f, { deleted });
  const total = q.get(
    `SELECT COUNT(*) AS n FROM submissions s JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id WHERE ${where}`,
    ...params,
  ).n;
  const lim = limit ?? perPage;
  const offset = limit ? 0 : (f.page - 1) * perPage;
  const rows = q.all(
    `${SUB_SELECT} WHERE ${where} ORDER BY ${deleted ? 's.deleted_at DESC' : ORDER[f.sort] || ORDER.period_desc} LIMIT ? OFFSET ?`,
    ...params, lim, offset,
  );
  attachFiles(rows);
  return { rows, total, pages: Math.max(1, Math.ceil(total / perPage)) };
}

export function attachFiles(rows, status = 'active') {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const files = q.all(
    `SELECT * FROM files WHERE status = ? AND submission_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
    status, ...ids,
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  rows.forEach((r) => { r.files = []; });
  for (const file of files) byId.get(file.submission_id)?.files.push(file);
  return rows;
}

export function getSubmission(id) {
  const row = q.get(`${SUB_SELECT} WHERE s.id = ?`, id);
  if (!row) return null;
  row.files = q.all(
    `SELECT f.*, u.full_name AS uploader_name FROM files f JOIN users u ON u.id = f.uploaded_by
      WHERE f.submission_id = ? AND f.status = 'active' ORDER BY f.id`, id,
  );
  row.oldFiles = q.all(
    `SELECT f.*, u.full_name AS uploader_name, d.full_name AS deleted_by_name
       FROM files f JOIN users u ON u.id = f.uploaded_by LEFT JOIN users d ON d.id = f.deleted_by
      WHERE f.submission_id = ? AND f.status <> 'active' ORDER BY f.id DESC`, id,
  );
  return row;
}

export function getFile(id) {
  return q.get(
    `SELECT f.*, s.uploaded_by AS submission_owner, s.deleted_at AS submission_deleted_at, s.branch_id, s.period
       FROM files f JOIN submissions s ON s.id = f.submission_id WHERE f.id = ?`, id,
  );
}

/** هل يحق للمستخدم رؤية الملف؟ المشرف: كل شيء. غيره: ملفاته النشطة فقط */
export function canViewFile(user, file) {
  if (!file) return false;
  if (user.isAdmin) return true;
  if (isOrderBranch(file.branch_id)) return false; // أوامر الصرف: الاطلاع للمشرفين فقط
  return file.submission_owner === user.id && !file.submission_deleted_at && file.status === 'active';
}

export function canViewSubmission(user, sub) {
  if (!sub) return false;
  if (user.isAdmin) return true;
  if (isOrderBranch(sub.branch_id)) return false; // أوامر الصرف: الاطلاع للمشرفين فقط
  return sub.uploaded_by === user.id && !sub.deleted_at;
}

export function periodFromParts(year, month) {
  const p = `${toInt(year)}-${String(toInt(month)).padStart(2, '0')}`;
  return isValidPeriod(p) ? p : null;
}

export function duplicatesFor(files) {
  const out = {};
  for (const file of files) {
    const dups = q.all(
      `SELECT f.id, f.submission_id, f.original_name FROM files f JOIN submissions s ON s.id = f.submission_id
        WHERE f.sha256 = ? AND f.id <> ? AND f.status = 'active' AND s.deleted_at IS NULL LIMIT 5`,
      file.sha256, file.id,
    );
    if (dups.length) out[file.id] = dups;
  }
  return out;
}
