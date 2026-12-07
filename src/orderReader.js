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

const ARABIC = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/;

/**
 * يبني سطراً من عناصر نص في نفس الارتفاع حسب مواقعها:
 * العناصر المتلاصقة (حرف بحرف، أو رقم مقسوم مثل "471" و"9") تُجمع كلمة واحدة، والعربية تُقرأ من اليمين،
 * والأرقام والإنجليزية من اليسار، ثم الكلمات من اليمين لليسار (والإنجليزية المتتالية بترتيبها الطبيعي).
 */
export function buildLine(items) {
  const its = items.filter((i) => i.str && i.str.trim()).map((i) => ({ ...i, w: i.w || 0 })).sort((a, b) => a.x - b.x);
  if (!its.length) return '';
  const runs = [];
  let cur = [its[0]];
  for (let k = 1; k < its.length; k++) {
    const prev = cur[cur.length - 1]; const it = its[k];
    const size = Math.max(prev.size || 0, it.size || 0) || 8;
    const gap = it.x - (prev.x + prev.w);
    // متلاصقان: مسافة صغيرة جداً (أقل من ربع حجم الخط) ولا مسافة داخل النص نفسه
    if (prev.w > 0 && gap < size * 0.22 && !/\s$/.test(prev.str) && !/^\s/.test(it.str)) cur.push(it);
    else { runs.push(cur); cur = [it]; }
  }
  runs.push(cur);
  const words = runs.map((run) => {
    const ar = run.some((i) => ARABIC.test(i.str));
    // العربية المرسومة حرفاً حرفاً: ترتيب العناصر من اليمين؛ الأرقام والإنجليزية من اليسار
    const ordered = ar && run.length > 1 && run.every((i) => !/[0-9٠-٩]/.test(i.str) || ARABIC.test(i.str)) ? [...run].reverse() : run;
    return { x: run[0].x, ar, text: ordered.map((i) => i.str).join('').replace(/\s+/g, ' ').trim() };
  }).filter((w) => w.text);
  // ترتيب الكلمات من اليمين لليسار، مع إبقاء الكلمات غير العربية المتتالية بترتيبها من اليسار
  const rtl = words.sort((a, b) => b.x - a.x);
  const out = [];
  for (let k = 0; k < rtl.length;) {
    if (!rtl[k].ar) {
      let e = k; while (e + 1 < rtl.length && !rtl[e + 1].ar) e++;
      out.push(...rtl.slice(k, e + 1).reverse().map((w) => w.text));
      k = e + 1;
    } else { out.push(rtl[k].text); k++; }
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * إصلاح "لا" و"الله" المقلوبة بالنص فقط (للملفات التي لم تُصلح من حروف الخط):
 * "اال"→"الا"، "األ"→"الأ"، "نجالء"→"نجلاء"، "عبدهللا"→"عبدالله"، و"الاحساء"→"الأحساء".
 * كل هذه التراكيب لا تأتي في نص عربي صحيح، فلا تغيّر النص السليم.
 */
export function fixLamAlef(s) {
  return String(s || '')
    .replace(/هللا/g, 'الله')
    .replace(/ا([اأإآ])ل/g, 'ال$1')
    .replace(/الء(?=$|[\s.,،:)])/g, 'لاء')
    .replace(/(^|[\s(/:،-])(و|ب|ل|ف)?ال[اإ]حسا?ء?(?=$|[\s.,،:)/-])/g, '$1$2الأحساء');
}

/** الحروف الفارسية والتطويل التي تظهر في بعض الملفات: ی→ي، ک→ك، ھ→ه، ـ تُحذف */
export const normArabic = (s) => fixLamAlef(String(s || '').replace(/[یى](?=\S)/g, 'ي').replace(/ی/g, 'ي').replace(/ک/g, 'ك').replace(/ھ/g, 'ه').replace(/ـ/g, ''));

/**
 * بعض الملفات (من Word غالباً) تكتب "لا" و"لأ" و"الله" حرفاً واحداً في الخط، والقارئ يقلب السطر العربي
 * حرفاً حرفاً فيصير "لا"→"ال" (نجلاء→نجالء) و"الله"→"هللا". هنا نعيد القلب على مستوى حروف الخط:
 * نجد النص في تسلسل الحروف المرسومة ونقلبه حرفاً حرفاً من الخط، فيبقى "لا" كما هو.
 */
function glyphFixer(ops, OPS) {
  let G = ''; const multi = []; // multi: بدايات ونهايات الحروف المركبة في G
  for (let i = 0; i < ops.fnArray.length; i++) {
    if (ops.fnArray[i] !== OPS.showText) continue;
    for (const g of ops.argsArray[i][0] || []) {
      if (!g || typeof g !== 'object') continue;
      const u = String(g.unicode || '').normalize('NFKC');
      if (u.length > 1 && ARABIC.test(u)) multi.push([G.length, G.length + u.length]);
      G += u;
    }
  }
  if (!multi.length) return (s) => s;
  const inMulti = new Map(); for (const [a, b] of multi) inMulti.set(a, b);
  let cursor = 0;
  /** النص المرئي من G بين a و b مقلوباً حرفاً حرفاً من الخط */
  const flip = (a, b) => {
    const toks = [];
    for (let k = a; k < b;) { const e = Math.min(inMulti.get(k) || k + 1, b); toks.push(G.slice(k, e)); k = e; }
    return toks.reverse().join('');
  };
  const find = (v) => { let at = G.indexOf(v, cursor); if (at < 0) at = G.indexOf(v); return at; };
  return (str) => {
    if (!ARABIC.test(str) || /[0-9A-Za-z٠-٩]/.test(str)) return str; // الأرقام والإنجليزية لا تُقلب حرفاً حرفاً
    const v = [...str].reverse().join('');
    const at = find(v);
    if (at >= 0) { cursor = at + v.length; return flip(at, at + v.length); }
    // الكلمات كل واحدة على حدة (القارئ قد يضيف أو يحذف مسافات بين الكلمات)
    return str.split(' ').reverse().map((w) => {
      const wv = [...w].reverse().join('');
      const p = wv.length > 1 ? find(wv) : -1;
      if (p < 0) return w;
      cursor = p + wv.length;
      return flip(p, p + wv.length);
    }).reverse().join(' ');
  };
}
/** عناصر مكررة في نفس الموضع (طباعة الكلمة فوق نفسها لتبدو عريضة) */
function dedupeItems(items) {
  const out = [];
  for (const it of items) if (!out.some((o) => o.str === it.str && Math.abs(o.x - it.x) < 1.5)) out.push(it);
  return out;
}

/** سطور نص ملف PDF، مرتبة من الأعلى للأسفل، وكل سطر من اليمين لليسار */
export async function pdfLines(filePath, { maxPages = 3 } = {}) {
  const { getDocument, OPS } = await loadPdfjs();
  const data = new Uint8Array(fs.readFileSync(filePath));
  const doc = await getDocument({ data, disableFontFace: true, useSystemFonts: false, isEvalSupported: false, verbosity: 0 }).promise;
  const lines = [];
  try {
    for (let p = 1; p <= Math.min(doc.numPages, maxPages); p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      let fix = (s) => s;
      try { fix = glyphFixer(await page.getOperatorList(), OPS); } catch { /* يُكمل بإصلاح النص فقط */ }
      const rows = [];
      for (const it of content.items) {
        const str = fix((it.str || '').normalize('NFKC'));
        if (!str.trim()) continue;
        const [a, b, , d, x, y] = it.transform;
        const size = Math.hypot(a, b) || Math.abs(d) || 8;
        let row = rows.find((r) => Math.abs(r.y - y) <= Math.max(2, size * 0.35));
        if (!row) { row = { y, items: [] }; rows.push(row); }
        row.items.push({ x, w: it.width || 0, size, str });
      }
      rows.sort((a, b) => b.y - a.y);
      for (const r of rows) { const l = normArabic(buildLine(dedupeItems(r.items))); if (l) lines.push(l); }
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

// ---------- الفواتير (فواتير الشركات والمحلات) ----------
const ASSOC_VAT = '310180511300003';
const ASSOC_NAME = /حماي[ةه]\s*(ال)?اسر[ةه]|حماي[ةه]\s*الأسر[ةه]|family\s*(safety|protection)/i;
// عناوين الإجمالي النهائي بالأولوية (الأقوى أولاً)
const TOTAL_LABELS = [
  /الإجمالي\s*النهائي|الاجمالي\s*النهائي/,
  /(المجموع|الإجمالي|الاجمالي|المبلغ)[^\d]{0,18}(شامل|يشمل|متضمن|مع|بعد)\s*(ال)?(ضريب|القيم)|الإجمالي\s*الكلي|الاجمالي\s*الكلي/,
  /الإجمالي\s*المستحق|الاجمالي\s*المستحق|المبلغ\s*المستحق|صافي\s*(المبلغ|الفاتور[ةه]|القيم[ةه])|المبلغ\s*الإجمالي|المبلغ\s*الاجمالي/,
  /total\s*\(?\s*(including|incl\.?|inc\.?)\s*vat|grand\s*total|net\s*total|total\s*due|amount\s*due|invoice\s*total|total\s*amount/i,
  /الإجمالي|الاجمالي|المجموع|الصافي/, /\btotal\b/i,
];
const NOT_TOTAL = /قبل\s*الضريب|غير\s*شامل|الخاضع|الفرعي|subtotal|sub\s*total|taxable|excl|ضريب[ةه]\s*القيم[ةه]|vat\s*amount|total\s*vat|الخصم|discount|الكمي[ةه]|qty/i;
const DATE_LABELS = [/تاريخ\s*الفاتور[ةه]|invoice\s*date|تاريخ\s*الإصدار|تاريخ\s*الاصدار|issue\s*date|تاريخ\s*التوريد/i, /تاريخ\s*(العملي[ةه]|الدفع|السداد|المعالج[ةه])|transaction\s*date|payment\s*date/i, /التاريخ|تاريخ|\bdate\b/i];
const SELLER_LABELS = /اسم\s*(المورد|البائع|المنشأ[ةه]|الشرك[ةه]|المؤسس[ةه])|المورد|البائع|seller|supplier|vendor|company\s*name/i;
const COMPANY_WORDS = /شرك[ةه]|مؤسس[ةه]|فندق|مطعم|مطاعم|مكتب[ةه]|مركز|صيدلي[ةه]|متجر|محل|أسواق|اسواق|تموينات|مخبز|مخابز|للتجار[ةه]|التجاري[ةه]|للخدمات|للمقاولات|مصنع|معرض|مجمع|شقق|company|co\.|est\.|establishment|hotel|trading|services|store|pharmacy|restaurant/i;
const NOISE = /فاتور[ةه]|invoice|tax|ضريبي|العنوان|address|المملك[ةه]|kingdom|السجل|c\.?r|vat|رقم|number|هاتف|جوال|phone|mobile|email|www|http|ص\.?ب|p\.?o|page|صفح[ةه]|العميل|customer|bill\s*to|^\d/i;

/** سطر عناوين أعمدة جدول الأصناف (ليس سطر إجمالي) */
const HEADER_ROW = (l) => (l.match(/الكمي[ةه]|السعر|الوصف|الصنف|نسب[ةه]\s*الضريب|\bqty\b|quantity|price|description|tax\s*rate|unit/gi) || []).length >= 3;
const ADDRESS = /(^|\s)حي\s|شارع|طريق|district|street|road|\bst\.|مبنى|building|الرمز\s*البريدي|postal|ص\.?\s*ب|p\.?\s*o\.?\s*box|المملك[ةه]|kingdom|saudi|جوال|هاتف|mobile|phone|tel|fax|email|@|www\.|http|سجل|c\.?r\.?\b|ترخيص|license|السجل|الرقم\s*الضريبي|vat/i;

/** المبالغ في نص سطر (بالأرقام اللاتينية) */
function moneyIn(s) {
  return [...latinDigits(s).replace(/(\d),(?=\d{3}\b)/g, '$1').matchAll(/-?\d+(?:\.\d{1,3})?/g)].map((m) => Math.abs(Number(m[0]))).filter((n) => n > 0 && n < 1e8);
}
const hasDecimals = (s) => /\d[.,]\d{2}\b/.test(latinDigits(s));

/** الإجمالي النهائي: قيمة أقوى عنوان (في نفس السطر أو السطرين التاليين) */
export function findTotal(lines) {
  for (const re of TOTAL_LABELS) {
    const cands = [];
    lines.forEach((line, i) => {
      if (!re.test(line) || NOT_TOTAL.test(line.replace(re, '')) || HEADER_ROW(line)) return;
      // القيمة في نفس السطر، وإلا في السطرين التاليين (بعض الفواتير تكتب الرقم تحت العنوان)
      for (const l of [line, lines[i + 1], lines[i + 2]].filter(Boolean)) {
        if (l !== line && (NOT_TOTAL.test(l) || (TOTAL_LABELS.some((r) => r.test(l)) && !moneyIn(l).length))) break;
        const nums = moneyIn(l.replace(/\b(?:15|5)\s*%|%\s*(?:15|5)\b/g, ''));
        if (nums.length) { cands.push({ v: l === line ? Math.max(...nums) : nums[0], dec: hasDecimals(l) }); break; }
      }
    });
    if (cands.length) return Math.max(...cands.map((c) => c.v));
  }
  return null;
}

/** تاريخ الفاتورة (ميلادي) */
export function findDate(lines) {
  for (const re of DATE_LABELS) {
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      for (const l of [lines[i], lines[i + 1]].filter(Boolean)) {
        const d = parseDate(l);
        if (d && Number(d.slice(0, 4)) >= 2000) return d;
      }
    }
  }
  // بدون عنوان: أول تاريخ ميلادي في الملف
  for (const l of lines) { const d = parseDate(l); if (d && Number(d.slice(0, 4)) >= 2000) return d; }
  return null;
}

/** نص عربي/إنجليزي لاسم جهة: يُنظف من الأرقام والعناوين */
function cleanName(s) {
  const t = String(s || '').replace(SELLER_LABELS, '').replace(/[:：|]/g, ' ')
    .replace(/\b\d[\d\s,./-]*\b/g, ' ').replace(/\s+/g, ' ').trim();
  // الجزء العربي أولاً إن وُجد (الاسم الإنجليزي المكرر يُحذف)
  const ar = t.split(/\s+/).filter((w) => ARABIC.test(w)).join(' ');
  return (ar.length >= 3 ? ar : t).slice(0, 100).trim();
}

/** النص المكرر (بعض الملفات تطبع الكلمة عدة مرات لتبدو عريضة): "نجراننجران" → "نجران" */
function dedupeRepeats(s) {
  let words = String(s).split(' ').map((w) => { const m = w.match(/^(.{2,}?)\1+$/u); return m ? m[1] : w; }).filter((w, i, a) => w !== a[i - 1]);
  // عبارة مكررة: "برج الأعمال للوحدات برج الأعمال للوحدات" → مرة واحدة
  for (let n = Math.floor(words.length / 2); n >= 2; n--) {
    if (words.length % n === 0 && words.every((w, i) => w === words[i % n])) { words = words.slice(0, n); break; }
  }
  return words.join(' ');
}
const NOT_NAME = /^اسم$|^(ال)?(إجمالي|اجمالي|مجموع|المبلغ|الضريب|تفاصيل|بيانات|معلومات|سند|إيصال|ايصال|عقد|كشف|فاتور|العميل|المشتري|الوصف|التاريخ|رقم)|transaction|details|receipt|reciept|voucher|location|statement|contract|total|amount|customer|buyer/i;
const GARBLED = (s) => (String(s).match(/[*&"%+#ٮ]/g) || []).length >= 2;

/**
 * اسم المورد: سطر "اسم المورد/البائع"، وإلا أفضل سطر في رأس الفاتورة (قبل رقم المورد الضريبي):
 * يُفضَّل ما فيه كلمة منشأة (شركة، مؤسسة، فندق…) ويُستبعد العنوان والهاتف والجمعية نفسها.
 */
export function findSeller(lines) {
  lines = lines.map(dedupeRepeats);
  const ok = (s) => !!s && s.length >= 3 && !ASSOC_NAME.test(s) && !NOT_NAME.test(s) && !GARBLED(s) && (ARABIC.test(s) || /[a-z]{3}/i.test(s));
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!/اسم\s*(المورد|البائع|المنشأ[ةه]|الشرك[ةه]|المؤسس[ةه])|seller\s*name|supplier\s*name|vendor\s*name/i.test(l) || ASSOC_NAME.test(l) || /معلومات|إضافي|اضافي|additional/i.test(l)) continue;
    const v = cleanName(l) || cleanName(lines[i + 1]);
    if (ok(v) && !ADDRESS.test(v)) return v;
  }
  // الرقم الضريبي للمورد (15 رقماً يبدأ وينتهي بـ 3، غير رقم الجمعية): الاسم في رأس الفاتورة قبله
  const vatLine = lines.findIndex((l) => { const m = latinDigits(l).match(/\b3\d{13}3\b/g); return m && m.some((v) => v !== ASSOC_VAT); });
  const assocAt = lines.findIndex((l) => ASSOC_NAME.test(l));
  const end = vatLine >= 0 ? vatLine + 1 : Math.min(assocAt >= 0 ? assocAt : 6, 6);
  const cands = [];
  lines.slice(0, end).forEach((l, i) => {
    if (ASSOC_NAME.test(l) || /فاتور[ةه]|invoice|receipt|إيصال|ايصال|سند/i.test(l) && !COMPANY_WORDS.test(l.replace(/فاتور[ةه]\s*ضريبي[ةه](\s*مبسط[ةه])?/, ''))) return;
    const v = cleanName(l.replace(/فاتور[ةه]\s*ضريبي[ةه](\s*مبسط[ةه])?|tax\s*invoice/gi, ''));
    if (!ok(v)) return;
    let score = 0;
    if (COMPANY_WORDS.test(l)) score += 3;
    if (ADDRESS.test(l)) score -= 4;
    if (/\d{3,}/.test(latinDigits(l))) score -= 2;
    if (!ARABIC.test(v)) score -= 1;
    if (v.split(' ').length > 8) score -= 2;
    score -= i * 0.15; // الأعلى في الصفحة أولى
    cands.push({ v, score });
  });
  cands.sort((a, b) => b.score - a.score);
  return cands.length && cands[0].score > -2 ? cands[0].v : null;
}

/** حقول فاتورة شركة: اسم الشركة، المبلغ الإجمالي، التاريخ */
export function parseInvoiceLines(lines) {
  const fields = { payee: findSeller(lines), amount: findTotal(lines), expense_date: findDate(lines) };
  for (const k of Object.keys(fields)) if (fields[k] == null || fields[k] === '') delete fields[k];
  return fields;
}

/** نوع الملف من نصه: أمر صرف الجمعية أو فاتورة */
const isPaymentOrder = (lines) => lines.some((l) => /أمر\s*صرف|امر\s*صرف|برجاء\s*التكرم/.test(l)) && lines.some((l) => /اسم\s*الجه/.test(l));

/**
 * يقرأ ملفاً مرفوعاً (أمر صرف أو فاتورة) ويُرجع الحقول التي وجدها فقط.
 * kind: نوع فرع الرفع (order لأوامر الصرف). الملف يُقرأ على الجهاز نفسه.
 */
export async function readDocument(filePath, kind = 'order') {
  const head = Buffer.alloc(5);
  const fd = fs.openSync(filePath, 'r');
  try { fs.readSync(fd, head, 0, 5, 0); } finally { fs.closeSync(fd); }
  if (head.toString('latin1') !== '%PDF-') return { fields: {}, reason: 'not_pdf' };
  try {
    const lines = await pdfLines(filePath, { maxPages: 12 });
    if (!lines.length) return { fields: {}, reason: 'no_text' };
    const order = isPaymentOrder(lines);
    const fields = order ? parseOrderLines(lines) : parseInvoiceLines(lines);
    // أمر صرف ناقص: يُكمل من قراءة الفاتورة
    if (order) for (const [k, v] of Object.entries(parseInvoiceLines(lines))) if (fields[k] == null && k !== 'payee') fields[k] = v;
    return { fields, reason: null, doc: order ? 'order' : 'invoice' };
  } catch {
    return { fields: {}, reason: 'unreadable' };
  }
}

/** يقرأ ملف أمر الصرف (للتوافق) */
export const readPaymentOrder = (filePath) => readDocument(filePath, 'order');
