// التقرير المالي: ربط الفواتير (من الدور) بأوامر الصرف (من مجلد أوامر الصرف) تلقائياً عند الرفع
import { q } from './db.js';
import { MONTHS_AR } from './util.js';

export const ORDERS_SETTING = 'payment_orders_city_id';
export const ORDERS_NAME = 'أوامر الصرف';
export const DEFAULT_TYPES = ['قيود يومية', 'مساعدات إجتماعية', 'أصول'];

/** رقم "مدينة" مجلد أوامر الصرف، أو null إن لم يُنشأ بعد */
export function ordersCityId() {
  const v = q.get('SELECT value FROM settings WHERE key = ?', ORDERS_SETTING)?.value;
  const id = Number(v);
  return Number.isInteger(id) && id > 0 && q.get('SELECT id FROM cities WHERE id = ?', id) ? id : null;
}

/** هل الفرع داخل مجلد أوامر الصرف؟ */
export function isOrderBranch(branchId) {
  const cityId = ordersCityId();
  if (!cityId) return false;
  return !!q.get('SELECT 1 FROM branches WHERE id = ? AND city_id = ?', branchId, cityId);
}

/** "إعاشة دار الرياض (شركة نودا للتجارة)" */
export function expenseName(reason, payee) {
  if (!reason) return '';
  return payee ? `${reason} (${payee})` : reason;
}

/** توحيد النص للمقارنة: المسافات، الهمزات، التاء المربوطة، الألف المقصورة */
export function norm(s) {
  return String(s || '')
    .replace(/[ً-ْـ]/g, '') // التشكيل والتطويل
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

/** الفاتورة وأمر الصرف لنفس العملية: نفس الجهة المحوَّل لها ونفس المبلغ (سبب الصرف يكتبه أمر الصرف) */
function sameExpense(a, b) {
  return norm(a.payee) === norm(b.payee)
    && Math.abs(Number(a.amount) - Number(b.amount)) < 0.005;
}

/** نوع فرع الإرسال */
function submissionKind(branchId) {
  const b = q.get('SELECT b.id, b.name, b.city_id, c.name AS city_name FROM branches b JOIN cities c ON c.id = b.city_id WHERE b.id = ?', branchId);
  return b ? branchKind(b) : null;
}

/** نوع الفرع: أمر صرف (مجلد أوامر الصرف)، عهدة (فرع اسمه فيه "عهد")، أو مشتريات (غير ذلك) */
/** مجلد المساعدات الاجتماعية: الصرف لمستفيدين، ولا يدخل في جرد المخزون */
export const AID_RE = /مساعدات/;
export function branchKind(branch) {
  if (branch.city_id === ordersCityId()) return 'order';
  if (AID_RE.test(branch.name) || AID_RE.test(branch.city_name || '')) return 'aid';
  if (/تطوع/.test(branch.name) || /تطوع/.test(branch.city_name || '')) return 'volunteer';
  // تبرعات عينية لمخزون الجمعية
  if (/استلام تبرع/.test(branch.name)) return 'donation_in';
  if (/تسليم تبرع/.test(branch.name)) return 'donation_out';
  return /عهد/.test(branch.name) ? 'custody' : 'purchase';
}

/** سبب الصرف الافتراضي لرفع الدار: "عهدة دار الرياض" أو "المشتريات العامة دار الرياض" */
export function defaultReason(branch) {
  if (branchKind(branch) === 'custody') return `عهدة ${branch.city_name}`;
  // مجلد بفرع واحد بنفس اسمه (مثل "مخزون الجمعية"): لا نكرر الاسم
  return branch.name === branch.city_name ? branch.name : `${branch.name} ${branch.city_name}`;
}

/**
 * يضع الإرسال في التقرير: إن وُجد سطر ينتظره (نفس السبب والجهة والمبلغ، والطرف الآخر ناقص) يُربط به،
 * وإلا يُنشأ سطر جديد. يُستدعى داخل نفس المعاملة (transaction) التي أنشأت الإرسال.
 * @returns {{ entryId: number, matched: boolean, isOrder: boolean } | null}
 */
export function linkExpense(subId) {
  const s = q.get('SELECT * FROM submissions WHERE id = ? AND deleted_at IS NULL', subId);
  if (!s || !s.expense_reason || s.amount == null) return null;
  if (q.get('SELECT id FROM expense_entries WHERE invoice_submission_id = ? OR order_submission_id = ?', subId, subId)) return null;
  // التبرع العيني: الاستلام في خانة الفاتورة والتسليم في خانة أمر الصرف، ويُربطان بنفس التاريخ والمبلغ
  const kind = submissionKind(s.branch_id);
  const donation = /^donation_/.test(kind);
  const isOrder = donation ? kind === 'donation_out' : isOrderBranch(s.branch_id);
  const mine = isOrder ? 'order_submission_id' : 'invoice_submission_id';
  const other = isOrder ? 'invoice_submission_id' : 'order_submission_id';
  // سطور تنتظر هذا الطرف: الطرف الآخر موجود (غير محذوف) وطرفنا فارغ، الأقدم أولاً
  const candidates = q.all(
    `SELECT e.id, o.expense_reason, o.payee, o.amount, o.expense_date, o.branch_id FROM expense_entries e
       JOIN submissions o ON o.id = e.${other} AND o.deleted_at IS NULL
      WHERE e.${mine} IS NULL AND e.deleted_at IS NULL AND e.manual = 0 AND ABS(o.amount - ?) < 0.005
      ORDER BY o.expense_date, e.id`, s.amount,
  );
  const hit = donation
    ? candidates.find((c) => c.expense_date === s.expense_date && /^donation_/.test(submissionKind(c.branch_id)))
    : candidates.find((c) => !/^donation_/.test(submissionKind(c.branch_id)) && sameExpense(c, s));
  if (hit) {
    q.run(`UPDATE expense_entries SET ${mine} = ? WHERE id = ?`, subId, hit.id);
    return { entryId: hit.id, matched: true, isOrder };
  }
  const r = donation
    ? q.run(`INSERT INTO expense_entries (${mine}, bank) VALUES (?, 'عيني')`, subId)
    : q.run(`INSERT INTO expense_entries (${mine}) VALUES (?)`, subId);
  return { entryId: Number(r.lastInsertRowid), matched: false, isOrder };
}

/** قبل الحذف النهائي لإرسال: يُزال من سطره، ويُحذف السطر إن لم يبقَ فيه شيء */
export function unlinkExpense(subId) {
  q.run('UPDATE expense_entries SET invoice_submission_id = NULL WHERE invoice_submission_id = ?', subId);
  q.run('UPDATE expense_entries SET order_submission_id = NULL WHERE order_submission_id = ?', subId);
  // السطر التلقائي الذي لم يبقَ فيه شيء ولا عليه بيانات يدوية يُحذف؛ السطور اليدوية لا تُمس
  q.run(`DELETE FROM expense_entries WHERE invoice_submission_id IS NULL AND order_submission_id IS NULL AND manual = 0
    AND id NOT IN (SELECT entity_id FROM report_files WHERE entity_type = 'expense')`);
}

/** حالة سطر التبرع العيني: الاستلام مكان الفاتورة والتسليم مكان أمر الصرف */
const DONATION_STATUS = { no_order: 'بانتظار محضر التسليم', no_invoice: 'بانتظار محضر الاستلام' };

export const STATUS = {
  complete: 'مكتمل (مقيّد)',
  ready: 'بانتظار التقييد',
  no_order: 'بانتظار أمر الصرف',
  no_invoice: 'بانتظار الفاتورة',
  no_docs: 'بانتظار الفاتورة وأمر الصرف',
};

/** يقرأ فلاتر التقرير من الرابط */
export function parseReportFilters(query, toInt, str) {
  const f = {
    year: toInt(query.year),
    month: toInt(query.month),
    city: toInt(query.city),
    status: Object.keys(STATUS).includes(query.status) ? query.status : '',
    q: str(query.q, 100),
  };
  if (f.month && (f.month < 1 || f.month > 12)) f.month = null;
  return f;
}

/**
 * سطور التقرير. الفاتورة أو أمر الصرف المحذوف (في السلة) لا يظهر، والسطر الذي حُذف طرفاه لا يظهر.
 * التاريخ والمبلغ والسبب من الفاتورة، وإن لم توجد فمن أمر الصرف.
 */
export function reportRows(f = {}) {
  const rows = q.all(`
    SELECT e.id, e.bank, e.receipt, e.notes AS manual_notes, e.posted_at, e.posted_ref, e.manual, e.qoyod_entry_id, e.is_asset,
           e.m_type, e.m_name, e.m_amount, e.m_date, e.m_month, e.m_city,
           i.id AS inv_id, i.expense_type AS inv_type, i.expense_reason AS inv_reason, i.payee AS inv_payee,
           i.amount AS inv_amount, i.expense_date AS inv_date, i.notes AS inv_notes,
           ic.id AS city_id, ic.name AS city_name, ib.name AS branch_name,
           o.id AS ord_id, o.expense_type AS ord_type, o.expense_reason AS ord_reason, o.payee AS ord_payee,
           o.amount AS ord_amount, o.expense_date AS ord_date
      FROM expense_entries e
      LEFT JOIN submissions i ON i.id = e.invoice_submission_id AND i.deleted_at IS NULL
      LEFT JOIN branches ib ON ib.id = i.branch_id
      LEFT JOIN cities ic ON ic.id = ib.city_id
      LEFT JOIN submissions o ON o.id = e.order_submission_id AND o.deleted_at IS NULL
     WHERE e.deleted_at IS NULL AND (i.id IS NOT NULL OR o.id IS NOT NULL OR e.manual = 1)`);
  const files = new Map();
  const ids = rows.flatMap((r) => [r.inv_id, r.ord_id]).filter(Boolean);
  if (ids.length) {
    for (const file of q.all(
      `SELECT id, submission_id, original_name FROM files WHERE status = 'active' AND submission_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids,
    )) {
      if (!files.has(file.submission_id)) files.set(file.submission_id, []);
      files.get(file.submission_id).push(file);
    }
  }
  const out = rows.map((r) => {
    // القيم التلقائية من الملفات المرفوعة
    const reason = r.ord_reason ?? r.inv_reason; // سبب الصرف الرسمي من أمر الصرف إن وُجد
    const payee = r.inv_payee ?? r.ord_payee;
    const auto = {
      type: r.inv_type || r.ord_type || '',
      name: expenseName(reason, payee),
      amount: r.inv_amount ?? r.ord_amount ?? null,
      date: r.inv_date ?? r.ord_date ?? '',
      city: r.city_name || '',
    };
    // ما يكتبه المشرف في أي عمود يحل محل القيمة التلقائية (ويبقى الأصل محفوظاً في الملف المرفوع)
    const date = r.m_date ?? auto.date;
    const attachments = attachmentsFor('expense', r.id);
    const hasInvoice = !!(r.inv_id || attachments.invoice?.length);
    const hasOrder = !!(r.ord_id || attachments.order?.length);
    // لا تكتمل العملية إلا بعد تقييدها في برنامج قيود
    const status = r.posted_at ? 'complete' : hasInvoice && hasOrder ? 'ready' : hasInvoice ? 'no_order' : hasOrder ? 'no_invoice' : 'no_docs';
    return {
      id: r.id,
      manual: !!r.manual,
      auto,
      edited: { type: r.m_type != null, name: r.m_name != null, amount: r.m_amount != null, date: r.m_date != null, month: r.m_month != null, city: r.m_city != null },
      type: r.m_type ?? auto.type,
      reason, payee, name: r.m_name ?? auto.name,
      amount: r.m_amount ?? auto.amount,
      date: date || '',
      month: r.m_month ?? monthName(date),
      cityId: r.city_id, city: r.m_city ?? auto.city, branch: r.branch_name || '',
      invoiceId: r.inv_id, invoiceFiles: r.inv_id ? files.get(r.inv_id) || [] : [],
      orderId: r.ord_id, orderFiles: r.ord_id ? files.get(r.ord_id) || [] : [],
      status, statusLabel: (auto.type === 'المخزون' && DONATION_STATUS[status]) || STATUS[status],
      bank: r.bank || '', receipt: r.receipt || '', notes: r.manual_notes || '',
      postedAt: r.posted_at, postedRef: r.posted_ref || '', qoyodId: r.qoyod_entry_id || null, isAsset: !!r.is_asset,
      uploadNotes: r.inv_notes || '',
      attachments,
    };
  });
  const nq = norm(f.q);
  return out
    // السطر اليدوي بلا تاريخ يظهر دائماً حتى يُكتب تاريخه
    .filter((r) => !f.year || !r.date || r.date.startsWith(`${f.year}-`))
    .filter((r) => !f.month || !r.date || Number(r.date.slice(5, 7)) === f.month)
    .filter((r) => !f.city || r.cityId === f.city)
    .filter((r) => !f.status || r.status === f.status)
    .filter((r) => !nq || norm(`${r.name} ${r.type} ${r.city}`).includes(nq))
    .sort((a, b) => (a.date === b.date ? a.id - b.id : !a.date ? 1 : !b.date ? -1 : a.date < b.date ? -1 : 1));
}

export function reportTotals(rows) {
  const t = { count: rows.length, amount: 0, complete: 0, ready: 0, no_order: 0, no_invoice: 0, no_docs: 0 };
  for (const r of rows) { t.amount += Number(r.amount) || 0; t[r.status] += 1; }
  return t;
}

/** اقتراحات الإدخال: أسباب الصرف (للجميع) والجهات (المشرف: الكل، غيره: ما أدخله هو فقط حفاظاً على خصوصية أسماء الحالات) */
export function suggestions(user) {
  const reasons = q.all(`SELECT DISTINCT expense_reason AS v FROM submissions WHERE expense_reason IS NOT NULL AND deleted_at IS NULL ORDER BY v LIMIT 300`).map((r) => r.v);
  const payees = user.isAdmin
    ? q.all(`SELECT DISTINCT payee AS v FROM submissions WHERE payee IS NOT NULL AND deleted_at IS NULL ORDER BY v LIMIT 500`).map((r) => r.v)
    : q.all(`SELECT DISTINCT payee AS v FROM submissions WHERE payee IS NOT NULL AND deleted_at IS NULL AND uploaded_by = ? ORDER BY v LIMIT 300`, user.id).map((r) => r.v);
  const types = [...new Set([...DEFAULT_TYPES, ...q.all(`SELECT DISTINCT expense_type AS v FROM submissions WHERE expense_type IS NOT NULL`).map((r) => r.v)])];
  return { reasons, payees, types };
}

/** مرفقات سطر في التقرير المالي (غير المحذوفة)، مجمّعة حسب الحقل: { receipt: [...], extra: [...] } */
export function attachmentsFor(entityType, entityId) {
  const out = {};
  for (const f of q.all('SELECT id, field, original_name, kind FROM report_files WHERE entity_type = ? AND entity_id = ? AND deleted_at IS NULL ORDER BY id', entityType, entityId)) {
    (out[f.field] ||= []).push(f);
  }
  return out;
}

/** "2027-03-05" → "مارس" */
export function monthName(date) {
  return date && /^\d{4}-\d{2}/.test(date) ? MONTHS_AR[Number(date.slice(5, 7)) - 1] || '' : '';
}
