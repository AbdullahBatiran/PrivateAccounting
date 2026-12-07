// بيانات مسير الرواتب الشهري: إعدادات إضافية لكل موظفة، ومسير كل شهر (نسخة من السجل + مدخلات الشهر)، والمعاينات المعلقة
import crypto from 'node:crypto';
import { q, tx, db } from '../../db.js';
import { employees, employeeById, upsertEmployee, placementFor, setPlacement } from '../employees.js';
import { normCity } from '../common.js';
import { shiftPeriod } from '../../util.js';
import { calcLine, daysInPeriod, msirOrder, SHEET_DOR, SHEET_JAM } from './calc.js';

db.exec(`
CREATE TABLE IF NOT EXISTS payroll_ext (
  national_id TEXT PRIMARY KEY,
  aid INTEGER NOT NULL DEFAULT 0,          -- في جدول المدن تُحسب ضمن "قسم المساعدات" (موظفات الدور بالمقر)
  saned_rate REAL,                          -- نسبة ساند (الافتراضي 0.75%)
  ins_override REAL, saned_override REAL,   -- قيمة ثابتة للتأمينات/ساند بدل المعادلة (من فاتورة التأمينات)
  rotation TEXT, rotation_start TEXT,       -- موظفة تتنقل بين المدن شهرياً: "جدة، الرياض، الدمام" بدءاً من شهر
  ot_names TEXT                             -- أسماؤها كما وردت في كشف الإضافي (JSON)
);
CREATE TABLE IF NOT EXISTS payroll_runs (
  period TEXT PRIMARY KEY,
  source TEXT,                              -- import / carry / new
  out_msir TEXT, out_bank TEXT, out_bayan TEXT, built_at TEXT, saved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS payroll_lines (
  period TEXT NOT NULL, national_id TEXT NOT NULL,
  sheet TEXT NOT NULL, sort INTEGER, bank_sort INTEGER,
  name_ar TEXT, job TEXT, name_en TEXT, iban TEXT, bank_code TEXT,
  basic REAL, housing REAL, transport REAL, nature REAL, part_deduct REAL,
  ins_rate REAL, saned_rate REAL, ins_override REAL, saned_override REAL,
  days REAL NOT NULL DEFAULT 30, ot REAL, extra_deduct REAL, note TEXT,
  prorate_ins INTEGER NOT NULL DEFAULT 0, leaving INTEGER NOT NULL DEFAULT 0, bank_exact INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (period, national_id)
);
CREATE TABLE IF NOT EXISTS payroll_pending (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, period TEXT NOT NULL, data TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

// ---------- إعدادات إضافية ----------
export const extOf = (nid) => q.get('SELECT * FROM payroll_ext WHERE national_id = ?', String(nid)) || { national_id: String(nid), aid: 0 };
const EXT_COLS = ['aid', 'saned_rate', 'ins_override', 'saned_override', 'rotation', 'rotation_start', 'ot_names'];
export function setExt(nid, fields) {
  const f = Object.fromEntries(Object.entries(fields).filter(([k, v]) => EXT_COLS.includes(k) && v !== undefined));
  q.run('INSERT INTO payroll_ext (national_id) VALUES (?) ON CONFLICT(national_id) DO NOTHING', String(nid));
  if (Object.keys(f).length) q.run(`UPDATE payroll_ext SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE national_id = ?`, ...Object.values(f), String(nid));
}
export function otNames(nid) { try { return JSON.parse(extOf(nid).ot_names || '[]'); } catch { return []; } }

/** مدينة الشهر لموظفة تتنقل بين المدن */
export function rotationCity(ext, period) {
  const list = String(ext?.rotation || '').split(/[،,]/).map((s) => normCity(s)).filter(Boolean);
  if (!list.length || !/^\d{4}-\d{2}$/.test(String(ext.rotation_start || ''))) return '';
  const [y0, m0] = ext.rotation_start.split('-').map(Number); const [y, m] = period.split('-').map(Number);
  const k = (y * 12 + m) - (y0 * 12 + m0);
  return list[((k % list.length) + list.length) % list.length];
}

// ---------- المسير الشهري ----------
export const runOf = (period) => q.get('SELECT * FROM payroll_runs WHERE period = ?', period);
export const prevRun = (period) => q.get('SELECT * FROM payroll_runs WHERE period < ? ORDER BY period DESC LIMIT 1', period);
export const runs = () => q.all('SELECT r.*, (SELECT COUNT(*) FROM payroll_lines l WHERE l.period = r.period) AS n FROM payroll_runs r ORDER BY period DESC');
export const linesOf = (period) => q.all('SELECT * FROM payroll_lines WHERE period = ?', period).sort(msirOrder);

const LINE_COLS = ['sheet', 'sort', 'bank_sort', 'name_ar', 'job', 'name_en', 'iban', 'bank_code', 'basic', 'housing', 'transport', 'nature', 'part_deduct',
  'ins_rate', 'saned_rate', 'ins_override', 'saned_override', 'days', 'ot', 'extra_deduct', 'note', 'prorate_ins', 'leaving', 'bank_exact'];
export function putLine(period, nid, fields) {
  const f = Object.fromEntries(Object.entries(fields).filter(([k, v]) => LINE_COLS.includes(k) && v !== undefined));
  const ex = q.get('SELECT 1 FROM payroll_lines WHERE period = ? AND national_id = ?', period, String(nid));
  if (!ex) {
    const keys = Object.keys(f);
    q.run(`INSERT INTO payroll_lines (period, national_id${keys.map((k) => `, ${k}`).join('')}) VALUES (?,?${keys.map(() => ',?').join('')})`, period, String(nid), ...keys.map((k) => f[k]));
  } else if (Object.keys(f).length) {
    q.run(`UPDATE payroll_lines SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE period = ? AND national_id = ?`, ...Object.values(f), period, String(nid));
  }
  q.run(`UPDATE payroll_runs SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE period = ?`, period);
}

/** الحقول الثابتة للسطر من سجل الموظفة (تُنسخ عند إنشاء المسير وعند التحديث من السجل) */
export function masterFields(e) {
  const x = extOf(e.national_id);
  return {
    sheet: e.payroll_sheet === SHEET_JAM ? SHEET_JAM : SHEET_DOR, name_ar: e.name_ar, job: e.job, name_en: e.name_en, iban: e.iban, bank_code: e.bank_code,
    basic: e.basic ?? 0, housing: e.housing ?? 0, transport: e.transport ?? 0, nature: e.nature ?? 0, part_deduct: e.part_deduct ?? 0,
    ins_rate: e.ins_rate ?? 0.09, saned_rate: x.saned_rate ?? null, ins_override: x.ins_override ?? null, saned_override: x.saned_override ?? null,
  };
}
const monthEnd = (period) => `${period}-31`;

/**
 * ينشئ مسير الشهر: من مسير آخر شهر سابق (بدون من انتهى عقدها فيه) + الموظفات النشطات الجديدات في آخر ورقتهن.
 * الأيام 30 لكل موظفة، إلا من بدأت أو انتهى عقدها خلال الشهر. الإضافي والحسميات لمرة واحدة والملاحظات تبدأ فارغة.
 */
export function createRun(period) {
  if (runOf(period)) return { created: false };
  const prev = prevRun(period);
  const prevLines = prev ? linesOf(prev.period) : [];
  const prevBy = new Map(prevLines.map((l) => [l.national_id, l]));
  const added = []; const dropped = [];
  tx(() => {
    q.run('INSERT INTO payroll_runs (period, source) VALUES (?, ?)', period, prev ? 'carry' : 'new');
    // من انتهى عقدها في الشهر السابق: لا تنتقل، وتُعلَّم منتهية في السجل
    for (const l of prevLines) {
      if (l.leaving) { dropped.push(l.name_ar); const e = employeeById(l.national_id); if (e?.active) upsertEmployee(l.national_id, { active: 0 }); }
    }
    const maxSort = { [SHEET_JAM]: 0, [SHEET_DOR]: 0 }; let maxBank = 0;
    for (const l of prevLines) { if (!l.leaving) { maxSort[l.sheet] = Math.max(maxSort[l.sheet] || 0, l.sort || 0); maxBank = Math.max(maxBank, l.bank_sort || 0); } }
    const list = employees({ activeOnly: true }).filter((e) => (!e.end_date || e.end_date.slice(0, 7) >= period) && (!e.start_date || e.start_date.slice(0, 7) <= period));
    for (const e of list) {
      const p = prevBy.get(e.national_id);
      if (p?.leaving) continue;
      const m = masterFields(e);
      const hire = !!(e.start_date && e.start_date.slice(0, 7) === period);
      const leave = !!(e.end_date && e.end_date.slice(0, 7) === period);
      let sort = p?.sort; let bankSort = p?.bank_sort;
      if (sort == null) { maxSort[m.sheet] = (maxSort[m.sheet] || 0) + 1; sort = prev ? maxSort[m.sheet] : (e.sort ?? maxSort[m.sheet]); }
      if (bankSort == null) { maxBank += 1; bankSort = maxBank; }
      if (prev && !p) added.push(e.name_ar);
      putLine(period, e.national_id, {
        ...m, sort, bank_sort: bankSort, days: daysInPeriod(period, { start: e.start_date, end: e.end_date }), ot: 0, extra_deduct: 0, note: null,
        prorate_ins: hire ? 1 : 0, leaving: leave ? 1 : 0, bank_exact: 0,
      });
      const ext = extOf(e.national_id);
      const city = rotationCity(ext, period);
      if (city && !q.get('SELECT 1 FROM employee_month WHERE national_id = ? AND period = ?', e.national_id, period)) {
        setPlacement(e.national_id, period, { section: e.section, city, note: 'تنقل شهري' });
      }
    }
    renumberBank(period);
  });
  return { created: true, prev: prev?.period || null, added, dropped };
}

/** ترتيب ملف البنك 1..n بدون فجوات */
export function renumberBank(period) {
  const ls = q.all('SELECT national_id FROM payroll_lines WHERE period = ? ORDER BY bank_sort, sort', period);
  ls.forEach((l, i) => q.run('UPDATE payroll_lines SET bank_sort = ? WHERE period = ? AND national_id = ?', i + 1, period, l.national_id));
}

/** تحديث سطور الشهر من سجل الموظفات (الأساسي والبدلات والآيبان...)، مع إبقاء مدخلات الشهر */
export function refreshRun(period, nid = null) {
  for (const l of q.all(`SELECT national_id FROM payroll_lines WHERE period = ?${nid ? ' AND national_id = ?' : ''}`, period, ...(nid ? [String(nid)] : []))) {
    const e = employeeById(l.national_id);
    if (e) putLine(period, l.national_id, masterFields(e));
  }
}

export function deleteRun(period) {
  tx(() => { q.run('DELETE FROM payroll_lines WHERE period = ?', period); q.run('DELETE FROM payroll_runs WHERE period = ?', period); });
}

/** سطور الشهر مع الحساب والقسم والمدينة */
export function runView(period) {
  return linesOf(period).map((l) => {
    const pl = placementFor(l.national_id, period) || { section: '', city: '' };
    return { ...l, calc: calcLine(l), placement: pl, aid: extOf(l.national_id).aid };
  });
}

// ---------- معاينات معلقة (استيراد، إضافي، موظفات جديدات) ----------
export function putPending(kind, period, data) {
  q.run(`DELETE FROM payroll_pending WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 days')`);
  const id = crypto.randomUUID();
  q.run('INSERT INTO payroll_pending (id, kind, period, data) VALUES (?,?,?,?)', id, kind, period, JSON.stringify(data));
  return id;
}
export function getPending(id, kind) {
  const r = q.get('SELECT * FROM payroll_pending WHERE id = ? AND kind = ?', String(id || ''), kind);
  return r ? { ...r, data: JSON.parse(r.data) } : null;
}
export const dropPending = (id) => q.run('DELETE FROM payroll_pending WHERE id = ?', String(id));

export { shiftPeriod, monthEnd };
