// قراءة الفواتير الممسوحة (PDF أو صور) بالذكاء الاصطناعي (Claude) واستخراج بياناتها.
// الملف يُرسل إلى خدمة Anthropic للقراءة ثم يُحذف منها. لا يعمل إلا إذا وُضع ANTHROPIC_API_KEY في ملف .env
import fs from 'node:fs';
import Anthropic, { toFile } from '@anthropic-ai/sdk';
import { latinDigits } from './orderReader.js';

export const MODEL = 'claude-opus-5-5';
export const ASSOC_VAT = '310180511300003';
export const hasKey = () => !!process.env.ANTHROPIC_API_KEY;

// أنواع الملفات التي يقرأها Claude
const READABLE = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp']);
export const canRead = (mime) => READABLE.has(mime);

const ITEM = {
  type: 'object',
  additionalProperties: false,
  required: ['page', 'kind', 'supplier_name', 'supplier_vat', 'invoice_no', 'date', 'subtotal', 'vat', 'total', 'customer_name', 'customer_vat', 'description', 'notes', 'review', 'scan'],
  properties: {
    page: { type: 'integer', description: 'رقم الصفحة في الملف (يبدأ من 1). للصورة: 1' },
    kind: { type: 'string', enum: ['invoice', 'expense_record', 'duplicate', 'other'] },
    supplier_name: { type: 'string' },
    supplier_vat: { type: 'string', description: 'الرقم الضريبي للمورد (15 رقماً) أو فارغ' },
    invoice_no: { type: 'string' },
    date: { type: 'string', description: 'YYYY-MM-DD ميلادي، أو فارغ' },
    subtotal: { type: 'number', description: 'المبلغ قبل الضريبة، 0 إن لم يُذكر' },
    vat: { type: 'number', description: 'مبلغ ضريبة القيمة المضافة، 0 إن لم يُذكر' },
    total: { type: 'number', description: 'الإجمالي شامل الضريبة' },
    customer_name: { type: 'string', description: 'اسم العميل/المشتري كما هو مطبوع على الفاتورة، أو فارغ' },
    customer_vat: { type: 'string', description: 'الرقم الضريبي للعميل كما هو مطبوع، أو فارغ' },
    description: { type: 'string', description: 'وصف مختصر لما اشتُري (2-5 كلمات بالعربية)' },
    notes: { type: 'string', description: 'ملاحظات للمراجعة: رقم باهت، اسم مقصوص، فاتورة على صفحتين، إلخ' },
    review: { type: 'boolean', description: 'true إذا يحتاج البند أن تراجعه المشرفة بنفسها (السبب في notes)' },
    scan: { type: 'string', enum: ['complete', 'start_only', 'end_only', 'cut', 'pages_missing'], description: 'هل الفاتورة مصورة كاملة؟ start_only: أولها فقط وآخرها (الإجمالي) خارج الصورة، end_only: آخرها فقط وأولها (اسم المورد/الرقم الضريبي) خارج الصورة، cut: مقصوصة من الجانب أو مغطاة جزئياً، pages_missing: صفحات منها ناقصة من الملف' },
  },
};
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: { items: { type: 'array', items: ITEM } },
};

const SYSTEM = `أنت مدقق حسابات تقرأ فواتير مشتريات ممسوحة ضوئياً لجمعية خيرية سعودية، وتستخرج بياناتها بدقة كما هي مطبوعة.
القواعد:
- عنصر واحد لكل فاتورة. إذا امتدت فاتورة على صفحتين فهي عنصر واحد (page = أول صفحة) واذكر ذلك في notes.
- "محضر صرف" مكتوب باليد (مصروفات بلا فاتورة): كل بند فيه عنصر منفصل kind = "expense_record"، المبلغ في total، والبيان في description، والتاريخ إن وُجد.
- صفحة مكررة لفاتورة أو محضر سبق: kind = "duplicate" مع ذكر الصفحة الأصلية في notes، ولا تكرر بياناتها.
- صفحة ليست فاتورة ولا محضراً (غلاف، قائمة مشتريات مكتوبة، إيصال تحويل بنكي): kind = "other" مع وصف في notes.
- customer_name و customer_vat: اسم المشتري ورقمه الضريبي كما هما مطبوعان على الفاتورة فقط. الفاتورة الضريبية المبسطة التي لا تذكر المشتري: اتركهما فارغين.
- الأرقام بالأرقام اللاتينية. المبالغ كما هي في الفاتورة بدون تقريب. لا تخمن رقماً غير مقروء: اكتب ما تراه وضع "?" مكان الرقم الباهت واذكره في notes.
- التاريخ الميلادي بصيغة YYYY-MM-DD. إذا كان التاريخ هجرياً فقط فاتركه فارغاً واكتبه في notes.
- scan: إذا الفاتورة غير مصورة كاملة (مقصوصة من أعلى أو أسفل، أو جزء منها مغطى، أو صفحة 1 من 3 بلا الباقي) اختر النوع واجعل review = true، وإلا complete.
- review = true فقط لما يحتاج مراجعة بشرية فعلاً، واكتب السبب في notes: مبلغ أو رقم غير مقروء، فاتورة ناقصة الصفحات، مسودة أو فاتورة غير نهائية، ضريبة لا تطابق 15%، شك في نوع البند. البند الواضح: review = false.`;

let client = null;
const getClient = () => (client ||= new Anthropic({ maxRetries: 3, timeout: 15 * 60 * 1000 }));

/** يقرأ ملفاً واحداً ويُرجع { items, usage }. يمكن استبدالها في الاختبارات */
async function claudeExtract({ path, name, mime }) {
  const c = getClient();
  const uploaded = await c.files.upload({ file: await toFile(fs.createReadStream(path), name, { type: mime }), expires_in_seconds: 3600 });
  try {
    const block = mime === 'application/pdf'
      ? { type: 'document', source: { type: 'file', file_id: uploaded.id } }
      : { type: 'image', source: { type: 'file', file_id: uploaded.id } };
    const msg = await c.beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: 'user', content: [block, { type: 'text', text: `استخرج كل الفواتير ومحاضر الصرف في هذا الملف (${name}).` }] }],
    }).finalMessage();
    if (msg.stop_reason === 'refusal') throw new Error('رفضت خدمة القراءة هذا الملف');
    if (msg.stop_reason === 'max_tokens') throw new Error('الملف كبير جداً للقراءة مرة واحدة، قسّميه لملفات أصغر');
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const data = JSON.parse(text);
    return { items: data.items || [], usage: { input: msg.usage?.input_tokens || 0, output: msg.usage?.output_tokens || 0 }, model: msg.model };
  } finally {
    await c.files.delete(uploaded.id).catch(() => {});
  }
}

let extractor = claudeExtract;
/** للاختبارات فقط: قارئ بديل لا يتصل بالإنترنت */
export function setExtractor(fn) { extractor = fn || claudeExtract; }

// ---------- تنظيف النتائج وتحديد الفاتورة الضريبية ----------
const digits = (s) => latinDigits(s).replace(/\D/g, '');
const normAr = (s) => String(s || '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ً-ْـ]/g, '').replace(/\s+/g, ' ');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * فاتورة ضريبية = يظهر عليها اسم الجمعية (حماية الأسرة) ورقمها الضريبي كمشترٍ.
 * الفاتورة المبسطة بلا بيانات المشتري ليست ضريبية (لا تُسترد ضريبتها).
 */
export function isTaxInvoice(it) {
  // والمورد مسجل في الضريبة (رقم ضريبي من 15 رقماً): فاتورة مورد غير مسجل لا تُسترد ضريبتها
  return it.kind === 'invoice' && digits(it.customer_vat) === ASSOC_VAT && /حمايه ?(ال|ل)?اسره/.test(normAr(it.customer_name))
    &&/^3\d{14}$/.test(digits(it.supplier_vat));
}

const flag = (v) => v === true || v === 1 || v === '1' || v === 'true';
/** تصوير الفاتورة غير الكامل */
export const SCAN_LABELS = { start_only: 'مصوّر أولها فقط (آخرها مقصوص)', end_only: 'مصوّر آخرها فقط (أولها مقصوص)', cut: 'مقصوصة أو مغطاة جزئياً', pages_missing: 'صفحات منها ناقصة' };

export function cleanItems(items) {
  return (items || []).map((it) => {
    const x = {
      page: Number.isInteger(it.page) && it.page > 0 ? it.page : 1,
      kind: ['invoice', 'expense_record', 'duplicate', 'other'].includes(it.kind) ? it.kind : 'other',
      supplier_name: String(it.supplier_name || '').trim(),
      supplier_vat: digits(it.supplier_vat) || String(it.supplier_vat || '').trim(),
      invoice_no: latinDigits(it.invoice_no).trim(),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(it.date || '').trim()) ? String(it.date).trim() : '',
      subtotal: r2(it.subtotal), vat: r2(it.vat), total: r2(it.total),
      customer_name: String(it.customer_name || '').trim(),
      customer_vat: String(it.customer_vat || '').trim(),
      description: String(it.description || '').trim(),
      notes: String(it.notes || '').trim(),
      review: flag(it.review),
      scan: SCAN_LABELS[it.scan] ? it.scan : '',
      reviewed: flag(it.reviewed), // راجعتها المشرفة: لا تظهر في "تحتاج مراجعة" ولو تاريخها قبل العهدة
      // قبول المشرفة: فاتورة لا تطابق شروط الفاتورة الضريبية تُحسب ضريبية بقرارها
      tax_ok: flag(it.tax_ok),
    };
    x.tax_ok = x.kind === 'invoice' && x.tax_ok;
    x.tax = isTaxInvoice(x) || x.tax_ok;
    return x;
  });
}

/** يقرأ ملفاً: { items (منظفة), usage, model } */
export async function readInvoiceFile(file) {
  const out = await extractor(file);
  return { ...out, items: cleanItems(out.items) };
}
