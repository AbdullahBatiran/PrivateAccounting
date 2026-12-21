// ملاحظات وتعديلات مسير الشهر من داخل النظام: كل تعديل يُطبق على مسير الشهر المختار ويُسجَّل بقيمه قبل وبعد،
// ويمكن التراجع عن آخر تعديل لكل موظفة. مسيرات الأشهر الأخرى لا تتغير (التعديلات الثابتة تُحفظ في السجل للأشهر القادمة).
import { q, tx, db } from '../../db.js';
import { employeeById, upsertEmployee } from '../employees.js';
import { daysInPeriod } from './calc.js';
import * as S from './store.js';

db.exec(`
CREATE TABLE IF NOT EXISTS payroll_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period TEXT NOT NULL, national_id TEXT NOT NULL, name TEXT,
  kind TEXT NOT NULL, amount REAL, note TEXT,
  before TEXT NOT NULL,                     -- سطر الشهر وحقول السجل قبل التعديل (JSON) للتراجع
  user_name TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  undone_at TEXT, undone_by TEXT
);
CREATE INDEX IF NOT EXISTS payroll_adjustments_period ON payroll_adjustments (period, national_id);
`);

/** أنواع التعديل: label للقائمة، amount هل يحتاج مبلغاً، recurring هل يبقى للأشهر القادمة، line هل يحتاج أن تكون في مسير الشهر */
export const KINDS = {
  deduct: { label: 'خصم لمرة (يُضاف إلى «حسم لمرة»)', amount: true, line: true },
  deduct_set: { label: 'حسم لمرة = المبلغ (0 لإلغاء الخصم)', amount: true, line: true },
  part: { label: 'دوام جزئي (ثابت شهرياً) = المبلغ', amount: true, line: true, recurring: true },
  days: { label: 'أيام العمل = العدد (0 لمن لم تداوم)', amount: true, line: true },
  ot: { label: 'خارج دوام / بدل تكليف هذا الشهر = المبلغ', amount: true, line: true },
  nature: { label: 'بدل طبيعة العمل (ثابت شهرياً) = المبلغ', amount: true, line: true, recurring: true },
  note: { label: 'ملاحظة فقط (تظهر في المسير)', amount: false, line: true },
  remove: { label: 'إزالة من مسير هذا الشهر فقط', amount: false, line: true },
  ended: { label: 'انتهى عقدها (تُزال وتُنهى في السجل)', amount: false, line: true },
  restore: { label: 'إعادة إلى مسير هذا الشهر (خرجت أو منتهية)', amount: false, line: false },
};

const LINE_FIELDS = ['sheet', 'sort', 'bank_sort', 'name_ar', 'job', 'name_en', 'iban', 'bank_code', 'basic', 'housing', 'transport', 'nature', 'part_deduct',
  'ins_rate', 'saned_rate', 'ins_override', 'saned_override', 'days', 'ot', 'extra_deduct', 'note', 'prorate_ins', 'leaving', 'bank_exact'];
const EMP_FIELDS = ['active', 'end_date', 'nature', 'part_deduct'];
const lineOf = (period, nid) => q.get('SELECT * FROM payroll_lines WHERE period = ? AND national_id = ?', period, String(nid));
const pick = (o, keys) => (o ? Object.fromEntries(keys.map((k) => [k, o[k] ?? null])) : null);
const addNote = (cur, note) => { const c = String(cur || '').trim(); const n = String(note || '').trim(); if (!n || c.includes(n)) return c || null; return (c ? `${c} · ${n}` : n).slice(0, 200); };

export const adjustmentsOf = (period) => q.all('SELECT * FROM payroll_adjustments WHERE period = ? ORDER BY id DESC', period);
export const clearAdjustments = (period) => q.run('DELETE FROM payroll_adjustments WHERE period = ?', period);

/**
 * يطبق تعديلاً على مسير الشهر. يرمي خطأ برسالة عربية إن لم يصح.
 * يُرجع { id, summary }
 */
export function applyAdjustment(period, { nid, kind, amount, note, user }) {
  const k = KINDS[kind];
  if (!k) throw new Error('اختاري نوع التعديل');
  if (!S.runOf(period)) throw new Error('أنشئي مسير الشهر أولاً');
  const e = employeeById(nid);
  if (!e) throw new Error('اختاري الموظفة');
  const line = lineOf(period, nid);
  if (k.line && !line) throw new Error(`«${e.name_ar}» ليست في مسير هذا الشهر — اختاري «إعادة إلى مسير هذا الشهر» أولاً`);
  if (kind === 'restore' && line) throw new Error(`«${e.name_ar}» موجودة في مسير هذا الشهر`);
  const n = Number(amount);
  if (k.amount && (amount === '' || amount == null || !Number.isFinite(n) || n < 0)) throw new Error('اكتبي المبلغ أو العدد (رقم موجب أو صفر)');
  if (kind === 'days' && n > 30) throw new Error('الأيام من 0 إلى 30');
  if ((kind === 'note') && !String(note || '').trim()) throw new Error('اكتبي الملاحظة');
  const before = JSON.stringify({ line: pick(line, LINE_FIELDS), emp: pick(e, EMP_FIELDS) });
  let summary = '';
  const id = tx(() => {
    switch (kind) {
      case 'deduct': S.putLine(period, nid, { extra_deduct: (line.extra_deduct || 0) + n, note: addNote(line.note, note) }); summary = `خصم لمرة ${n}`; break;
      case 'deduct_set': S.putLine(period, nid, { extra_deduct: n, note: n ? addNote(line.note, note) : line.note }); summary = `حسم لمرة = ${n}`; break;
      case 'part': upsertEmployee(nid, { part_deduct: n }); S.putLine(period, nid, { part_deduct: n, note: addNote(line.note, note) }); summary = `دوام جزئي = ${n} (ثابت)`; break;
      case 'nature': upsertEmployee(nid, { nature: n }); S.putLine(period, nid, { nature: n, note: addNote(line.note, note) }); summary = `طبيعة عمل = ${n} (ثابت)`; break;
      case 'ot': S.putLine(period, nid, { ot: n, note: addNote(line.note, note) }); summary = `خارج دوام = ${n}`; break;
      case 'days': S.putLine(period, nid, { days: n, prorate_ins: n < 30 ? 1 : line.prorate_ins, leaving: 0, note: addNote(line.note, note) }); summary = `أيام العمل = ${n}`; break;
      case 'note': S.putLine(period, nid, { note: addNote(line.note, note) }); summary = 'ملاحظة'; break;
      case 'remove': q.run('DELETE FROM payroll_lines WHERE period = ? AND national_id = ?', period, nid); S.renumberBank(period); summary = 'إزالة من مسير الشهر'; break;
      case 'ended':
        q.run('DELETE FROM payroll_lines WHERE period = ? AND national_id = ?', period, nid); S.renumberBank(period);
        upsertEmployee(nid, { active: 0, end_date: e.end_date || null }); summary = 'انتهى عقدها'; break;
      case 'restore': {
        upsertEmployee(nid, { active: 1, end_date: e.end_date && e.end_date.slice(0, 7) < period ? null : e.end_date });
        const fresh = employeeById(nid); const ls = S.linesOf(period); const m = S.masterFields(fresh);
        const prev = q.get('SELECT sort FROM payroll_lines WHERE national_id = ? AND period < ? ORDER BY period DESC LIMIT 1', nid, period);
        const sort = prev?.sort ?? Math.max(0, ...ls.filter((l) => l.sheet === m.sheet).map((l) => l.sort || 0)) + 1;
        S.putLine(period, nid, { ...m, sort, bank_sort: ls.length + 1, days: daysInPeriod(period, { start: fresh.start_date, end: fresh.end_date }), ot: 0, extra_deduct: 0, prorate_ins: 0, leaving: 0, bank_exact: 0, note: addNote('', note) });
        S.renumberBank(period); summary = 'إعادة إلى مسير الشهر'; break;
      }
      default: throw new Error('نوع غير معروف');
    }
    const r = q.run('INSERT INTO payroll_adjustments (period, national_id, name, kind, amount, note, before, user_name) VALUES (?,?,?,?,?,?,?,?)',
      period, String(nid), e.name_ar, kind, k.amount ? n : null, String(note || '').trim().slice(0, 300) || null, before, user || null);
    return Number(r.lastInsertRowid);
  });
  return { id, summary: `${e.name_ar}: ${summary}${note ? ` — ${String(note).trim()}` : ''}` };
}

/** هل يمكن التراجع: لم يُتراجع عنه، ولا تعديل أحدث منه لنفس الموظفة في نفس الشهر */
export function canUndo(a, list) {
  return !a.undone_at && !list.some((b) => b.id > a.id && !b.undone_at && b.national_id === a.national_id);
}

/** يعيد سطر الشهر وحقول السجل كما كانت قبل التعديل */
export function undoAdjustment(period, id, user) {
  const a = q.get('SELECT * FROM payroll_adjustments WHERE id = ? AND period = ?', Number(id), period);
  if (!a) throw new Error('التعديل غير موجود');
  if (!canUndo(a, adjustmentsOf(period))) throw new Error('تراجعي أولاً عن التعديلات الأحدث لنفس الموظفة');
  const { line, emp } = JSON.parse(a.before);
  tx(() => {
    if (line) S.putLine(period, a.national_id, line);
    else q.run('DELETE FROM payroll_lines WHERE period = ? AND national_id = ?', period, a.national_id);
    if (emp) upsertEmployee(a.national_id, emp);
    S.renumberBank(period);
    q.run(`UPDATE payroll_adjustments SET undone_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), undone_by = ? WHERE id = ?`, user || null, a.id);
  });
  return a;
}
