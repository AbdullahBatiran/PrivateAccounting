// قراءة كشف "الحسابات الجارية" من البنك الأهلي السعودي (الأهلي للأعمال، PDF) على الجهاز نفسه
// كل عملية تبدأ بتاريخها في عمود التاريخ، وتفاصيلها أسطر تحتها، ثم المرجع والرمز والمبلغ (دائن أو مدين) والرصيد.
// العملية المقطوعة بين صفحتين: أسطرها في أسفل الصفحة تُضم للعملية التي يبدأ تاريخها في الصفحة التالية.
import { pdfItems, num } from './bankPdf.js';

const dmy = (s) => { const m = String(s).trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m && Number(m[3]) > 1900 ? `${m[3]}-${m[2]}-${m[1]}` : null; };
const isMoney = (s) => /^-?[\d,]+\.\d{2}$/.test(String(s).trim());
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// مواضع الأعمدة (وسط العنوان) في كشف الأهلي؛ تُحدَّث من عناوين الجدول إن وُجدت
const DEFAULT_COLS = { date: 802, details: 728, notes: 606, ref: 512, code: 390, credit: 320, debit: 226, balance: 134 };
const HEAD = { التاريخ: 'date', التفاصيل: 'details', ملاحظات: 'notes', المرجع: 'ref', 'رمز العملية': 'code', دائن: 'credit', مدين: 'debit', الرصيد: 'balance' };

const NOISE = /^(DEP|ID:|CHNL|Systems$|Remarks|EXTN|BC:|CITY:|ARABIA|\*{3,}|PaymentRef|SA\d{6,}|\d{8,}|20\d{6}[A-Z])/i;
/** اسم الطرف الآخر من أسطر التفاصيل (بدون نوع العملية والآيبان والرموز) */
export function ahliCounterparty(lines) {
  const out = [];
  for (const [i, raw] of lines.entries()) {
    if (i === 0) continue; // نوع العملية
    let l = raw.replace(/\b(CITY|CHNL|ID|BC|DEP):\S*/gi, ' ').replace(/\b[A-Z]{4}SA[A-Z0-9]{2,5}\b/g, ' ').replace(/\bSA[A-Z]{4}\b/g, ' ')
      .replace(/\*{3,}SAUDI|\bARABIA\b|PaymentRef|\bOTHR\b|\bWEL\b|Systems|SNB Payment|\bPayment\b|TRANSFER TO|\bVENDORN?\b|Remarks\/?\S*/gi, ' ')
      .replace(/\b\d{4,}\S*/g, ' ').replace(/\bSA\d+\S*/g, ' ').replace(/\s+/g, ' ').trim();
    if (!l || NOISE.test(raw.trim()) && l.length < 4) continue;
    if (/^(تبرعات|دعم|مصاريف تشغيل|صدقة|زكاة)$/.test(l)) continue;
    if (l.replace(/[^A-Za-z؀-ۿ]/g, '').length < 3) continue;
    out.push(l);
  }
  return out.join(' ').replace(/\bDEP\b/g, ' ').replace(/^(مصاريف تشغيل|تشغيل|دعم مالي|مالي|الحساب)\s+/, '')
    .replace(/\s+/g, ' ').replace(/^\d+\s+/, '').replace(/\s+\d+$/, '').trim();
}

/**
 * يبني الكشف من عناصر النص (بترتيبها في الملف): pages = [{ items: [{ str, x, y, w }] }]
 * يُرجع نفس شكل كشف البلاد: { meta, rows (بالترتيب الزمني), checks, warnings, isAhli }
 */
export function parseAhliItems(pages) {
  const P = pages.map((p) => p.items.map((it) => {
    const s = String(it.str || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
    return { s, x: it.x, y: it.y, w: it.w || 0, cx: it.x + (it.w || 0) / 2 };
  }).filter((it) => it.s));
  const all = P.flat();
  const isAhli = all.some((it) => /البنك الأهلي السعودي/.test(it.s)) && all.some((it) => /الحسابات الجارية|تفاصيل نتائج البحث/.test(it.s));

  // ---- الرأس ----
  const meta = { bank: 'البنك الأهلي السعودي', owner: '', currency: 'SAR', accountType: 'حساب جاري', from: null, to: null, account: '', iban: '', opening: null, closing: null };
  const first = P[0] || [];
  const after = (re) => { const i = first.findIndex((it) => re.test(it.s)); return i >= 0 ? first[i + 1]?.s || '' : ''; };
  meta.account = (after(/^رقم الحساب/).match(/\d{8,}/) || [''])[0];
  meta.from = dmy(after(/^من تاريخ/)); meta.to = dmy(after(/^إلى تاريخ|^الى تاريخ/));
  meta.owner = after(/^إسم العميل|^اسم العميل/);

  const cols = { ...DEFAULT_COLS };
  let headerY = null;
  for (const it of first) { const k = HEAD[it.s]; if (k) { cols[k] = it.cx; headerY = it.y; } }
  const centres = Object.entries(cols);
  const colOf = (it) => { let best = null; let bd = 1e9; for (const [k, c] of centres) { const d = Math.abs(c - it.cx); if (d < bd) { bd = d; best = k; } } return best; };

  // ---- العمليات ----
  const listed = []; let cur = null; let pending = [];
  let totals = null;
  P.forEach((items, pi) => {
    let dateSeen = false; // أسطر أعلى الصفحة قبل أول تاريخ: تكملة تفاصيل آخر عملية في الصفحة السابقة
    for (const it of items) {
      if (it.y < 70 || /البنك الأهلي السعودي \||خاضع لإشراف|برج البنك الأهلي|^\d+ of \d+$/.test(it.s)) continue; // تذييل الصفحة
      if (pi === 0 && headerY != null && it.y >= headerY - 1) continue; // الرأس
      if (/^إجمالي (معاملات|المبلغ) (المدين|الدائن)/.test(it.s)) { totals ||= {}; continue; }
      if (totals) { totals.items = [...(totals.items || []), it]; continue; }
      const col = colOf(it);
      if (col === 'date' && dmy(it.s)) {
        cur = { date: dmy(it.s), page: pi + 1, lines: [...pending], notes: [], ref: '', code: '', credit: 0, debit: 0, balance: null, done: false };
        pending = [];
        listed.push(cur);
        dateSeen = true;
        continue;
      }
      if (!dateSeen && cur && (col === 'details' || col === 'notes')) { (col === 'notes' ? cur.notes : cur.lines).push(it.s); continue; }
      // ما بعد اكتمال العملية (بعد رصيدها) يتبع العملية التالية (المقطوعة بين صفحتين)
      if (!cur || cur.done) { if (col === 'details' || col === 'notes') pending.push(it.s); continue; }
      if (col === 'details') cur.lines.push(it.s);
      else if (col === 'notes') cur.notes.push(it.s);
      else if (col === 'ref') cur.ref += it.s;
      else if (col === 'code') cur.code += it.s;
      else if ((col === 'credit' || col === 'debit') && isMoney(it.s)) { const v = num(it.s); if (v < 0 || col === 'debit') cur.debit = -Math.abs(v); else cur.credit = Math.abs(v); }
      else if (col === 'balance' && isMoney(it.s)) { cur.balance = num(it.s); cur.done = true; }
    }
  });

  const rows0 = listed.map((r) => {
    const desc = r.lines[0] || '';
    const details = [...r.lines, ...r.notes].join('#');
    const name = ahliCounterparty(r.lines);
    return {
      date: r.date, credit: r2(r.credit), debit: r2(r.debit), amount: r2(r.credit + r.debit), balance: r.balance,
      details, desc, ref: r.ref, code: r.code, parts: [...r.lines, ...r.notes], name, page: r.page,
      label: name ? `${desc} — ${name}` : (desc || details).slice(0, 70),
    };
  });
  // الكشف تنازلي (الأحدث أولاً): نختار الترتيب الذي يطابق الرصيد الجاري
  const run = (rows, opening) => {
    let prev = opening; let bad = 0;
    for (const r of rows) {
      if (prev != null && r.balance != null && Math.abs(prev + r.amount - r.balance) > 0.005) bad++;
      if (r.balance != null) prev = r.balance;
    }
    return bad;
  };
  const asc = [...rows0].reverse();
  const openOf = (rows) => (rows.length && rows[0].balance != null ? r2(rows[0].balance - rows[0].amount) : null);
  const rows = run(asc, openOf(asc)) <= run(rows0, openOf(rows0)) ? asc : rows0;
  rows.forEach((r, i) => { r.i = i; r.key = `${r.ref}|${r.date}|${r.amount.toFixed(2)}`; });
  meta.opening = openOf(rows);
  meta.closing = rows.length ? rows[rows.length - 1].balance : null;
  if (!meta.from && rows.length) meta.from = rows[0].date;
  if (!meta.to && rows.length) meta.to = rows[rows.length - 1].date;

  const sum = (f) => r2(rows.reduce((s, r) => s + f(r), 0));
  const credits = sum((r) => r.credit); const debits = sum((r) => r.debit);
  // إجماليات البنك في آخر الكشف: عدد ومبلغ المدين والدائن
  const tnums = (totals?.items || []).map((it) => num(it.s)).filter((v) => v != null);
  const bankTotals = tnums.length >= 4 ? { debitCount: tnums[0], creditCount: tnums[1], debit: Math.abs(tnums[2]), credit: tnums[3] } : null;
  const checks = {
    count: rows.length, credits, debits: Math.abs(debits), creditCount: rows.filter((r) => r.credit).length, debitCount: rows.filter((r) => r.debit).length,
    balanceMismatches: run(rows, meta.opening),
    sumOk: meta.opening != null && meta.closing != null && Math.abs(meta.opening + credits + debits - meta.closing) < 0.005,
    sumDiff: meta.opening != null && meta.closing != null ? r2(meta.opening + credits + debits - meta.closing) : null,
    bankTotals, duplicateRefs: [], sharedRefs: 0,
  };
  if (bankTotals) checks.totalsOk = bankTotals.credit === credits && bankTotals.debit === Math.abs(debits) && bankTotals.creditCount === checks.creditCount && bankTotals.debitCount === checks.debitCount;
  const warnings = [];
  if (!isAhli) warnings.push('لم يُعثر على "البنك الأهلي السعودي" في الملف — تأكدي أنه كشف الحسابات الجارية من الأهلي.');
  if (!rows.length) warnings.push('لم تُقرأ أي عملية من الكشف.');
  if (checks.balanceMismatches) warnings.push(`${checks.balanceMismatches} عملية لا يطابق رصيدها الرصيد الجاري المحسوب.`);
  if (bankTotals && !checks.totalsOk) warnings.push(`إجماليات الكشف (دائن ${bankTotals.credit} / مدين ${bankTotals.debit}) لا تطابق المقروء (دائن ${credits} / مدين ${Math.abs(debits)}).`);
  if (rows.some((r) => r.balance == null || (!r.credit && !r.debit))) warnings.push('عمليات لم يُقرأ مبلغها أو رصيدها.');
  return { meta, rows, checks, warnings, isAhli };
}

export async function readAhliPdf(buf) {
  return parseAhliItems(await pdfItems(buf));
}
