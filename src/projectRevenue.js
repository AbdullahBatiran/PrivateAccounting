// إيرادات المشاريع: المتاجر الإلكترونية (زد، سلة، نمو)، المؤسسات المانحة، ومنصة إحسان، والأفراد.
// كل سطر: مشروع يُكتب يدوياً، المبلغ، التاريخ، وفواتير مرفقة (لغير المتاجر) تغطي مبلغ الدعم.
import { q, tx, db } from './db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS project_donors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS project_revenue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  section TEXT NOT NULL,                -- store | donor | ihsan | person
  store TEXT,                           -- zid | salla | nmw (للمتاجر)
  donor_id INTEGER REFERENCES project_donors(id),
  project TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL DEFAULT 0,
  date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS project_revenue_date ON project_revenue(section, date);
CREATE TABLE IF NOT EXISTS project_revenue_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES project_revenue(id) ON DELETE CASCADE,
  stored TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS project_revenue_files_entry ON project_revenue_files(entry_id);
`);
// اسم المتبرع (لصفحة الأفراد، اختياري)
if (!q.all('PRAGMA table_info(project_revenue)').some((c) => c.name === 'person')) db.exec('ALTER TABLE project_revenue ADD COLUMN person TEXT');

export const STORES = [
  { key: 'zid', label: 'متجر زد' },
  { key: 'salla', label: 'متجر سلة' },
  { key: 'nmw', label: 'متجر نمو' },
];
export const storeOf = (k) => STORES.find((s) => s.key === k) || null;
export const SECTIONS = {
  stores: { key: 'store', label: 'متاجر', files: false },
  donors: { key: 'donor', label: 'مؤسسات مانحة', files: true },
  ihsan: { key: 'ihsan', label: 'منصة إحسان', files: true },
  persons: { key: 'person', label: 'أفراد', files: true },
};

// قائمة المؤسسات المانحة الأولى (من ملف قسم تنمية الموارد المالية المعتمد، الورقة الثانية)
export const DEFAULT_DONORS = [
  'بوابة الجميح الخيرية', 'مؤسسة عبدالعزيز بن عبدالله الجميح الخيرية', 'عبدالله إبراهيم السبيعي الخيرية', 'الحصيني الخيرية',
  'علي الضويان الخيرية', 'مؤسسة عبد اللطيف العيسى الخيرية', 'مؤسسة غيث', 'مؤسسة العضيبي الأهلية',
  'مؤسسة غروس الخيرية "مؤسسة محمد السبيعي"', 'مؤسسة الغويري الخيرية (تفعيل)', 'مؤسسة عبدالمنعم الراشد الإنسانية',
  'مؤسسة عبدالله الراجحي الخيرية', 'موقع أضاحي', 'الوقف الصحي', 'مؤسسة العويضة', 'مؤسسة الحمدان الخيرية',
  'المنصة الرقمية للتبرع العيني (منصة تمور)', 'مؤسسة سليمان الراجحي', 'مؤسسة حياة عبداللطيف الخيرية', 'مؤسسة الماجد الأهلية',
  'مؤسسة الملك خالد', 'مؤسسة الراجحي الإنسانية', 'مؤسسة الأمير طلال الخيرية', 'مؤسسة الشيخ سعد بن زومه الإنسانية',
  'مؤسسة الشيخ محمد الشاوي', 'ناظر الوقفية', 'مؤسسة العجيمي الخيرية', 'منصة مانح المطورة', 'أوقاف العضيبي',
  'مؤسسة سليمان أبانمي الأهلية', 'وقف الملوان', 'مؤسسة سامي علي الجفالي', 'وقف بغلف الظافر', 'مؤسسة علي حسين بن حمران',
];
// تُضاف مرة واحدة فقط (المؤسسة المحذوفة تُخفى ولا تُحذف، فلا تعود القائمة)
if (!q.get('SELECT COUNT(*) AS n FROM project_donors').n) {
  tx(() => DEFAULT_DONORS.forEach((n, i) => q.run('INSERT INTO project_donors (name, sort) VALUES (?, ?)', n, i + 1)));
}

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// ---------- المؤسسات المانحة ----------
export const donors = () => q.all('SELECT * FROM project_donors WHERE active = 1 ORDER BY sort, id');
export const getDonor = (id) => q.get('SELECT * FROM project_donors WHERE id = ? AND active = 1', Number(id) || 0);
export const donorByName = (name) => q.get('SELECT * FROM project_donors WHERE active = 1 AND name = ?', norm(name));
export function addDonor(name) {
  const sort = (q.get('SELECT MAX(sort) AS m FROM project_donors').m || 0) + 1;
  return Number(q.run('INSERT INTO project_donors (name, sort) VALUES (?, ?)', norm(name), sort).lastInsertRowid);
}
export const renameDonor = (id, name) => q.run('UPDATE project_donors SET name = ? WHERE id = ?', norm(name), id);
/** إخفاء المؤسسة (سطورها تبقى محفوظة) */
export const hideDonor = (id) => q.run('UPDATE project_donors SET active = 0 WHERE id = ?', id);
export const donorEntryCount = (id) => q.get('SELECT COUNT(*) AS n FROM project_revenue WHERE donor_id = ?', id).n;

// ---------- الفترة: سنة وربع ----------
export const QUARTERS = [
  { key: '1', label: 'الربع الأول (يناير – مارس)' },
  { key: '2', label: 'الربع الثاني (أبريل – يونيو)' },
  { key: '3', label: 'الربع الثالث (يوليو – سبتمبر)' },
  { key: '4', label: 'الربع الرابع (أكتوبر – ديسمبر)' },
];
/** { from, to } للسنة كاملة أو لربع منها */
export function range(year, quarter) {
  const qn = Number(quarter);
  if (qn >= 1 && qn <= 4) {
    const m1 = (qn - 1) * 3 + 1; const m3 = m1 + 2;
    const last = new Date(Date.UTC(year, m3, 0)).getUTCDate();
    return { from: `${year}-${String(m1).padStart(2, '0')}-01`, to: `${year}-${String(m3).padStart(2, '0')}-${last}` };
  }
  return { from: `${year}-01-01`, to: `${year}-12-31` };
}
export const quarterOf = (date) => Math.floor((Number(String(date).slice(5, 7)) - 1) / 3) + 1;

// ---------- السطور ----------
export const getEntry = (id) => q.get('SELECT * FROM project_revenue WHERE id = ?', Number(id) || 0);
export function addEntry(e) {
  return Number(q.run('INSERT INTO project_revenue (section, store, donor_id, person, project, amount, date) VALUES (?,?,?,?,?,?,?)',
    e.section, e.store || null, e.donor_id || null, norm(e.person) || null, norm(e.project), e.amount, e.date).lastInsertRowid);
}
export const updateEntry = (id, e) => q.run('UPDATE project_revenue SET person = ?, project = ?, amount = ?, date = ? WHERE id = ?', norm(e.person) || null, norm(e.project), e.amount, e.date, id);
/** يحذف السطر ومرفقاته؛ يُرجع أسماء الملفات المخزنة لحذفها */
export function deleteEntry(id) {
  return tx(() => {
    const files = q.all('SELECT stored FROM project_revenue_files WHERE entry_id = ?', id).map((r) => r.stored);
    q.run('DELETE FROM project_revenue_files WHERE entry_id = ?', id);
    q.run('DELETE FROM project_revenue WHERE id = ?', id);
    return files;
  });
}

export const getFile = (id) => q.get('SELECT * FROM project_revenue_files WHERE id = ?', Number(id) || 0);
export const addFile = (entryId, f) => q.run('INSERT INTO project_revenue_files (entry_id, stored, name, mime, size) VALUES (?,?,?,?,?)', entryId, f.storedName, f.originalName, f.mime, f.size || 0);
export const deleteFile = (id) => q.run('DELETE FROM project_revenue_files WHERE id = ?', id);

/** سطور قسم في فترة، مع مرفقاتها */
export function entries(section, { from, to }) {
  const rows = q.all('SELECT * FROM project_revenue WHERE section = ? AND date BETWEEN ? AND ? ORDER BY date, id', section, from, to);
  const files = rows.length
    ? q.all(`SELECT * FROM project_revenue_files WHERE entry_id IN (${rows.map(() => '?').join(',')}) ORDER BY id`, ...rows.map((r) => r.id))
    : [];
  return rows.map((r) => ({ ...r, files: files.filter((f) => f.entry_id === r.id) }));
}

const r2 = (n) => Math.round(n * 100) / 100;
export const sum = (rows) => r2(rows.reduce((s, r) => s + (Number(r.amount) || 0), 0));

/** إجمالي كل قسم في الفترة (لأزرار الصفحات والإجمالي العام) */
export function totals(period) {
  const out = {};
  for (const [tab, s] of Object.entries(SECTIONS)) {
    out[tab] = r2(q.get('SELECT COALESCE(SUM(amount), 0) AS n FROM project_revenue WHERE section = ? AND date BETWEEN ? AND ?', s.key, period.from, period.to).n);
  }
  out.all = r2(Object.values(out).reduce((a, b) => a + b, 0));
  return out;
}
