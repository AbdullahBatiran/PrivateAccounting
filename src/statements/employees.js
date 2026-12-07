// سجل الموظفات المشترك لبيان الرواتب والمسير وملف البنك وبيان التأمينات (مفتاحه رقم الهوية)
import { q } from '../db.js';

export const STATUS = { active: 'على رأس العمل', ended: 'انتهى عقدها' };

/** كل الموظفات (النشطات أولاً بترتيبهن) */
export function employees({ activeOnly = false } = {}) {
  return q.all(`SELECT * FROM employees ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY active DESC, sort, id`);
}
export const employeeById = (nid) => q.get('SELECT * FROM employees WHERE national_id = ?', String(nid || '').trim());

const COLS = ['name_ar', 'name_en', 'gosi_name', 'job', 'section', 'city', 'payroll_sheet', 'basic', 'housing', 'transport', 'nature', 'part_deduct',
  'ins_rate', 'iban', 'bank_code', 'sort', 'active', 'start_date', 'end_date', 'notes'];

/** إضافة أو تحديث موظفة برقم الهوية (الحقول غير الممررة لا تتغير) */
export function upsertEmployee(nid, fields) {
  const id = String(nid || '').trim();
  if (!id) throw new Error('رقم الهوية مطلوب');
  const ex = employeeById(id);
  const f = Object.fromEntries(Object.entries(fields).filter(([k, v]) => COLS.includes(k) && v !== undefined));
  if (!ex) {
    const keys = Object.keys(f);
    q.run(`INSERT INTO employees (national_id${keys.map((k) => `, ${k}`).join('')}) VALUES (?${keys.map(() => ',?').join('')})`, id, ...keys.map((k) => f[k]));
  } else if (Object.keys(f).length) {
    q.run(`UPDATE employees SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE national_id = ?`, ...Object.values(f), id);
  }
  return employeeById(id);
}

/** قسم ومدينة الموظفة لشهر: تعديل الشهر إن وُجد (مثل موظفة تتنقل بين الأقسام أو الدور)، وإلا الأساسي */
export function placementFor(nid, period) {
  const e = employeeById(nid);
  if (!e) return null;
  const o = q.get('SELECT * FROM employee_month WHERE national_id = ? AND period = ?', e.national_id, period);
  return { section: o?.section || e.section, city: o?.city || e.city, note: o?.note || '' };
}
export function setPlacement(nid, period, { section, city, note }) {
  q.run(`INSERT INTO employee_month (national_id, period, section, city, note) VALUES (?,?,?,?,?)
         ON CONFLICT(national_id, period) DO UPDATE SET section = excluded.section, city = excluded.city, note = excluded.note`,
  String(nid), period, section || null, city || null, note || null);
}
