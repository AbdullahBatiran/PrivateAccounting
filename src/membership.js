// سندات اشتراك العضوية (إيصال استلام اشتراكات الأعضاء): الحفظ، التاريخ الهجري، المبلغ كتابةً، ومطابقتها بكشف البنك
import { db, q } from './db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS membership_vouchers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL,              -- رقم الإيصال
  date TEXT NOT NULL,                   -- التاريخ الميلادي (الموافق)
  method TEXT NOT NULL DEFAULT 'transfer', -- cash | cheque | transfer
  amount REAL NOT NULL,
  member_name TEXT NOT NULL,            -- استلمت من المكرم/المكرمة
  cheque_no TEXT,                       -- شيك/تحويل رقم
  pay_date TEXT,                        -- بتاريخ (تاريخ الشيك أو التحويل)
  bank_name TEXT,                       -- على بنك
  membership_type TEXT,                 -- عضوية عاملة / منتسب / فخرية …
  membership_year INTEGER,
  purpose TEXT,                         -- وذلك قيمة
  collector TEXT,                       -- المحصلة
  manager TEXT,                         -- مدير الجمعية
  notes TEXT,
  file_name TEXT, file_stored TEXT,     -- صورة السند الموقّع (اختياري)
  created_by INTEGER, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by INTEGER, updated_at TEXT,
  deleted_at TEXT, deleted_by INTEGER
);
CREATE INDEX IF NOT EXISTS membership_vouchers_date ON membership_vouchers (date);
CREATE UNIQUE INDEX IF NOT EXISTS membership_vouchers_number ON membership_vouchers (number) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS membership_settings (key TEXT PRIMARY KEY, value TEXT);
`);

export const METHODS = { transfer: 'تحويل', cheque: 'شيك', cash: 'نقداً' };
export const TYPES = ['عضوية عاملة', 'عضوية منتسب', 'عضوية فخرية', 'تجديد عضوية'];

export const getSetting = (k, d = '') => q.get('SELECT value FROM membership_settings WHERE key = ?', k)?.value ?? d;
export const setSetting = (k, v) => q.run('INSERT INTO membership_settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v ?? ''));

/** رقم الإيصال التالي: بعد أكبر رقم مستخدم، أو رقم البداية من الإعدادات (لمتابعة دفتر السندات الورقي) */
export function nextNumber() {
  const max = q.get('SELECT MAX(number) n FROM membership_vouchers WHERE deleted_at IS NULL').n;
  const start = Number(getSetting('start_number', '1')) || 1;
  return Math.max(start, (max || 0) + 1);
}

/** "2026-11-05" → "1448/5/14 هـ" بتقويم أم القرى */
export function hijri(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura-nu-latn', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' })
      .formatToParts(new Date(`${iso}T12:00:00Z`));
    const p = (t) => parts.find((x) => x.type === t)?.value;
    return `${p('year')}/${p('month')}/${p('day')} هـ`;
  } catch { return ''; }
}

// ---------- المبلغ كتابةً ----------
const ONES = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة', 'عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'];
const TENS = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة'];
function below1000(n) {
  const h = Math.floor(n / 100); const r = n % 100;
  const parts = [];
  if (h) parts.push(HUNDREDS[h]);
  if (r) parts.push(r < 20 ? ONES[r] : (r % 10 ? `${ONES[r % 10]} و${TENS[Math.floor(r / 10)]}` : TENS[Math.floor(r / 10)]));
  return parts.join(' و');
}
/** وحدة بالعدد: ألف/ألفان/آلاف، مليون/مليونان/ملايين */
function scale(n, [one, two, few, many]) {
  if (n === 1) return one;
  if (n === 2) return two;
  if (n >= 3 && n <= 10) return `${below1000(n)} ${few}`;
  return `${below1000(n)} ${many}`;
}
export function numberWords(n) {
  n = Math.floor(Math.abs(Number(n) || 0));
  if (!n) return 'صفر';
  const m = Math.floor(n / 1e6); const t = Math.floor((n % 1e6) / 1000); const r = n % 1000;
  const parts = [];
  if (m) parts.push(scale(m, ['مليون', 'مليونان', 'ملايين', 'مليون']));
  if (t) parts.push(scale(t, ['ألف', 'ألفان', 'آلاف', 'ألف']));
  if (r) parts.push(below1000(r));
  return parts.join(' و');
}
/** 300 → "ثلاثمائة ريال فقط لا غير"، 150.5 → "مائة وخمسون ريالاً وخمسون هللة فقط لا غير" */
export function amountWords(amount) {
  const v = Math.round((Number(amount) || 0) * 100);
  const riyals = Math.floor(v / 100); const halalas = v % 100;
  const rWord = riyals % 100 >= 11 && riyals % 100 <= 99 ? 'ريالاً' : (riyals % 100 >= 3 && riyals % 100 <= 10 ? 'ريالات' : 'ريال');
  let s = `${numberWords(riyals)} ${rWord}`;
  if (halalas) s += ` و${numberWords(halalas)} هللة`;
  return `${s} فقط لا غير`;
}

// ---------- مطابقة السندات بكشف البنك ----------
const norm = (s) => String(s || '').normalize('NFKC').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').toLowerCase();
const words = (s) => new Set((norm(s).match(/[ء-يa-z]{3,}/g) || []).filter((w) => !['عبد', 'بنت', 'ابن', 'bin', 'abd'].includes(w)));
const dayNo = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);
export const MATCH_DAYS = 10; // فرق الأيام المسموح بين تاريخ السند (أو التحويل) وتاريخ الإيداع
const isAhliBank = (v) => !v.bank_name || /اهلي|أهلي|ahli|snb/i.test(v.bank_name);
const mentionsMembership = (b) => /عضوي|MEMBERSHIP/i.test(`${b.details} ${b.desc}`);

/** السندات التي يُتوقع إيداعها في الحساب (تحويل أو شيك على الأهلي) حول شهر الكشف */
export function vouchersAround(from, to) {
  if (!from || !to) return [];
  const a = new Date(Date.parse(`${from}T00:00:00Z`) - MATCH_DAYS * 86400000).toISOString().slice(0, 10);
  const b = new Date(Date.parse(`${to}T00:00:00Z`) + MATCH_DAYS * 86400000).toISOString().slice(0, 10);
  return q.all(`SELECT * FROM membership_vouchers WHERE deleted_at IS NULL AND method <> 'cash'
    AND COALESCE(NULLIF(pay_date, ''), date) BETWEEN ? AND ? ORDER BY number`, a, b).filter(isAhliBank);
}

/**
 * يطابق السندات بإيداعات البنك: نفس المبلغ، وأقرب تاريخ (حتى 10 أيام)، ويُفضَّل ما يذكر العضوية أو يتشابه اسمه.
 * يُرجع { matched: [{ v, b }], voucherOnly, bankOnly, forced: Map(مفتاح عملية البنك → 'membership') }
 */
export function matchMembership(vouchers, bankRows, { from, to } = {}) {
  const credits = bankRows.filter((r) => r.credit > 0);
  const cands = [];
  for (const v of vouchers) {
    const vd = v.pay_date || v.date; const vw = words(v.member_name);
    for (const b of credits) {
      if (Math.round(b.credit * 100) !== Math.round(v.amount * 100)) continue;
      const d = Math.abs(dayNo(vd) - dayNo(b.date));
      if (d > MATCH_DAYS) continue;
      let ov = 0; const bw = words(`${b.name} ${b.details}`); for (const w of vw) if (bw.has(w)) ov++;
      cands.push({ v, b, score: ov * 10 + (mentionsMembership(b) ? 5 : 0) - d * 0.3 });
    }
  }
  cands.sort((a, b) => b.score - a.score || a.v.number - b.v.number);
  const usedV = new Set(); const usedB = new Set(); const matched = [];
  for (const c of cands) {
    if (usedV.has(c.v.id) || usedB.has(c.b.key)) continue;
    usedV.add(c.v.id); usedB.add(c.b.key); matched.push({ v: c.v, b: c.b });
  }
  matched.sort((a, b) => a.b.date.localeCompare(b.b.date));
  const inPeriod = (v) => { const d = v.pay_date || v.date; return (!from || d >= from) && (!to || d <= to); };
  const voucherOnly = vouchers.filter((v) => !usedV.has(v.id) && inPeriod(v));
  const bankOnly = credits.filter((b) => !usedB.has(b.key) && mentionsMembership(b));
  const forced = new Map(matched.map((m) => [m.b.key, 'membership']));
  return { matched, voucherOnly, bankOnly, forced, total: Math.round(matched.reduce((s, m) => s + m.b.credit * 100, 0)) / 100 };
}
