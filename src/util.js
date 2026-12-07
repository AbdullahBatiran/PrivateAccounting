import { config } from './config.js';

export const MONTHS_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر',
];

export const ROLE_LABELS = { admin: 'مشرف', uploader: 'مستخدم رفع' };

export const KIND_LABELS = { image: 'صورة', pdf: 'PDF', excel: 'Excel', csv: 'CSV', word: 'Word' };

const dtParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: config.timeZone,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

function parts(iso) {
  const d = iso instanceof Date ? iso : new Date(iso);
  const p = Object.fromEntries(dtParts.formatToParts(d).map((x) => [x.type, x.value]));
  if (p.hour === '24') p.hour = '00';
  return p;
}

/** التاريخ والوقت بالتوقيت المحلي للتطبيق: 2026-03-14 09:30 */
export function fmtDateTime(iso) {
  if (!iso) return '';
  const p = parts(iso);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

export function fmtDate(iso) {
  if (!iso) return '';
  const p = parts(iso);
  return `${p.year}-${p.month}-${p.day}`;
}

/** الشهر الحالي بصيغة YYYY-MM حسب توقيت التطبيق */
export function currentPeriod() {
  const p = parts(new Date());
  return `${p.year}-${p.month}`;
}

export function isValidPeriod(s) {
  return typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}

/** سنوات عمل النظام (مثلاً 2027..2030) */
export function systemYears() {
  const out = [];
  for (let y = config.startYear; y <= config.endYear; y++) out.push(y);
  return out;
}

/** هل الشهر ضمن سنوات عمل النظام؟ */
export function inSystemRange(period) {
  return isValidPeriod(period) && Number(period.slice(0, 4)) >= config.startYear && Number(period.slice(0, 4)) <= config.endYear;
}

/** الأشهر المتاحة للإدخال الآن: ضمن سنوات النظام وحتى الشهر الحالي، الأحدث أولاً */
export function openPeriods() {
  const cur = currentPeriod();
  const out = [];
  for (let p = `${config.endYear}-12`; p >= `${config.startYear}-01`; p = shiftPeriod(p, -1)) {
    if (p <= cur) out.push(p);
  }
  return out;
}

/** السنة الافتراضية للعرض: السنة الحالية إن كانت ضمن النظام، وإلا أقرب سنة له */
export function defaultYear() {
  const y = Number(currentPeriod().slice(0, 4));
  return Math.min(Math.max(y, config.startYear), config.endYear);
}

/** "2026-03" → "مارس 2026" */
export function fmtPeriod(period) {
  if (!isValidPeriod(period)) return period || '';
  const [y, m] = period.split('-');
  return `${MONTHS_AR[Number(m) - 1]} ${y}`;
}

export function shiftPeriod(period, delta) {
  const [y, m] = period.split('-').map(Number);
  const idx = y * 12 + (m - 1) + delta;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

export function fmtSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} بايت`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} ك.ب`;
  return `${(bytes / 1024 / 1024).toFixed(1)} م.ب`;
}

export function fmtAmount(n) {
  if (n == null || n === '') return '';
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function toInt(v, fallback = null) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

export function str(v, max = 1000) {
  if (v == null) return '';
  return String(Array.isArray(v) ? v[0] : v).trim().slice(0, max);
}

/** يبني رابطاً مع معاملات الاستعلام، متجاهلاً القيم الفارغة */
export function buildUrl(base, params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `${base}?${s}` : base;
}

/** رقم العمود → حرف Excel (0 → A) */
export function XLSXcol(c) {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** مساعدات متاحة داخل كل القوالب */
export const viewHelpers = {
  fmtDateTime, fmtDate, fmtPeriod, fmtSize, fmtAmount, buildUrl, XLSXcol,
  MONTHS_AR, ROLE_LABELS, KIND_LABELS, systemStart: config.startYear, systemEnd: config.endYear,
};

/** يقرأ مبلغاً (يقبل الأرقام العربية والفواصل). يُرجع null للفارغ، و NaN للخطأ */
export function parseAmount(v) {
  const s = str(v, 30)
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/٫/g, '.')
    .replace(/[,٬\s]/g, '');
  if (s === '') return null;
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}
