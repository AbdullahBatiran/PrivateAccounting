// قراءة كشف "عمليات البلاد نت للأعمال" (بنك البلاد، PDF من JasperReports) على الجهاز نفسه
// النص يُستخرج بمواضعه (pdfjs) ثم تُبنى صفوف العمليات بتجميع العناصر حول تاريخ كل عملية.
// العربية في هذه الملفات محفوظة بأشكال العرض (presentation forms) وأحياناً بترتيب العرض المرئي:
// تُوحَّد بـ NFKC، ويُعاد ترتيب الأجزاء المفصولة بـ # في العناصر التي يغلب عليها العربي.

let pdfjs = null;
async function loadPdfjs() {
  if (!pdfjs) pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs;
}

const AR_RE = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/;
const AR_COUNT_RE = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/g;
const PRES_RE = /[ﹰ-﻿]/;

// أشكال البداية والوسط في أشكال العرض العربية (للحروف ذات الأشكال الأربعة): القاعدة + 2 و + 3
const FOUR_FORM_BASES = [0xfe89, 0xfe8f, 0xfe95, 0xfe99, 0xfe9d, 0xfea1, 0xfea5, 0xfeb1, 0xfeb5, 0xfeb9, 0xfebd, 0xfec1, 0xfec5, 0xfec9, 0xfecd, 0xfed1, 0xfed5, 0xfed9, 0xfedd, 0xfee1, 0xfee5, 0xfee9, 0xfef1];
const JOINING = new Set(FOUR_FORM_BASES.flatMap((b) => [b + 2, b + 3]));

/**
 * هل النص العربي بأشكال العرض مكتوب بالترتيب المرئي (معكوس)؟
 * في الترتيب المنطقي لا تنتهي الكلمة بشكل بداية/وسط، وفي المعكوس تنتهي به.
 */
function looksVisual(raw) {
  let rev = 0; let log = 0;
  for (const w of raw.split(/[^ﹰ-﻿]+/).filter((x) => x.length > 1)) {
    if (JOINING.has(w.charCodeAt(w.length - 1))) rev++;
    if (JOINING.has(w.charCodeAt(0))) log++;
  }
  return rev > log;
}

/** يعكس كل مقطع عربي متصل (كلمات عربية مع المسافات بينها) */
const reverseArabicRuns = (s) => s.replace(/[ﹰ-﻿؀-ۿ]+(?:\s+[ﹰ-﻿؀-ۿ]+)*/g, (m) => [...m].reverse().join(''));

/**
 * يصلح نص عنصر واحد من PDF:
 * - إن كانت العربية بالترتيب المرئي تُعكس حروفها.
 * - NFKC لتحويل أشكال العرض إلى حروف عادية.
 * - العناصر التي يغلب عليها العربي (30% فأكثر) تأتي أجزاؤها المفصولة بـ # بترتيب معكوس، فتُعاد.
 */
export function fixItemText(raw) {
  let s = String(raw || '');
  if (PRES_RE.test(s) && looksVisual(s)) s = reverseArabicRuns(s);
  s = s.normalize('NFKC');
  const ar = (String(raw || '').match(AR_COUNT_RE) || []).length;
  if (AR_RE.test(s) && s.includes('#') && ar / Math.max(1, String(raw).length) >= 0.3) s = s.split('#').reverse().join('#');
  return s.replace(/\s+/g, ' ').trim();
}

/** "1,234.50" أو "-2,000.00" → رقم */
export function num(s) {
  const t = String(s ?? '').replace(/[,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}
const isMoney = (s) => /^-?[\d,]+\.\d{2}$/.test(String(s).trim());
const dmy = (s) => { const m = String(s).match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m && Number(m[3]) > 1900 ? `${m[3]}-${m[2]}-${m[1]}` : null; };
const anyDate = (s) => {
  const out = [];
  for (const m of String(s).matchAll(/(\d{4})[/-](\d{2})[/-](\d{2})|(\d{2})[/-](\d{2})[/-](\d{4})/g)) {
    const iso = m[1] ? `${m[1]}-${m[2]}-${m[3]}` : `${m[6]}-${m[5]}-${m[4]}`;
    if (Number(iso.slice(0, 4)) > 1900) out.push(iso);
  }
  return out;
};

const DEFAULT_COLS = { credit: 141, debit: 211, balance: 277, details: 365, desc: 472, ref: 552 };
const HEAD_LABELS = { 'رقم المرجع': 'ref', الوصف: 'desc', التفاصيل: 'details', الرصيد: 'balance', مدين: 'debit', دائن: 'credit' };

/** يجمع سطور عمود التفاصيل: الكلمة المقطوعة في آخر السطر تُوصل بلا مسافة */
function joinLines(lines) {
  let out = '';
  for (const l of lines) {
    if (!out) { out = l; continue; }
    const a = out.slice(-1); const b = l[0];
    const glue = (/[A-Za-z0-9/]/.test(a) && /[a-z0-9/]/.test(b)) ? '' : ' ';
    out += glue + l;
  }
  return out.replace(/\s+/g, ' ').trim();
}

const IBAN_RE = /^\/?(SA\d{22}|\d{10,})$/i;
const NOISE_RE = /^(IPS|IPS INCOMING|INCOMING|IPS OUTGOING REMMITANCES PAYAABLE|NULL|SA|RIYADH|BEN|DEP|OTHERS|E8\/NULL|\/?BONUS\/?)$/i;
const BANK_RE = /(BANK|BANKING|CORPORATION|ALRAJHI|ALINMA|ALBILAD|SNB|RIYAD BANK|SAB\b|ANB\b|BSF\b)/i;
/** اسم الطرف الآخر من التفاصيل (بدون الآيبان والبنك ورموز النظام) */
export function counterparty(details) {
  const parts = String(details || '').split('#')
    .map((p) => p.replace(/\bFT\d{8,}\b/g, ' ').replace(/\b(Ben|Dep|CIF)\b/g, ' ').replace(/\d{6,}/g, ' ').replace(/^[\s/]+|[\s/]+$/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const keep = parts.filter((p) => !IBAN_RE.test(p.replace(/\s/g, '')) && !NOISE_RE.test(p) && !BANK_RE.test(p) && !/^[\d/ .]+$/.test(p)
    && !/IPS OUTGOING|PAYAABLE|Bulk\/|Sarie|Payroll|^salary$|WPS FILE|NCHG|POS\.FEE/i.test(p) && p.length > 2);
  const arabic = keep.filter((p) => AR_RE.test(p));
  return (arabic.length ? arabic : keep).join(' / ').replace(/\.{3,}/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * يبني الكشف من عناصر النص بمواضعها: pages = [{ items: [{ str, x, y, w }] }]
 * يُرجع { meta, rows (بالترتيب الزمني), checks, warnings }
 */
export function parseAlbiladItems(pages) {
  const P = pages.map((p) => p.items.map((it) => {
    const s = fixItemText(it.str);
    return { s, x: it.x, y: it.y, w: it.w || 0, cx: it.x + (it.w || 0) / 2 };
  }).filter((it) => it.s));
  const all = P.flat();
  const title = all.find((it) => /كشف عمليات البلاد/.test(it.s));

  // ---- الأعمدة من عناوين الجدول ----
  const cols = { ...DEFAULT_COLS };
  let headerY = null; let headerPage = -1;
  P.forEach((items, pi) => {
    for (const it of items) {
      const k = HEAD_LABELS[it.s.replace(/\s+/g, ' ').trim()];
      if (k) { cols[k] = it.cx; if (headerPage < 0 || headerPage === pi) { headerPage = pi; headerY = Math.min(headerY ?? 1e9, it.y); } }
    }
    if (headerPage === pi) {
      const dateHead = items.filter((it) => /^(ميلادي|هجري|التاريخ)$/.test(it.s));
      for (const d of dateHead) headerY = Math.min(headerY, d.y);
    }
  });

  // ---- بيانات الرأس ----
  const meta = { bank: 'بنك البلاد', owner: '', currency: '', accountType: '', from: null, to: null, account: '', iban: '', opening: null, closing: null };
  const first = P[0] || [];
  const moneyIn = (s) => { const m = s.match(/-?[\d,]+\.\d{2}/); return m ? num(m[0]) : null; };
  for (const it of first) {
    if (/الرصيد الافتتاحي/.test(it.s)) meta.opening = moneyIn(it.s);
    else if (/رصيد الإغلاق|رصيد الاغلاق/.test(it.s)) meta.closing = moneyIn(it.s);
    if (/رقم الحساب/.test(it.s)) meta.account = (it.s.match(/\d{6,}/) || [''])[0];
    const iban = it.s.match(/SA\d{22}/); if (iban && /الايبان|الآيبان|الإيبان/.test(it.s)) meta.iban = iban[0];
    if (/العملة/.test(it.s)) meta.currency = (it.s.match(/[A-Z]{3}/) || [''])[0];
    if (/نوع الحساب/.test(it.s)) meta.accountType = it.s.replace(/نوع الحساب|:/g, '').trim();
    if (/الفترة/.test(it.s)) {
      const line = first.filter((o) => Math.abs(o.y - it.y) <= 2).map((o) => o.s).join(' ');
      const ds = anyDate(line).sort();
      if (ds.length) { meta.from = ds[0]; meta.to = ds[ds.length - 1]; }
    }
  }
  const ownerItem = first.find((it) => /صاحب الحساب/.test(it.s));
  if (ownerItem) {
    const near = first.filter((o) => Math.abs(o.y - ownerItem.y) <= 12 && Math.abs(o.cx - ownerItem.cx) <= 90 && !/P\.O\.BOX/i.test(o.s))
      .sort((a, b) => b.y - a.y || b.x - a.x).map((o) => o.s).join(' ');
    let owner = near.replace(/اسم صاحب الحساب|صاحب الحساب|اسم|:/g, ' ').replace(/\s+/g, ' ').trim();
    const w = owner.split(' '); const h = w.length / 2;
    if (Number.isInteger(h) && w.slice(0, h).join(' ') === w.slice(h).join(' ')) owner = w.slice(0, h).join(' ');
    meta.owner = owner;
  }

  // ---- صفوف العمليات ----
  const listed = [];
  const centres = Object.entries(cols);
  const dateLimit = Math.min(cols.credit, cols.debit) - 40;
  P.forEach((items, pi) => {
    const body = items.filter((it) => !(pi === headerPage && headerY != null && it.y >= headerY - 1) && it.w < 250 && it.y > 40);
    const anchors = body.filter((it) => it.cx < dateLimit && dmy(it.s)).sort((a, b) => b.y - a.y);
    const rows = anchors.map((a) => ({ a, cells: {} }));
    for (const it of body) {
      if (it.cx < dateLimit) continue; // أعمدة التاريخ
      let best = null; let bd = 1e9;
      for (const r of rows) { const d = Math.abs(r.a.y - it.y); if (d < bd) { bd = d; best = r; } }
      if (!best || bd > 16) continue;
      let col = null; let cd = 1e9;
      for (const [k, c] of centres) { const d = Math.abs(c - it.cx); if (d < cd) { cd = d; col = k; } }
      (best.cells[col] ||= []).push(it);
    }
    for (const r of rows) {
      const lines = (k) => (r.cells[k] || []).sort((a, b) => b.y - a.y || b.x - a.x).map((i) => i.s);
      const money = (k) => { const v = lines(k).find(isMoney); return v == null ? 0 : num(v); };
      const credit = Math.abs(money('credit'));
      const debit = -Math.abs(money('debit'));
      const details = joinLines(lines('details'));
      const desc = lines('desc').join(' ');
      listed.push({
        date: dmy(r.a.s), credit, debit, amount: Math.round((credit + debit) * 100) / 100,
        balance: (() => { const v = lines('balance').find(isMoney); return v == null ? null : num(v); })(),
        details, desc, ref: lines('ref').join(''), parts: details.split('#').map((p) => p.trim()).filter(Boolean),
        name: counterparty(details), page: pi + 1,
        label: counterparty(details) || (details || desc).replace(/#/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 70),
      });
    }
  });

  // الكشف من الأحدث إلى الأقدم: نختار الترتيب الذي يطابق الرصيد الجاري
  const run = (rows) => {
    let prev = meta.opening; let bad = 0;
    for (const r of rows) {
      if (prev != null && r.balance != null && Math.abs(prev + r.amount - r.balance) > 0.005) bad++;
      if (r.balance != null) prev = r.balance;
    }
    return bad;
  };
  const newestFirst = [...listed].reverse();
  const rows = run(newestFirst) <= run(listed) ? newestFirst : listed;
  rows.forEach((r, i) => { r.i = i; r.key = `${r.ref}|${r.date}|${r.amount.toFixed(2)}`; });

  const sum = (f) => Math.round(rows.reduce((s, r) => s + f(r), 0) * 100) / 100;
  const credits = sum((r) => r.credit); const debits = sum((r) => r.debit);
  if (meta.opening == null && rows.length && rows[0].balance != null) meta.opening = Math.round((rows[0].balance - rows[0].amount) * 100) / 100;
  if (meta.closing == null && rows.length) meta.closing = rows[rows.length - 1].balance;
  const refCount = new Map();
  for (const r of rows) if (r.ref) refCount.set(r.ref, [...(refCount.get(r.ref) || []), r]);
  const sameRef = [...refCount.values()].filter((g) => g.length > 1);
  const dups = sameRef.filter((g) => g.some((r, i) => g.findIndex((o) => o.amount === r.amount && o.details === r.details) !== i));
  const checks = {
    count: rows.length, credits, debits: Math.abs(debits), creditCount: rows.filter((r) => r.credit).length, debitCount: rows.filter((r) => r.debit).length,
    balanceMismatches: run(rows),
    sumOk: meta.opening != null && meta.closing != null && Math.abs(meta.opening + credits + debits - meta.closing) < 0.005,
    sumDiff: meta.opening != null && meta.closing != null ? Math.round((meta.opening + credits + debits - meta.closing) * 100) / 100 : null,
    duplicateRefs: dups.map((g) => g[0].ref), sharedRefs: sameRef.length,
  };
  const warnings = [];
  if (!title) warnings.push('لم يُعثر على عنوان "كشف عمليات البلاد نت للأعمال" — تأكدي أن الملف كشف بنك البلاد.');
  if (!rows.length) warnings.push('لم تُقرأ أي عملية من الكشف.');
  if (checks.balanceMismatches) warnings.push(`${checks.balanceMismatches} عملية لا يطابق رصيدها الرصيد الجاري المحسوب.`);
  if (!checks.sumOk) warnings.push(`الرصيد الافتتاحي + الدائن + المدين لا يساوي رصيد الإغلاق (الفرق ${checks.sumDiff ?? '؟'}).`);
  if (dups.length) warnings.push(`أرقام مرجع مكررة بنفس المبلغ والتفاصيل: ${checks.duplicateRefs.join('، ')}`);
  return { meta, rows, checks, warnings, isAlbilad: !!title };
}

/** يقرأ ملف PDF ويُرجع عناصره بمواضعها لكل صفحة */
export async function pdfItems(buf) {
  const { getDocument } = await loadPdfjs();
  const doc = await getDocument({ data: new Uint8Array(buf), disableFontFace: true, useSystemFonts: false, isEvalSupported: false, verbosity: 0 }).promise;
  const pages = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      pages.push({ items: content.items.filter((it) => (it.str || '').trim()).map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width })) });
    }
  } finally { await doc.destroy(); }
  return pages;
}

/** يقرأ كشف بنك البلاد من ملف PDF */
export async function readAlbiladPdf(buf) {
  return parseAlbiladItems(await pdfItems(buf));
}
