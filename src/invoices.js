// قراءة فواتير الرفعات (العهد والمشتريات) في الخلفية، وتجميعها لفرز العهدة وتقارير الضريبة الربعية
import { q, tx } from './db.js';
import { storedPath } from './files.js';
import { branchKind } from './expenses.js';
import { readInvoiceFile, hasKey, canRead, MODEL, SCAN_LABELS } from './invoiceReader.js';

export { hasKey, MODEL };
export const READ_KINDS = new Set(['custody', 'purchase', 'aid']);
export const KIND_LABELS = { invoice: 'فاتورة', expense_record: 'محضر صرف', duplicate: 'صفحة مكررة', other: 'ليست فاتورة' };

const now = () => new Date().toISOString();
const setting = (k) => q.get('SELECT value FROM settings WHERE key = ?', k)?.value;
// موافقة المشرف على إرسال الفواتير لخدمة خارجية (Anthropic): القراءة بالذكاء الاصطناعي متوقفة حتى يوافق صراحةً
// ويقرّ بإشعار الخصوصية (ملاحظة الفحص الأمني رقم 7). وجود المفتاح وحده لا يكفي.
export function aiConsent() {
  try { return JSON.parse(setting('ai_read_consent') || 'null'); } catch { return null; }
}
export const aiReady = () => hasKey() && !!aiConsent();
export function setAiConsent(user) {
  if (user) {
    q.run("INSERT INTO settings (key, value) VALUES ('ai_read_consent', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify({ by: user.username, name: user.full_name || user.username, at: now() }));
    return 0;
  }
  q.run("DELETE FROM settings WHERE key = 'ai_read_consent'");
  setAutoRead(false);
  // ما ينتظر في الطابور لا يُرسل بعد سحب الموافقة
  return q.run("UPDATE invoice_reads SET status = 'error', error = 'أُوقفت القراءة بالذكاء الاصطناعي قبل إرسال الملف', finished_at = ? WHERE status = 'queued'", now()).changes;
}
/** القراءة التلقائية لكل رفع جديد: لا تعمل إلا بعد الموافقة، ثم بتشغيل صريح */
export const autoReadOn = () => aiReady() && setting('invoice_auto_read') === '1';
export function setAutoRead(on) {
  q.run("INSERT INTO settings (key, value) VALUES ('invoice_auto_read', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", on ? '1' : '0');
}

/** آخر قراءة لكل ملف نشط في الإرسال */
export function readsForSubmission(subId) {
  return q.all(
    `SELECT f.id AS file_id, f.original_name, f.mime, r.id, r.status, r.error, r.items_json, r.finished_at, r.edited_at, r.nontax_ack_at
       FROM files f
       LEFT JOIN invoice_reads r ON r.id = (SELECT MAX(id) FROM invoice_reads WHERE file_id = f.id)
      WHERE f.submission_id = ? AND f.status = 'active' ORDER BY f.id`, subId,
  ).map((r) => ({ ...r, readable: canRead(r.mime), items: r.items_json ? JSON.parse(r.items_json) : [] }));
}

/** يضيف ملفات الإرسال لطابور القراءة. force: يعيد قراءة ما قُرئ */
export function queueSubmission(subId, userId, { force = false } = {}) {
  let n = 0;
  tx(() => {
    for (const f of readsForSubmission(subId)) {
      if (!f.readable) continue;
      if (!force && f.status && f.status !== 'error') continue;
      if (f.status === 'queued' || f.status === 'running') continue;
      q.run("INSERT INTO invoice_reads (file_id, submission_id, status, requested_by) VALUES (?,?,'queued',?)", f.file_id, subId, userId || null);
      n++;
    }
  });
  if (n) kick();
  return n;
}

/** بعد رفع جديد: يُقرأ تلقائياً إن كان فرعه عهدة أو مشتريات */
export function autoQueue(subId, userId) {
  if (!autoReadOn()) return 0;
  const b = q.get(
    `SELECT b.id, b.name, b.city_id, c.name AS city_name FROM submissions s JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id WHERE s.id = ?`, subId,
  );
  if (!b || !READ_KINDS.has(branchKind(b))) return 0;
  return queueSubmission(subId, userId);
}

// ---------- الطابور: ملف واحد في كل مرة ----------
let running = null;
const waiters = [];
export function kick() {
  if (running || !aiReady()) return;
  running = (async () => {
    for (;;) {
      const job = q.get("SELECT r.*, f.stored_name, f.original_name, f.mime FROM invoice_reads r JOIN files f ON f.id = r.file_id WHERE r.status = 'queued' ORDER BY r.id LIMIT 1");
      if (!job) break;
      q.run("UPDATE invoice_reads SET status = 'running', started_at = ? WHERE id = ?", now(), job.id);
      try {
        const out = await readInvoiceFile({ path: storedPath(job.stored_name), name: job.original_name, mime: job.mime });
        q.run("UPDATE invoice_reads SET status = 'done', items_json = ?, model = ?, input_tokens = ?, output_tokens = ?, finished_at = ?, error = NULL WHERE id = ?",
          JSON.stringify(out.items), out.model || MODEL, out.usage?.input || 0, out.usage?.output || 0, now(), job.id);
        invalidateAlerts();
      } catch (e) {
        console.error('invoice read', job.id, e?.message || e);
        q.run("UPDATE invoice_reads SET status = 'error', error = ?, finished_at = ? WHERE id = ?", friendlyError(e), now(), job.id);
      }
    }
  })().finally(() => { running = null; waiters.splice(0).forEach((w) => w()); });
}
/** ينتظر انتهاء الطابور (للاختبارات) */
export const whenIdle = () => (running ? new Promise((r) => waiters.push(r)) : Promise.resolve());

function friendlyError(e) {
  const status = e?.status;
  if (status === 401) return 'مفتاح Claude غير صحيح (ANTHROPIC_API_KEY)';
  if (status === 429) return 'تجاوزنا حد الاستخدام مؤقتاً، أعيدي المحاولة بعد قليل';
  if (status === 413) return 'الملف أكبر من المسموح للقراءة';
  if (status >= 500) return 'خدمة القراءة غير متاحة الآن، أعيدي المحاولة لاحقاً';
  if (e?.name === 'SyntaxError') return 'تعذّر فهم نتيجة القراءة، أعيدي المحاولة';
  return String(e?.message || e).slice(0, 300);
}

/** عند تشغيل الخادم: ما انقطع أثناء القراءة يعود للطابور */
export function resumeQueue() {
  q.run("UPDATE invoice_reads SET status = 'queued' WHERE status = 'running'");
  kick();
}

// ---------- فرز العهدة ----------
/** كل البنود المقروءة في الإرسال مرتبة بالتاريخ، مع الملخص */
/**
 * إذا زادت فواتير العهدة ومحاضرها على مبلغ العهدة تُستبعد فواتير غير ضريبية حتى لا يتجاوز المصروف مبلغ العهدة:
 * أقل مجموع فواتير غير ضريبية يغطي الزيادة (فيقترب المصروف من مبلغ العهدة)، ويُفضَّل الأحدث تاريخاً.
 * items: بنود القراءة (invoice / expense_record). يُرجع Set بالبنود المستبعدة.
 */
export function overCustody(items, custody) {
  const cents = (x) => Math.round((Number(x.total) || 0) * 100);
  const limit = Math.round((Number(custody) || 0) * 100);
  const spent = items.reduce((s, x) => s + (x.kind === 'invoice' || x.kind === 'expense_record' ? cents(x) : 0), 0);
  const excess = spent - limit;
  if (limit <= 0 || excess <= 0) return new Set();
  const cand = items.filter((x) => x.kind === 'invoice' && !x.tax && cents(x) > 0)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || (b.page || 0) - (a.page || 0));
  const all = cand.reduce((s, x) => s + cents(x), 0);
  if (all <= excess) return new Set(cand); // حتى كلها لا تكفي: تُستبعد كلها
  // مجموع جزئي: أصغر مجموع ≥ الزيادة. يكفي البحث حتى الزيادة + أكبر فاتورة
  const N = Math.min(all, excess + Math.max(...cand.map(cents)));
  const from = new Int32Array(N + 1).fill(-1); from[0] = cand.length; // from[s]: البند الذي وصل للمجموع s أول مرة
  cand.forEach((x, i) => { const a = cents(x); for (let s = N; s >= a; s--) if (from[s] === -1 && from[s - a] !== -1) from[s] = i; });
  let s = excess; while (s <= N && from[s] === -1) s++;
  const out = new Set();
  while (s > 0) { const i = from[s]; out.add(cand[i]); s -= cents(cand[i]); }
  return out;
}

export function custodySheet(sub, { custody: isCustody } = {}) {
  const reads = readsForSubmission(sub.id);
  let rows = [];
  for (const r of reads) {
    if (r.status !== 'done') continue;
    r.items.forEach((it, idx) => {
      if (it.kind !== 'invoice' && it.kind !== 'expense_record') return;
      rows.push({ ...it, idx, file: r.original_name, fileId: r.file_id, readId: r.id });
    });
  }
  rows.sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || a.fileId - b.fileId || a.page - b.page);
  // العهدة: استبعاد فواتير غير ضريبية إن زاد المصروف على مبلغ العهدة
  let excluded = [];
  if (isCustody ?? branchKind({ id: sub.branch_id, name: sub.branch_name || '', city_id: sub.city_id, city_name: sub.city_name || '' }) === 'custody') {
    const ex = overCustody(rows, sub.amount);
    excluded = rows.filter((x) => ex.has(x)).map((x) => ({ ...x, excluded: true }));
    rows = rows.filter((x) => !ex.has(x));
  }
  const sum = (f) => Math.round(rows.reduce((s, x) => s + f(x), 0) * 100) / 100;
  const invoices = sum((x) => (x.kind === 'invoice' ? x.total : 0));
  const vat = sum((x) => (x.kind === 'invoice' && x.tax ? x.vat : 0));
  const records = sum((x) => (x.kind === 'expense_record' ? x.total : 0));
  const custody = Number(sub.amount) || 0;
  const excludedTotal = Math.round(excluded.reduce((s, x) => s + x.total, 0) * 100) / 100;
  // بنود تحتاج مراجعة: علّمتها القراءة، أو تاريخها قبل تاريخ صرف العهدة
  const review = [];
  for (const r of reads) {
    if (r.status !== 'done') continue;
    r.items.forEach((it, idx) => {
      const why = [];
      if (it.scan && !it.reviewed) why.push(`تصوير ناقص: ${SCAN_LABELS[it.scan]}`);
      if (it.review) why.push(it.notes || 'علّمتها القراءة للمراجعة');
      if (!it.reviewed && sub.expense_date && it.date && it.date < sub.expense_date && (it.kind === 'invoice' || it.kind === 'expense_record')) why.push(`التاريخ ${it.date} قبل تاريخ صرف العهدة ${sub.expense_date}`);
      if (why.length) review.push({ ...it, idx, readId: r.id, file: r.original_name, why, flagged: !!it.review });
    });
  }
  review.sort((a, b) => a.page - b.page);
  return {
    reads, rows, excluded, review,
    summary: { custody, invoices, vat, records, excludedTotal, excludedCount: excluded.length, spent: Math.round((invoices + records) * 100) / 100, remaining: Math.round((custody - invoices - records) * 100) / 100,
      taxCount: rows.filter((x) => x.tax).length, nonTaxCount: rows.filter((x) => x.kind === 'invoice' && !x.tax).length, recordCount: rows.filter((x) => x.kind === 'expense_record').length },
    pending: reads.filter((r) => r.readable && (r.status === 'queued' || r.status === 'running')).length,
  };
}

// ---------- تقارير الضريبة الربعية ----------
export const QUARTER_NAMES = ['الأول', 'الثاني', 'الثالث', 'الرابع'];
export const quarterOf = (date) => Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1;

/** كل الفواتير المقروءة من رفعات غير محذوفة، مع مصدرها */
function allInvoiceItems() {
  const reads = q.all(
    `SELECT r.id, r.items_json, r.nontax_ack_at, r.file_id, f.original_name, s.id AS submission_id, s.period, s.expense_date, s.amount,
            b.id AS branch_id, b.name AS branch_name, b.city_id, c.name AS city_name
       FROM invoice_reads r
       JOIN files f ON f.id = r.file_id AND f.status = 'active'
       JOIN submissions s ON s.id = r.submission_id AND s.deleted_at IS NULL
       JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id
      WHERE r.status = 'done' AND r.id = (SELECT MAX(id) FROM invoice_reads WHERE file_id = r.file_id)`,
  );
  const out = [];
  // العهدة: الفواتير غير الضريبية المستبعدة لتجاوز مبلغ العهدة لا تظهر (كل ملفات الإرسال معاً)
  const parsed = reads.map((r) => ({ r, items: JSON.parse(r.items_json || '[]') }));
  const excluded = new Set();
  const bySub = new Map();
  for (const p of parsed) { if (!bySub.has(p.r.submission_id)) bySub.set(p.r.submission_id, []); bySub.get(p.r.submission_id).push(p); }
  for (const ps of bySub.values()) {
    const r = ps[0].r;
    if (branchKind({ id: r.branch_id, name: r.branch_name, city_id: r.city_id, city_name: r.city_name }) !== 'custody') continue;
    for (const it of overCustody(ps.flatMap((p) => p.items), r.amount)) excluded.add(it);
  }
  for (const { r, items } of parsed) {
    for (const [idx, it] of items.entries()) {
      if (it.kind !== 'invoice' || excluded.has(it)) continue;
      // تاريخ الفاتورة، وإلا تاريخ التحويل في الرفع
      const date = it.date || r.expense_date || `${r.period}-01`;
      out.push({ ...it, idx, date, dateGuessed: !it.date, readId: r.id, fileId: r.file_id, file: r.original_name, submissionId: r.submission_id,
        city: r.city_name, branch: r.branch_name, acked: !!r.nontax_ack_at });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.submissionId - b.submissionId || a.page - b.page);
}

export function vatQuarter(year, quarter) {
  const items = allInvoiceItems().filter((x) => x.date.slice(0, 4) === String(year) && quarterOf(x.date) === quarter);
  const tax = items.filter((x) => x.tax);
  const r2 = (n) => Math.round(n * 100) / 100;
  return {
    tax, nonTax: items.filter((x) => !x.tax),
    totals: { total: r2(tax.reduce((s, x) => s + x.total, 0)), vat: r2(tax.reduce((s, x) => s + x.vat, 0)) },
  };
}

/** فواتير غير ضريبية لم تراجعها المشرفة (للتنبيه في القائمة) */
export function nonTaxAlerts() {
  return allInvoiceItems().filter((x) => !x.tax && !x.acked);
}
/** عدد التنبيهات للقائمة، محفوظ مؤقتاً ويُحدّث عند كل قراءة أو مراجعة أو تصحيح */
let alertsN = null;
export const invalidateAlerts = () => { alertsN = null; };
export function alertsCount() {
  if (alertsN === null) { try { alertsN = nonTaxAlerts().length; } catch { alertsN = 0; } }
  return alertsN;
}
export function ackNonTax(readId, userId) {
  invalidateAlerts();
  q.run('UPDATE invoice_reads SET nontax_ack_at = ?, nontax_ack_by = ? WHERE id = ?', now(), userId, readId);
}

/** ملفات لم تُقرأ بعد (أو تعذرت قراءتها) في الرفعات التي تُقرأ */
export function unreadFiles() {
  const rows = q.all(
    `SELECT f.id AS file_id, f.original_name, f.mime, s.id AS submission_id, s.period, b.id AS branch_id, b.name, b.city_id, c.name AS city_name,
            (SELECT status FROM invoice_reads WHERE id = (SELECT MAX(id) FROM invoice_reads WHERE file_id = f.id)) AS status
       FROM files f JOIN submissions s ON s.id = f.submission_id AND s.deleted_at IS NULL
       JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id
      WHERE f.status = 'active'`,
  );
  return rows.filter((r) => canRead(r.mime) && r.status !== 'done' && READ_KINDS.has(branchKind(r)));
}

// ---------- استيراد قراءة جاهزة من Excel (قراءة Claude في المحادثة، أو أي جدول بنفس الأعمدة) ----------
const ASSOC_NAME = 'جمعية حماية الأسرة الخيرية';
const hnorm = (h) => String(h ?? '').replace(/\s+/g, ' ').trim();
function toIso(v) {
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  const s = String(v ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return '';
}
const num = (v) => { const n = Number(String(v ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[,٬\s]/g, '')); return Number.isFinite(n) ? n : 0; };

/** يقرأ ورقة "الفواتير" من ملف Excel ويحوّلها لبنود قراءة. يرمي خطأ برسالة عربية إن لم يجد الأعمدة */
export function parseReadingXlsx(buf, XLSX) {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: false });
  for (const sn of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: null });
    const hi = rows.findIndex((r) => r && r.some((v) => hnorm(v) === 'اسم الشركة') && r.some((v) => /الإجمالي/.test(hnorm(v))));
    if (hi < 0) continue;
    const h = rows[hi].map(hnorm);
    const col = (...names) => h.findIndex((x) => names.includes(x));
    const c = {
      date: col('التاريخ'), supplier: col('اسم الشركة'), vatNo: col('الرقم الضريبي للمورد', 'الرقم الضريبي'), invNo: col('رقم الفاتورة'),
      desc: col('الوصف', 'البيان'), sub: col('المبلغ قبل الضريبة', 'قبل الضريبة'), vat: col('مبلغ الضريبة', 'الضريبة'),
      total: col('الإجمالي', 'المبلغ الإجمالي'), type: col('النوع', 'نوع الفاتورة'), page: col('الصفحة', 'الصفحة في الملف', 'صفحة'), notes: col('ملاحظات'),
    };
    if (c.total < 0) continue;
    const items = [];
    for (const r of rows.slice(hi + 1)) {
      if (!r) continue;
      if (r.some((v) => /^(الإجمالي|المجموع)/.test(hnorm(v)))) break; // سطر المجاميع
      const total = num(r[c.total]);
      const supplier = c.supplier >= 0 ? hnorm(r[c.supplier]) : '';
      if (!total && !supplier) continue;
      const type = c.type >= 0 ? hnorm(r[c.type]) : '';
      const kind = /محضر/.test(type) ? 'expense_record' : /مكرر/.test(type) ? 'duplicate' : 'invoice';
      const tax = kind === 'invoice' && /ضريبي/.test(type) && !/غير/.test(type);
      items.push({
        page: Math.max(1, Math.round(num(c.page >= 0 ? r[c.page] : 1)) || 1), kind,
        supplier_name: kind === 'expense_record' ? '' : supplier,
        supplier_vat: c.vatNo >= 0 ? hnorm(r[c.vatNo]) : '', invoice_no: c.invNo >= 0 ? hnorm(r[c.invNo]) : '',
        date: c.date >= 0 ? toIso(r[c.date]) : '',
        subtotal: c.sub >= 0 ? num(r[c.sub]) : 0, vat: c.vat >= 0 ? num(r[c.vat]) : 0, total,
        customer_name: tax ? ASSOC_NAME : '', customer_vat: tax ? '310180511300003' : '',
        description: (c.desc >= 0 ? hnorm(r[c.desc]) : '') || (kind === 'expense_record' ? supplier : ''),
        notes: c.notes >= 0 ? hnorm(r[c.notes]) : '',
      });
    }
    if (items.length) return items;
  }
  throw new Error('ما لقيت جدول فواتير في الملف: لازم يكون فيه أعمدة "اسم الشركة" و"الإجمالي" و"النوع"');
}

/** يحفظ قراءة مستوردة لملف في إرسال (تحل محل القراءة السابقة للملف) */
export function saveImportedRead(subId, fileId, items, userId) {
  const now2 = new Date().toISOString();
  const r = q.run("INSERT INTO invoice_reads (file_id, submission_id, status, items_json, model, requested_by, started_at, finished_at) VALUES (?,?,'done',?,'استيراد Excel',?,?,?)",
    fileId, subId, JSON.stringify(items), userId, now2, now2);
  invalidateAlerts();
  return Number(r.lastInsertRowid);
}
