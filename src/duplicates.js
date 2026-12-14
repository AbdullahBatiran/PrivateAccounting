// تنبيه الرفع المكرر: نفس الاسم والمبلغ والتاريخ، أو نفس الملف بالضبط، سبق رفعه ولم يُحذف
import { q } from './db.js';
import { fixLamAlef } from './orderReader.js';
import { fmtDateTime } from './util.js';

/** الاسم للمقارنة: بدون مسافات وبتوحيد الهمزات والتاء المربوطة والياء، و"نجالء" مثل "نجلاء" */
export function normName(s) {
  return fixLamAlef(String(s || '')).toLowerCase()
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ـ/g, '')
    .replace(/[\s.,،\-_/()]+/g, '');
}

/**
 * رفعات سابقة مطابقة لما سيُرفع الآن.
 * entry: { payee, amount, expenseDate, hashes: [sha256…] }
 * يُرجع [{ id, why: 'data'|'file', fileName, branch, created_at, uploader }]
 */
export function findDuplicates({ payee, amount, expenseDate, hashes = [] }) {
  const out = new Map();
  const base = `SELECT s.id, s.payee, s.amount, s.expense_date, s.created_at, s.branch_id, b.name AS branch, c.name AS city, u.full_name AS uploader
    FROM submissions s JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id JOIN users u ON u.id = s.uploaded_by
    WHERE s.deleted_at IS NULL`;
  if (payee && Number.isFinite(amount) && expenseDate) {
    const key = normName(payee);
    for (const r of q.all(`${base} AND s.expense_date = ? AND ABS(s.amount - ?) < 0.005`, expenseDate, amount)) {
      if (normName(r.payee) === key) out.set(r.id, { ...r, why: 'data' });
    }
  }
  for (const h of hashes.filter(Boolean)) {
    for (const r of q.all(`${base} AND s.id IN (SELECT submission_id FROM files WHERE sha256 = ? AND status = 'active')`, h)) {
      const prev = out.get(r.id);
      out.set(r.id, { ...r, why: prev ? 'both' : 'file' });
    }
  }
  return [...out.values()].sort((a, b) => a.id - b.id);
}

/** فروع الموظفة (تفاصيل الرفع السابق تظهر لها فقط إن كان في أحد فروعها) */
const userBranchIds = (userId) => new Set(q.all('SELECT branch_id FROM user_branches WHERE user_id = ?', userId).map((r) => r.branch_id));

/**
 * نص التنبيه: يذكر أن الرفع مكرر ومع أي رفع سابق.
 * المشرفة ترى التفاصيل كاملة؛ الموظفة ترى تفاصيل رفعات فروعها فقط، ورفعات الفروع الأخرى تُذكر بلا أي تفاصيل.
 */
export function duplicateMessage(dups, { isAdmin = false, label = '', userId = null } = {}) {
  if (!dups.length) return '';
  const what = (d) => (d.why === 'file' ? 'نفس الملف' : d.why === 'both' ? 'نفس الملف ونفس البيانات' : 'نفس الاسم والمبلغ والتاريخ');
  const mine = isAdmin ? null : userBranchIds(userId);
  const where = (d) => (isAdmin || mine.has(d.branch_id)
    ? `رفع #${d.id} (${d.city} / ${d.branch}، ${fmtDateTime(d.created_at)}${isAdmin ? `، رفعه ${d.uploader}` : ''})`
    : 'رفع سابق لفرع آخر');
  const list = dups.slice(0, 3).map((d) => `${what(d)} في ${where(d)}`).join('؛ ');
  return `${label ? label + ': ' : ''}هذه البيانات مكررة — ${list}${dups.length > 3 ? ` و${dups.length - 3} غيرها` : ''}.`;
}
