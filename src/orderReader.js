// قراءة بيانات "اعتماد أمر صرف" من ملف PDF تلقائياً (على الجهاز نفسه، بدون إرسال الملف لأي خدمة خارجية)
// الحقول في النموذج: اسم الجهة، سبب الصرف، المبلغ، تاريخ العملية
import fs from 'node:fs';

let pdfjs = null;
async function loadPdfjs() {
  if (!pdfjs) pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs;
}

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
export function latinDigits(s) {
  return String(s || '')
    .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(FA_DIGITS.indexOf(d)))
    .replace(/٫/g, '.').replace(/٬/g, ',');
}

/** سطور نص ملف PDF، مرتبة من الأعلى للأسفل، وكل سطر من اليمين لليسار */
export async function pdfLines(filePath, { maxPages = 3 } = {}) {
  const { getDocument } = await loadPdfjs();
  const data = new Uint8Array(fs.readFileSync(filePath));
  const doc = await getDocument({ data, disableFontFace: true, useSystemFonts: false, isEvalSupported: false, verbosity: 0 }).promise;
  const lines = [];
  try {
    for (let p = 1; p <= Math.min(doc.numPages, maxPages); p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const rows = [];
      for (const it of content.items) {
        const str = (it.str || '').normalize('NFKC');
        if (!str.trim()) continue;
        const [, , , , x, y] = it.transform;
        let row = rows.find((r) => Math.abs(r.y - y) <= 3);
        if (!row) { row = { y, items: [] }; rows.push(row); }
        row.items.push({ x, str });
      }
      rows.sort((a, b) => b.y - a.y);
      for (const r of rows) lines.push(r.items.sort((a, b) => b.x - a.x).map((i) => i.str.trim()).join(' ').replace(/\s+/g, ' ').trim());
    }
  } finally {
    await doc.destroy();
  }
  return lines;
}

const LABELS = {
  payee: [/اسم\s*الجه[ةه]/, /الجه[ةه]\s*المستفيد[ةه]/, /اسم\s*المستفيد/],
  reason: [/سبب\s*الصرف/],
  amount: [/المبلغ/],
  date: [/تاريخ\s*العملي[ةه]/, /تاريخ\s*الصرف/, /التاريخ/],
};

/** يحاول إيجاد قيمة الحقل في السطور (يدعم النص المعكوس الذي تنتجه بعض ملفات PDF العربية) */
function valueFor(lines, patterns, accept = (v) => v) {
  for (const re of patterns) {
    for (const raw of lines) {
      for (const line of [raw, [...raw].reverse().join('')]) {
        const m = line.match(re);
        if (!m) continue;
        const value = (line.slice(0, m.index) + ' ' + line.slice(m.index + m[0].length)).replace(/^[\s:：\-–]+|[\s:：\-–]+$/g, '').replace(/\s+/g, ' ');
        const parsed = value ? accept(value) : null;
        if (parsed != null && parsed !== '') return parsed;
      }
    }
  }
  return null;
}

/** "3,000 ريال" → 3000 */
export function parseMoney(s) {
  const m = latinDigits(s).replace(/,(?=\d{3}\b)/g, '').match(/\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

/** "2026/8/27" أو "27/8/2026" أو "٢٠٢٦/٨/٢٧" → "2026-08-27" */
export function parseDate(s) {
  const t = latinDigits(s);
  let m = t.match(/(\d{4})\s*[/\-.]\s*(\d{1,2})\s*[/\-.]\s*(\d{1,2})/);
  let y; let mo; let d;
  if (m) [, y, mo, d] = m;
  else if ((m = t.match(/(\d{1,2})\s*[/\-.]\s*(\d{1,2})\s*[/\-.]\s*(\d{4})/))) [, d, mo, y] = m;
  else return '';
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const dt = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(dt.getTime()) || dt.getUTCMonth() + 1 !== Number(mo) ? '' : iso;
}

/** يستخرج حقول أمر الصرف من سطور النص */
export function parseOrderLines(lines) {
  // النص الطويل (مثل "برجاء التكرم ... بصرف المبلغ") ليس قيمة حقل
  const shortText = (v) => (v.length <= 120 && !/برجاء|يلزم|حساب الجمعي/.test(v) ? v : null);
  const fields = {
    payee: valueFor(lines, LABELS.payee, shortText),
    expense_reason: valueFor(lines, LABELS.reason, shortText),
    amount: valueFor(lines, LABELS.amount, (v) => { const n = parseMoney(v); return n > 0 ? n : null; }),
    expense_date: valueFor(lines, LABELS.date, (v) => parseDate(v) || null),
  };
  for (const k of Object.keys(fields)) if (fields[k] == null) delete fields[k];
  return fields;
}

/** يقرأ ملف أمر الصرف. يُرجع الحقول التي وجدها فقط (قد تكون فارغة إن كان الملف صورة ممسوحة) */
export async function readPaymentOrder(filePath) {
  const head = Buffer.alloc(5);
  const fd = fs.openSync(filePath, 'r');
  try { fs.readSync(fd, head, 0, 5, 0); } finally { fs.closeSync(fd); }
  if (head.toString('latin1') !== '%PDF-') return { fields: {}, reason: 'not_pdf' };
  try {
    const lines = await pdfLines(filePath);
    if (!lines.length) return { fields: {}, reason: 'no_text' };
    return { fields: parseOrderLines(lines), reason: null };
  } catch {
    return { fields: {}, reason: 'unreadable' };
  }
}
