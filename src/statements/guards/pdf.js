// قراءة رأس فاتورة الصقور من ملف PDF إن كان فيه نص (الفواتير الممسوحة ضوئياً لا نص فيها فتُدخل يدوياً)
import { pdfLines, latinDigits } from '../../orderReader.js';

const num = (s) => { const n = Number(String(s).replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
const AMT = '([\\d,]+(?:\\.\\d{1,2})?)';

/** يستخرج من سطور النص: رقم الفاتورة والتاريخ والنوع وطريقة السداد والمبالغ (ما يُعثر عليه فقط) */
export function parseInvoiceText(lines) {
  const variants = [];
  for (const l of lines) { const s = latinDigits(l); variants.push(s, [...s].reverse().join('')); }
  const text = variants.join('\n');
  const find = (res, pick = (m) => m[1]) => { for (const re of res) { const m = text.match(re); if (m) return pick(m); } return null; };
  const out = {};
  const no = find([/رقم\s*الفاتورة\s*[:#]?\s*(\d{2,})/, /Invoice\s*(?:No|Number|#)\.?\s*[:#]?\s*(\d{2,})/i, /فاتورة\s*رقم\s*[:#]?\s*(\d{2,})/]);
  if (no) out.inv_no = no;
  const date = find([/(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})/], (m) => `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`)
    || find([/(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})/], (m) => `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`);
  if (date) out.inv_date = date;
  const sub = find([new RegExp(`(?:الإجمالي|الاجمالي|المجموع)\\s*(?:غير\\s*شامل|قبل)\\s*(?:ال)?ضريبة[^\\d\\n]*${AMT}`), new RegExp(`(?:Sub\\s*total|Total\\s*\\(?Excl(?:uding)?\\.?\\s*VAT)[^\\d\\n]*${AMT}`, 'i')]);
  if (sub != null) out.subtotal = num(sub);
  const vat = find([new RegExp(`(?:مجموع\\s*|إجمالي\\s*)?ضريبة\\s*القيمة\\s*المضافة(?:\\s*\\(?15\\s*%\\)?)?[^\\d\\n]*${AMT}`), new RegExp(`(?:Total\\s*VAT|VAT\\s*Amount)(?:\\s*\\(?15\\s*%\\)?)?[^\\d\\n]*${AMT}`, 'i')]);
  if (vat != null) out.vat = num(vat);
  const tot = find([new RegExp(`(?:الإجمالي|الاجمالي)\\s*(?:شامل|المستحق|النهائي)[^\\d\\n]*${AMT}`), new RegExp(`المبلغ\\s*المستحق[^\\d\\n]*${AMT}`), new RegExp(`(?:Total\\s*Amount\\s*Due|Grand\\s*Total|Total\\s*\\(?Incl)[^\\d\\n]*${AMT}`, 'i')]);
  if (tot != null) out.total = num(tot);
  if (/مراقبة/.test(text)) out.inv_type = 'حراسات أمنية ومراقبة اجتماعية';
  else if (/نظافة/.test(text)) out.inv_type = 'عاملات نظافة';
  else if (/حراس/.test(text)) out.inv_type = 'حراسات أمنية';
  if (/نقد/.test(text)) out.terms = 'نقدًا';
  else if (/آجل|اجل/.test(text)) out.terms = 'آجل';
  return out;
}

/** null إن لم يكن في الملف نص (ممسوح ضوئياً) أو تعذّرت قراءته */
export async function readInvoicePdf(file) {
  let lines;
  try { lines = await pdfLines(file, { maxPages: 2 }); } catch { return null; }
  if (lines.join('').replace(/\s/g, '').length < 20) return null;
  const out = parseInvoiceText(lines);
  return Object.keys(out).length ? out : null;
}
