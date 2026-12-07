// تخزين دفعات الصقور وفواتيرها وبنودها (جداول خاصة بهذا البيان)
import { q, tx, db } from '../../db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS guard_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS guard_payments_period ON guard_payments(period);
CREATE TABLE IF NOT EXISTS guard_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL REFERENCES guard_payments(id) ON DELETE CASCADE,
  inv_no TEXT NOT NULL DEFAULT '',
  inv_date TEXT NOT NULL DEFAULT '',
  inv_type TEXT NOT NULL DEFAULT '',
  terms TEXT NOT NULL DEFAULT 'آجل',
  subtotal REAL NOT NULL DEFAULT 0,
  vat REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  file_stored TEXT, file_name TEXT, file_mime TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS guard_invoices_payment ON guard_invoices(payment_id);
CREATE TABLE IF NOT EXISTS guard_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES guard_invoices(id) ON DELETE CASCADE,
  cat TEXT NOT NULL,
  city TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS guard_lines_invoice ON guard_lines(invoice_id);
`);

const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
export const paymentsFor = (period) => q.all('SELECT * FROM guard_payments WHERE period = ? ORDER BY id', period);
export const getPayment = (id) => q.get('SELECT * FROM guard_payments WHERE id = ?', Number(id) || 0);
export const getInvoice = (id) => q.get('SELECT * FROM guard_invoices WHERE id = ?', Number(id) || 0);
export const getLine = (id) => q.get('SELECT * FROM guard_lines WHERE id = ?', Number(id) || 0);

export function createPayment(period, label) {
  return Number(q.run('INSERT INTO guard_payments (period, label) VALUES (?, ?)', period, label || '').lastInsertRowid);
}
export function updatePayment(id, { period, label }) {
  q.run(`UPDATE guard_payments SET period = ?, label = ?, updated_at = ${now} WHERE id = ?`, period, label || '', id);
}
/** يحذف الدفعة وفواتيرها وبنودها؛ يُرجع أسماء الملفات المرفقة المخزنة لحذفها */
export function deletePayment(id) {
  return tx(() => {
    const files = q.all('SELECT file_stored FROM guard_invoices WHERE payment_id = ? AND file_stored IS NOT NULL', id).map((r) => r.file_stored);
    q.run('DELETE FROM guard_lines WHERE invoice_id IN (SELECT id FROM guard_invoices WHERE payment_id = ?)', id);
    q.run('DELETE FROM guard_invoices WHERE payment_id = ?', id);
    q.run('DELETE FROM guard_payments WHERE id = ?', id);
    return files;
  });
}
const touch = (paymentId) => q.run(`UPDATE guard_payments SET updated_at = ${now} WHERE id = ?`, paymentId);

const INV_FIELDS = ['inv_no', 'inv_date', 'inv_type', 'terms', 'subtotal', 'vat', 'total'];
export function createInvoice(paymentId, f) {
  const id = Number(q.run(`INSERT INTO guard_invoices (payment_id, ${INV_FIELDS.join(', ')}) VALUES (?,?,?,?,?,?,?,?)`,
    paymentId, ...INV_FIELDS.map((k) => f[k] ?? (['subtotal', 'vat', 'total'].includes(k) ? 0 : ''))).lastInsertRowid);
  touch(paymentId);
  return id;
}
export function updateInvoice(id, f) {
  const keys = INV_FIELDS.filter((k) => f[k] !== undefined);
  if (keys.length) q.run(`UPDATE guard_invoices SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => f[k]), id);
  const inv = getInvoice(id); if (inv) touch(inv.payment_id);
}
export function setInvoiceFile(id, { stored, name, mime }) {
  q.run('UPDATE guard_invoices SET file_stored = ?, file_name = ?, file_mime = ? WHERE id = ?', stored, name, mime, id);
}
export function deleteInvoice(id) {
  return tx(() => {
    const inv = getInvoice(id);
    q.run('DELETE FROM guard_lines WHERE invoice_id = ?', id);
    q.run('DELETE FROM guard_invoices WHERE id = ?', id);
    if (inv) touch(inv.payment_id);
    return inv;
  });
}

export function addLines(invoiceId, lines) {
  return tx(() => {
    let sort = (q.get('SELECT MAX(sort) AS m FROM guard_lines WHERE invoice_id = ?', invoiceId)?.m ?? 0);
    for (const l of lines) {
      sort += 1;
      q.run('INSERT INTO guard_lines (invoice_id, cat, city, qty, amount, note, sort) VALUES (?,?,?,?,?,?,?)', invoiceId, l.cat, l.city, l.qty, l.amount, l.note || '', sort);
    }
    const inv = getInvoice(invoiceId); if (inv) touch(inv.payment_id);
    return lines.length;
  });
}
export function updateLine(id, l) {
  q.run('UPDATE guard_lines SET cat = ?, city = ?, qty = ?, amount = ?, note = ? WHERE id = ?', l.cat, l.city, l.qty, l.amount, l.note || '', id);
}
export function deleteLine(id) { q.run('DELETE FROM guard_lines WHERE id = ?', id); }
/** يحرك البند خطوة للأعلى أو للأسفل داخل فاتورته (يغيّر ترتيب ظهور المدن في البيان) */
export function moveLine(id, dir) {
  tx(() => {
    const l = getLine(id); if (!l) return;
    const all = q.all('SELECT id FROM guard_lines WHERE invoice_id = ? ORDER BY sort, id', l.invoice_id).map((x) => x.id);
    const i = all.indexOf(l.id); const j = i + (dir < 0 ? -1 : 1);
    if (j < 0 || j >= all.length) return;
    [all[i], all[j]] = [all[j], all[i]];
    all.forEach((lid, k) => q.run('UPDATE guard_lines SET sort = ? WHERE id = ?', k + 1, lid));
  });
}

/** الدفعة بفواتيرها وبنودها بالشكل الذي يحتاجه buildStatement */
export function loadPayment(id) {
  const p = getPayment(id);
  if (!p) return null;
  const invs = q.all('SELECT * FROM guard_invoices WHERE payment_id = ? ORDER BY id', p.id);
  const invoices = invs.map((i) => ({
    id: i.id, no: i.inv_no, date: i.inv_date, type: i.inv_type, terms: i.terms, subtotal: i.subtotal, vat: i.vat, total: i.total,
    file: i.file_stored ? { name: i.file_name, mime: i.file_mime } : null,
    lines: q.all('SELECT * FROM guard_lines WHERE invoice_id = ? ORDER BY sort, id', i.id),
  }));
  return { ...p, invoices };
}

/** المدن المستخدمة سابقاً (لاقتراحها في الإدخال) */
export const usedCities = () => q.all('SELECT city, COUNT(*) AS n FROM guard_lines GROUP BY city ORDER BY n DESC').map((r) => r.city);
