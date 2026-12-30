import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(config.uploadDir, { recursive: true });
fs.mkdirSync(config.tmpDir, { recursive: true });

export const db = new DatabaseSync(config.dbFile);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
`);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','uploader')),
  is_active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_by INTEGER REFERENCES users(id),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS cities (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS branches (
  id INTEGER PRIMARY KEY,
  city_id INTEGER NOT NULL REFERENCES cities(id),
  name TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (city_id, name)
);

CREATE TABLE IF NOT EXISTS user_branches (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  branch_id INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, branch_id)
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1
);

-- كل عملية رفع = "إرسال" يحتوي ملفاً أو أكثر مع بياناته
CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  period TEXT NOT NULL,                -- YYYY-MM الفترة المحاسبية
  category_id INTEGER REFERENCES categories(id),
  amount REAL,
  notes TEXT,
  uploaded_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT,
  updated_by INTEGER REFERENCES users(id),
  deleted_at TEXT,
  deleted_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_sub_branch_period ON submissions(branch_id, period);
CREATE INDEX IF NOT EXISTS idx_sub_uploader ON submissions(uploaded_by);
CREATE INDEX IF NOT EXISTS idx_sub_period ON submissions(period);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  submission_id INTEGER NOT NULL REFERENCES submissions(id),
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,                  -- image | pdf | excel | csv
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  uploaded_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','replaced','deleted')),
  replaced_by INTEGER REFERENCES files(id),
  deleted_at TEXT,
  deleted_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_files_sub ON files(submission_id);
CREATE INDEX IF NOT EXISTS idx_files_sha ON files(sha256);

-- سجل التغييرات: للإضافة فقط، لا يوجد أي مسار في التطبيق يعدّله أو يحذفه
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  user_id INTEGER REFERENCES users(id),
  username TEXT,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id INTEGER,
  submission_id INTEGER,
  summary TEXT NOT NULL,
  details TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
CREATE INDEX IF NOT EXISTS idx_audit_sub ON audit_log(submission_id);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id);

CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  flash TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- ======================= جرد المخزون =======================
-- جرد شهري واحد لكل مدينة (دار). بعد الإرسال لا يمكن تعديله؛ المشرف فقط يستطيع "إعادة فتحه"
-- (يُعلَّم كملغى ويبقى محفوظاً) لتعيد الدار إدخاله.
CREATE TABLE IF NOT EXISTS inventory_counts (
  id INTEGER PRIMARY KEY,
  city_id INTEGER NOT NULL REFERENCES cities(id),
  period TEXT NOT NULL,                -- YYYY-MM
  count_date TEXT NOT NULL,            -- YYYY-MM-DD تاريخ الجرد
  employee_name TEXT NOT NULL,
  cases_count INTEGER,                 -- عدد الحالات في الشهر (اختياري)
  notes TEXT,
  submitted_by INTEGER NOT NULL REFERENCES users(id),
  submitted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reopened_at TEXT,
  reopened_by INTEGER REFERENCES users(id),
  reopen_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inv_city_period ON inventory_counts(city_id, period) WHERE reopened_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_inv_period ON inventory_counts(period);

CREATE TABLE IF NOT EXISTS inventory_lines (
  id INTEGER PRIMARY KEY,
  count_id INTEGER NOT NULL REFERENCES inventory_counts(id),
  sort INTEGER NOT NULL,
  grp TEXT,                            -- المجموعة (معلبات، ألبان، ...) اختياري
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  opening REAL NOT NULL,               -- الموجودة بداية الشهر
  purchased REAL NOT NULL,             -- المشتراة خلال الشهر
  used REAL NOT NULL,                  -- المستخدمة خلال الشهر
  remaining REAL NOT NULL,             -- المتبقية نهاية الشهر (بالعد الفعلي)
  notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_inv_lines_count ON inventory_lines(count_id);

-- الجرد بعد إرساله لا يتغير: يُمنع تعديل/حذف السطور، ويُمنع تعديل الجرد إلا تسجيل إعادة فتحه مرة واحدة
CREATE TRIGGER IF NOT EXISTS inv_lines_no_update BEFORE UPDATE ON inventory_lines
BEGIN SELECT RAISE(ABORT, 'inventory lines are locked'); END;
CREATE TRIGGER IF NOT EXISTS inv_lines_no_delete BEFORE DELETE ON inventory_lines
BEGIN SELECT RAISE(ABORT, 'inventory lines are locked'); END;
CREATE TRIGGER IF NOT EXISTS inv_counts_no_delete BEFORE DELETE ON inventory_counts
BEGIN SELECT RAISE(ABORT, 'inventory counts are locked'); END;
CREATE TRIGGER IF NOT EXISTS inv_counts_locked BEFORE UPDATE ON inventory_counts
WHEN OLD.reopened_at IS NOT NULL
  OR NEW.city_id IS NOT OLD.city_id OR NEW.period IS NOT OLD.period OR NEW.count_date IS NOT OLD.count_date
  OR NEW.employee_name IS NOT OLD.employee_name OR NEW.cases_count IS NOT OLD.cases_count
  OR NEW.notes IS NOT OLD.notes OR NEW.submitted_by IS NOT OLD.submitted_by OR NEW.submitted_at IS NOT OLD.submitted_at
BEGIN SELECT RAISE(ABORT, 'inventory counts are locked'); END;

-- قائمة الأصناف الابتدائية لكل دار (تُستخدم لأول جرد؛ بعدها يُبنى كل شهر على جرد الشهر السابق)
CREATE TABLE IF NOT EXISTS inventory_templates (
  id INTEGER PRIMARY KEY,
  city_id INTEGER NOT NULL REFERENCES cities(id),
  sort INTEGER NOT NULL,
  grp TEXT,
  name TEXT NOT NULL,
  unit TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inv_tpl_city ON inventory_templates(city_id);

-- ======================= التقرير المالي =======================
-- كل سطر في التقرير = صرف واحد يربط الفاتورة (ملف مرفوع من دار) بأمر الصرف (ملف مرفوع في مجلد أوامر الصرف).
-- بيانات الصرف نفسها (السبب، الجهة، المبلغ، التاريخ) محفوظة في الإرسالات، فأي تعديل من المشرف يظهر في التقرير مباشرة.
CREATE TABLE IF NOT EXISTS expense_entries (
  id INTEGER PRIMARY KEY,
  invoice_submission_id INTEGER UNIQUE REFERENCES submissions(id),
  order_submission_id INTEGER UNIQUE REFERENCES submissions(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;

db.exec(SCHEMA);

// حذف حساب مستخدم: يختفي من القوائم ولا يدخل، ويبقى ما رفعه وسجله، ويُسترجع من سلة المحذوفات
{
  const cols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
  if (!cols.has('deleted_at')) db.exec('ALTER TABLE users ADD COLUMN deleted_at TEXT');
  if (!cols.has('deleted_by')) db.exec('ALTER TABLE users ADD COLUMN deleted_by INTEGER');
  // صلاحية إصدار سندات اشتراك العضوية (لموظفة غير مشرفة)
  if (!cols.has('can_membership')) db.exec('ALTER TABLE users ADD COLUMN can_membership INTEGER NOT NULL DEFAULT 0');
  // صلاحية صفحة «إيرادات المشاريع» لمستخدم غير مشرف (مثل حساب تنمية الموارد)
  if (!cols.has('can_project_revenue')) db.exec('ALTER TABLE users ADD COLUMN can_project_revenue INTEGER NOT NULL DEFAULT 0');
}

// كيف أُغلق الجرد: reopen (أُعيد فتحه للدار) / edit (عدّله المشرف بنسخة جديدة) / delete (حذفه المشرف، ويُسترجع من السلة)
if (!db.prepare('PRAGMA table_info(inventory_counts)').all().some((c) => c.name === 'closed_kind')) {
  db.exec('ALTER TABLE inventory_counts ADD COLUMN closed_kind TEXT');
}
// القفل: الجرد المرسل لا تتغير بياناته أبداً، والجرد المغلق لا يتغير منه إلا "كيف أُغلق" (للاسترجاع من السلة)
db.exec(`
DROP TRIGGER IF EXISTS inv_counts_locked;
CREATE TRIGGER inv_counts_locked BEFORE UPDATE ON inventory_counts
WHEN (OLD.reopened_at IS NOT NULL AND (NEW.reopened_at IS NOT OLD.reopened_at OR NEW.reopened_by IS NOT OLD.reopened_by OR NEW.reopen_reason IS NOT OLD.reopen_reason))
  OR NEW.city_id IS NOT OLD.city_id OR NEW.period IS NOT OLD.period OR NEW.count_date IS NOT OLD.count_date
  OR NEW.employee_name IS NOT OLD.employee_name OR NEW.cases_count IS NOT OLD.cases_count
  OR NEW.notes IS NOT OLD.notes OR NEW.submitted_by IS NOT OLD.submitted_by OR NEW.submitted_at IS NOT OLD.submitted_at
BEGIN SELECT RAISE(ABORT, 'inventory counts are locked'); END;
`);

// الأعمدة اليدوية في التقرير المالي (يدخلها المشرف) + حالة التقييد في برنامج قيود
{
  const cols = new Set(db.prepare('PRAGMA table_info(expense_entries)').all().map((c) => c.name));
  for (const [name, type] of [
    ['bank', 'TEXT'], ['receipt', 'TEXT'], ['notes', 'TEXT'], ['posted_at', 'TEXT'], ['posted_by', 'INTEGER'], ['posted_ref', 'TEXT'], ['updated_at', 'TEXT'],
    // سطر يدوي يضيفه المشرف (بدون ملفات مرفوعة)، وقيم يكتبها المشرف بدل القيم التلقائية في أي عمود
    ['manual', 'INTEGER NOT NULL DEFAULT 0'], ['created_by', 'INTEGER'], ['deleted_at', 'TEXT'], ['deleted_by', 'INTEGER'],
    ['m_type', 'TEXT'], ['m_name', 'TEXT'], ['m_amount', 'REAL'], ['m_date', 'TEXT'], ['m_month', 'TEXT'], ['m_city', 'TEXT'],
    // رقم القيد في برنامج قيود إذا أُرسل من النظام (وليس تقييداً يدوياً)
    ['qoyod_entry_id', 'INTEGER'],
  ]) {
    if (!cols.has(name)) db.exec(`ALTER TABLE expense_entries ADD COLUMN ${name} ${type}`);
  }
}
db.exec(`
-- محاولات إرسال القيود إلى قيود: تُسجل قبل الإرسال حتى لا يتكرر القيد عند انقطاع الاتصال أو إعادة المحاولة
CREATE TABLE IF NOT EXISTS qoyod_post_attempts (
  id INTEGER PRIMARY KEY,
  expense_id INTEGER NOT NULL,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  total REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','created','unknown','failed','done')),
  qoyod_entry_id INTEGER,
  reference TEXT,
  error TEXT,
  user_id INTEGER,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_qoyod_attempts_exp ON qoyod_post_attempts(expense_id, status);
-- قيد إهلاك السنة المرسل إلى قيود: قيد واحد لكل سنة، والمحاولة تُسجل قبل الإرسال (لا يتكرر القيد عند انقطاع الاتصال)
CREATE TABLE IF NOT EXISTS qoyod_dep_entries (
  id INTEGER PRIMARY KEY,
  year INTEGER NOT NULL,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  total REAL NOT NULL,
  lines TEXT NOT NULL,             -- JSON: [{ key, name, sys, posted, amount, expense, accum }]
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','created','unknown','failed','done','deleted')),
  qoyod_entry_id INTEGER,
  reference TEXT,
  error TEXT,
  user_id INTEGER,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS qoyod_dep_one_per_year ON qoyod_dep_entries(year) WHERE status IN ('pending','created','unknown','done');
`);
// القيود التي قُسم عليها قيد السنة (حد قيود 100 سطر للقيد): JSON
if (!db.prepare('PRAGMA table_info(qoyod_dep_entries)').all().some((c) => c.name === 'parts')) db.exec('ALTER TABLE qoyod_dep_entries ADD COLUMN parts TEXT');
db.exec(`
-- الإيرادات (إدخال يدوي من المشرف)
CREATE TABLE IF NOT EXISTS revenues (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  amount REAL,
  date TEXT,
  bank TEXT,
  receipt TEXT,
  status TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT,
  deleted_at TEXT
);
-- تنسيق خلايا التقرير المالي (غامق، لون الخط، التظليل…): سطر لكل خلية منسّقة، fmt = JSON
CREATE TABLE IF NOT EXISTS report_formats (
  entity TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  col TEXT NOT NULL,
  fmt TEXT NOT NULL,
  PRIMARY KEY (entity, entity_id, col)
) WITHOUT ROWID;
-- حذف السطر نهائياً يحذف تنسيقه، فلا ينتقل إلى سطر جديد يأخذ نفس الرقم
CREATE TRIGGER IF NOT EXISTS report_formats_revenue AFTER DELETE ON revenues
BEGIN DELETE FROM report_formats WHERE entity = 'revenue' AND entity_id = OLD.id; END;
CREATE TRIGGER IF NOT EXISTS report_formats_expense AFTER DELETE ON expense_entries
BEGIN DELETE FROM report_formats WHERE entity = 'expense' AND entity_id = OLD.id; END;
-- الخدمات التطوعية (إدخال يدوي من المشرف)
CREATE TABLE IF NOT EXISTS volunteer_services (
  id INTEGER PRIMARY KEY,
  volunteer TEXT NOT NULL DEFAULT '',
  national_id TEXT,
  financial_return REAL,
  hours REAL,
  date TEXT,
  department TEXT,
  status TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT,
  deleted_at TEXT
);
-- مرفقات التقرير المالي: إيصالات ومرفقات إضافية للمصروفات، وإيصالات الإيرادات، وعقود ومحاضر التسعير للتطوع
CREATE TABLE IF NOT EXISTS report_files (
  id INTEGER PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('expense','revenue','volunteer')),
  entity_id INTEGER NOT NULL,
  field TEXT NOT NULL,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  uploaded_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT,
  deleted_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_report_files_entity ON report_files(entity_type, entity_id);

-- ======================= تقارير الحالات الشهرية =======================
-- ملف "بيان الدور" المرفوع لكل شهر (آخر رفع غير محذوف هو المعتمد)
CREATE TABLE IF NOT EXISTS case_uploads (
  id INTEGER PRIMARY KEY,
  period TEXT NOT NULL,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  uploaded_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_case_uploads_period ON case_uploads(period);
-- تصحيحات المشرفة وردودها على تنبيهات الحالات (تبقى للأشهر القادمة).
-- case_key = الورقة|الاسم|رقم البلاغ. category: child/adult. sN_in/sN_out: تاريخا الإقامة N بعد التصحيح، sN_skip: لا تُحسب
CREATE TABLE IF NOT EXISTS case_fixes (
  case_key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sheet TEXT NOT NULL,
  report_no TEXT,
  category TEXT CHECK (category IN ('child','adult')),
  s1_in TEXT, s1_out TEXT, s1_skip INTEGER,
  s2_in TEXT, s2_out TEXT, s2_skip INTEGER,
  note TEXT,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- تصنيف المشرفة لسطر في المحتوى المحلي (سلعة/خدمة، محلي/أجنبي)؛ key = مصدر السطر
CREATE TABLE IF NOT EXISTS local_content_overrides (
  key TEXT PRIMARY KEY,
  goods_service TEXT CHECK (goods_service IN ('Goods','Service')),
  local_foreign TEXT CHECK (local_foreign IN ('Local','Foreign')),
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT
);

-- المحتوى المحلي: بنود تضيفها المشرفة يدوياً (لا تدخل التقرير المالي)
CREATE TABLE IF NOT EXISTS local_content_manual (
  id INTEGER PRIMARY KEY,
  sheet TEXT NOT NULL,
  supplier TEXT NOT NULL,
  national_id TEXT,
  date TEXT NOT NULL,
  gross REAL NOT NULL,
  amount REAL NOT NULL,
  extra TEXT,
  notes TEXT,
  goods_service TEXT NOT NULL DEFAULT 'Goods' CHECK (goods_service IN ('Goods','Service')),
  local_foreign TEXT NOT NULL DEFAULT 'Local' CHECK (local_foreign IN ('Local','Foreign')),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT,
  deleted_at TEXT
);

-- ورقة دعم الايواء (تحليل اليوميات): بيانات كل موظف/ة، والمبالغ المكتوبة يدوياً (الفارغ = من التقرير المالي)
CREATE TABLE IF NOT EXISTS local_content_shelter (
  id INTEGER PRIMARY KEY,
  year INTEGER NOT NULL,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  national_id TEXT,
  nationality TEXT,
  saudi TEXT,
  gender TEXT,
  m1 REAL,
  m2 REAL,
  m3 REAL,
  m4 REAL,
  m5 REAL,
  m6 REAL,
  m7 REAL,
  m8 REAL,
  m9 REAL,
  m10 REAL,
  m11 REAL,
  m12 REAL,
  eos REAL,
  leaves REAL,
  tickets REAL,
  other REAL,
  merged_into TEXT,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (year, key)
);

-- ======================= الموازنة التقديرية =======================
-- بنود الموازنة السنوية: إيرادات الجمعية حسب المصدر، ومصروفات كل برنامج/قسم (مدينة) حسب البند
CREATE TABLE IF NOT EXISTS budget_lines (
  id INTEGER PRIMARY KEY,
  year INTEGER NOT NULL,
  section TEXT NOT NULL CHECK (section IN ('revenue','expense')),
  city_id INTEGER REFERENCES cities(id),
  category TEXT NOT NULL DEFAULT '',
  item TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_budget_year ON budget_lines(year);

-- ======================= قراءة الفواتير بالذكاء الاصطناعي =======================
-- قراءة لكل ملف مرفوع (فواتير العهد والمشتريات). items_json: الفواتير ومحاضر الصرف المستخرجة
CREATE TABLE IF NOT EXISTS invoice_reads (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id),
  submission_id INTEGER NOT NULL REFERENCES submissions(id),
  status TEXT NOT NULL CHECK (status IN ('queued','running','done','error')),
  error TEXT,
  items_json TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  requested_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at TEXT,
  finished_at TEXT,
  edited_at TEXT,
  edited_by INTEGER REFERENCES users(id),
  nontax_ack_at TEXT,
  nontax_ack_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_invoice_reads_file ON invoice_reads(file_id);
CREATE INDEX IF NOT EXISTS idx_invoice_reads_sub ON invoice_reads(submission_id);
-- تعديلات المشرفة وملاحظاتها على مستخلص منطقة في شهر معيّن (الفارغ = القيمة المحسوبة)
CREATE TABLE IF NOT EXISTS case_extracts (
  period TEXT NOT NULL,
  region_key TEXT NOT NULL,
  adult INTEGER,
  child INTEGER,
  report_no INTEGER,
  report_date TEXT,            -- YYYY-MM-DD
  ind1 TEXT,                   -- مؤشر: بقاء الحالات لفترة تتجاوز الأسبوعين (يوم)
  ind2 TEXT,                   -- مؤشر: تأخر المتعاقد (يوم)
  note TEXT,                   -- ملاحظات تُطبع في المستخلص
  internal_note TEXT,          -- ملاحظة داخلية لا تُطبع
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (period, region_key)
);
-- المستخلصات الموقعة من رؤساء الفرق المشرفة (لكل منطقة في كل شهر): بعدها يُعتمد إيراد المنطقة
CREATE TABLE IF NOT EXISTS case_signed (
  id INTEGER PRIMARY KEY,
  period TEXT NOT NULL,
  region_key TEXT NOT NULL,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  uploaded_by INTEGER REFERENCES users(id),
  uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT
);
-- سطور مصروفات الدور المقروءة من قيود (قراءة فقط) لقائمة الدخل: سطر قيد عليه مشروع الدار وحسابه من المصروفات
CREATE TABLE IF NOT EXISTS qoyod_lines (
  entry_id INTEGER NOT NULL,
  side TEXT NOT NULL,              -- D مدين (+) / C دائن (−)
  idx INTEGER NOT NULL,
  date TEXT NOT NULL,
  project_id INTEGER,
  project_name TEXT,
  account_id INTEGER,
  account_code TEXT,
  account_name TEXT,
  amount REAL NOT NULL,
  category TEXT NOT NULL,
  note TEXT,
  PRIMARY KEY (entry_id, side, idx)
);
CREATE INDEX IF NOT EXISTS qoyod_lines_date ON qoyod_lines (date);
-- ======================= صفحة "بيان" =======================
-- سجل الموظفات (مفتاحه رقم الهوية) لبيان الرواتب والمسير وملف البنك وبيان التأمينات
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY,
  national_id TEXT NOT NULL UNIQUE,
  name_ar TEXT,                    -- الاسم كما في بيان الرواتب
  name_en TEXT,                    -- الاسم بالإنجليزي (ملف البنك)
  gosi_name TEXT,                  -- الاسم كما في التأمينات
  job TEXT,
  section TEXT,                    -- admin / hq_cases / activity / shelter_cases / shelter
  city TEXT,
  payroll_sheet TEXT,              -- الجمعية / الدور (ورقة المسير)
  basic REAL, housing REAL, transport REAL, nature REAL, part_deduct REAL,
  ins_rate REAL,                   -- نسبة حصة الموظفة في التأمينات (0.09 أو 0.10)
  iban TEXT, bank_code TEXT,       -- ALBI / NCBK / RJHI / SABB
  sort INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  start_date TEXT, end_date TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT
);
-- تعديل قسم/مدينة موظفة لشهر محدد (موظفة تتنقل بين الأقسام أو الدور)
CREATE TABLE IF NOT EXISTS employee_month (
  national_id TEXT NOT NULL,
  period TEXT NOT NULL,
  section TEXT, city TEXT, note TEXT,
  PRIMARY KEY (national_id, period)
);
-- الملفات المُنشأة في صفحة "بيان" قبل حفظها في سطح المكتب (للمعاينة والتنزيل)
CREATE TABLE IF NOT EXISTS statement_outputs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL, period TEXT NOT NULL, name TEXT NOT NULL, stored TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- الملفات التي حفظها النظام في مجلد الشهر على سطح المكتب (لإزالة ما لم يعد مطلوباً منها فقط)
CREATE TABLE IF NOT EXISTS desktop_files (
  path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  period TEXT NOT NULL,
  saved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- نموذج مستخلص Word لكل منطقة، ورقم التقرير والشهر المكتوبان فيه
CREATE TABLE IF NOT EXISTS case_templates (
  region_key TEXT PRIMARY KEY,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  report_no INTEGER,
  period TEXT,
  uploaded_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

// الخدمة التطوعية المرفوعة من صفحة الرفع: رقم الإرسال
// قسم داخل المدينة يجمع بعض فروعها في صفحة الرفع (مثل "الأنشطة" تحت المقر الرئيسي)
{
  const cols = new Set(db.prepare('PRAGMA table_info(branches)').all().map((c) => c.name));
  if (!cols.has('section')) db.exec('ALTER TABLE branches ADD COLUMN section TEXT');
}
// التقرير المالي: المصروف أصل (لا يدخل المحتوى المحلي، ويُجرد سنوياً في صفحة الأصول)
{
  const cols = new Set(db.prepare('PRAGMA table_info(expense_entries)').all().map((c) => c.name));
  if (!cols.has('is_asset')) db.exec('ALTER TABLE expense_entries ADD COLUMN is_asset INTEGER NOT NULL DEFAULT 0');
  // لا يحتاج فاتورة: NULL = تلقائي (يوميات دعم الإيواء)، 1 = لا يحتاج، 0 = يحتاج فاتورة
  if (!cols.has('no_invoice')) db.exec('ALTER TABLE expense_entries ADD COLUMN no_invoice INTEGER');
}
db.exec(`CREATE TABLE IF NOT EXISTS asset_counts (
  entry_id INTEGER NOT NULL REFERENCES expense_entries(id),
  year INTEGER NOT NULL,
  status TEXT NOT NULL,            -- موجود / يحتاج صيانة / تالف / مفقود / مستبعد
  location TEXT,
  qty REAL,
  notes TEXT,
  counted_by INTEGER REFERENCES users(id),
  counted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (entry_id, year)
)`);
// الموازنة: برامج وأنشطة المقر الرئيسي (كل برنامج أو نشاط سطر مستقل)
{
  const cols = new Set(db.prepare('PRAGMA table_info(budget_lines)').all().map((c) => c.name));
  if (!cols.has('sub')) db.exec('ALTER TABLE budget_lines ADD COLUMN sub TEXT');
  if (!cols.has('sub_kind')) db.exec('ALTER TABLE budget_lines ADD COLUMN sub_kind TEXT');
}
// اسم رئيس الفريق المشرف لكل منطقة (يحل محل المكتوب في نموذج المستخلص)
{
  const cols = new Set(db.prepare('PRAGMA table_info(case_templates)').all().map((c) => c.name));
  if (!cols.has('supervisor')) db.exec('ALTER TABLE case_templates ADD COLUMN supervisor TEXT');
  // من أي شهر يبدأ الاسم (الأشهر قبله تبقى باسم النموذج)
  if (!cols.has('supervisor_from')) db.exec('ALTER TABLE case_templates ADD COLUMN supervisor_from TEXT');
}
// حالة بلغت 18 أثناء الإقامة: طفل قبل هذا التاريخ وبالغ ابتداءً منه
{
  const cols = new Set(db.prepare('PRAGMA table_info(case_fixes)').all().map((c) => c.name));
  if (!cols.has('adult_from')) db.exec('ALTER TABLE case_fixes ADD COLUMN adult_from TEXT');
}
{
  const cols = new Set(db.prepare('PRAGMA table_info(volunteer_services)').all().map((c) => c.name));
  if (!cols.has('submission_id')) db.exec('ALTER TABLE volunteer_services ADD COLUMN submission_id INTEGER REFERENCES submissions(id)');
}

// المحتوى المحلي: تعديل المشرفة لأي خانة في السطر (الفارغ = التلقائي)
{
  const cols = new Set(db.prepare('PRAGMA table_info(local_content_overrides)').all().map((c) => c.name));
  for (const [name, type] of [['sheet', 'TEXT'], ['supplier', 'TEXT'], ['national_id', 'TEXT'], ['date', 'TEXT'], ['gross', 'REAL'], ['amount', 'REAL'], ['extra', 'TEXT'], ['notes', 'TEXT']]) {
    if (!cols.has(name)) db.exec(`ALTER TABLE local_content_overrides ADD COLUMN ${name} ${type}`);
  }
}

// حقول الصرف في الإرسالات (تُضاف لقواعد البيانات القديمة)
{
  const cols = new Set(db.prepare('PRAGMA table_info(submissions)').all().map((c) => c.name));
  for (const [name, type] of [['expense_type', 'TEXT'], ['expense_reason', 'TEXT'], ['payee', 'TEXT'], ['expense_date', 'TEXT']]) {
    if (!cols.has(name)) db.exec(`ALTER TABLE submissions ADD COLUMN ${name} ${type}`);
  }
}

// تصنيفات افتراضية عند أول تشغيل
const catCount = db.prepare('SELECT COUNT(*) AS n FROM categories').get().n;
if (catCount === 0) {
  const ins = db.prepare('INSERT INTO categories (name, sort_order) VALUES (?, ?)');
  [
    'فواتير مبيعات',
    'فواتير مشتريات',
    'مصروفات',
    'رواتب وأجور',
    'كشف حساب بنكي',
    'تقرير يومي / شهري',
    'جرد ومخزون',
    'أخرى',
  ].forEach((name, i) => ins.run(name, i + 1));
}

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const q = {
  get: (sql, ...params) => db.prepare(sql).get(...params),
  all: (sql, ...params) => db.prepare(sql).all(...params),
  run: (sql, ...params) => db.prepare(sql).run(...params),
};
