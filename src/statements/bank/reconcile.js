// التسوية البنكية: تصنيف إيرادات كشف البنك، ومطابقة المصروفات مع قيود، وذكر الاختلافات
const c100 = (n) => Math.round((Number(n) || 0) * 100);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sum = (arr, f) => r2(arr.reduce((s, x) => s + c100(f(x)), 0) / 100);
const days = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const dd = (a, b) => Math.abs(days(a) - days(b));
const maxDate = (arr) => arr.reduce((m, d) => (d && (!m || d > m) ? d : m), null);

export const BIG_REVENUE = 5000; // يُفصل كل إيراد يبلغ 5,000 فما فوق في سطر مستقل
export const DATE_WINDOW = 7; // أيام: للمطابقة بالمبلغ والتاريخ عند عدم وجود اسم

// ---------- تطبيع العربي والكلمات ----------
export const normAr = (s) => String(s || '').normalize('NFKC').replace(/[ً-ٰٟـ]/g, '')
  .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي');
const STOP = new Set(['دار', 'عهده', 'يوميات', 'دعم', 'ايواء', 'سداد', 'شركه', 'مؤسسه', 'الدور', 'الايواء', 'للدور', 'اعاشه'].map(normAr));
/** كلمات عربية من 3 أحرف فأكثر بعد التطبيع، بدون الكلمات العامة */
export const tokens = (s) => new Set((normAr(s).match(/[ء-ي]{3,}/g) || []).filter((t) => !STOP.has(t)));
const nameTokens = (s) => { const t = tokens(s); t.delete('عبد'); return t; };
const overlap = (a, b) => { let n = 0; for (const t of a) if (b.has(t)) n++; return n; };

// ---------- تصنيف الإيرادات ----------
export const REVENUE_RULES = [
  { key: 'moyasar', label: 'MOYASAR', re: /MOYASAR/, qoyod: /ميسر/ },
  { key: 'hifz', label: 'حفظ الأموال', re: /حفظأموال|حفظالأموال|حفظاموال|حفظالاموال/ },
  { key: 'zakat', label: 'الزكاة', re: /زكاة|زكوة|الزكاه|ZAKAT|ZAKAH/ },
  { key: 'ihsan', label: 'IHSAN', re: /IHSAN|إحسان|احسان/ },
  { key: 'tanfeeth', label: 'شركة التنفيذ المثالية', re: /شركةالتنفيذ|التنفيذ/ },
  { key: 'hrdf', label: 'HUMAN RESOUACES DEVELOPMENT FUND', re: /HUMANRESOUACES|HUMANRESOURCES/, qoyod: /صندوقتنميةالمواردالبشرية|هدف|دعمالتوظيف/ },
];
/**
 * قواعد كل بنك: بنود الإيرادات المفصولة، وحد الإيراد الكبير الذي يُفصل في سطر مستقل.
 * البلاد: بنود المنصات والجهات. الأهلي الرئيسي: حوالات وزارة المالية (مشروع ضحايا العنف الأسري) واشتراكات العضوية،
 * والباقي تبرعات عامة إلا ما يبلغ 10,000 فأكثر.
 */
export const PROFILES = {
  albilad: { key: 'albilad', bank: 'بنك البلاد', rules: REVENUE_RULES, big: BIG_REVENUE, otherLabel: 'إيرادات أخرى (تبرعات عامة وما يبلغ 5,000 فأكثر)' },
  ahli: {
    key: 'ahli', bank: 'البنك الأهلي — الحساب الرئيسي', big: 10000, otherLabel: 'تبرعات عامة (وما يبلغ 10,000 فأكثر)',
    rules: [
      { key: 'mof', label: 'حوالات وزارة المالية (مشروع ضحايا العنف الأسري)', re: /وزارةالمالية|وزارهالماليه|MINISTRYOFFINANCE/, qoyod: /وزارةالمالية|وزارهالماليه|ضحايا|العنفالأسري|العنفالاسري/ },
      { key: 'membership', label: 'اشتراكات العضوية', re: /عضوي|MEMBERSHIP/, qoyod: /عضوي|اشتراكاتالأعضاء|اشتراكاتالاعضاء/ },
    ],
  },
};
const ruleKey = (text, isQoyod = false, prof = PROFILES.albilad) => {
  const k = String(text || '').normalize('NFKC').toUpperCase().replace(/\s+/g, '');
  const r = prof.rules.find((x) => x.re.test(k) || (isQoyod && x.qoyod?.test(k)));
  return r ? r.key : null;
};
/** بند إيراد البنك: مفتاح القاعدة أو null */
export const classifyCredit = (row, prof = PROFILES.albilad) => ruleKey(`${row.details}|${row.desc}`, false, prof);
/** بند سطر قيود (مدين البنك) للمقارنة بالإجمالي */
export const classifyQoyodIncome = (l, prof = PROFILES.albilad) => ruleKey(l.short || l.desc, true, prof) || 'other';
const ruleLabelOf = (prof) => (k) => prof.rules.find((r) => r.key === k)?.label || prof.otherLabel;

const isFee = (b) => /رسوم|POS\.FEE|NCHG|ضريبة القيمة المضافة|\bVAT\b|عمولة|\bFEES?\b/i.test(`${b.desc} ${b.details}`);

/**
 * يصنف إيرادات البنك (الدائن فقط). decisions: Map(bankKey → 'custody') للعمليات التي أكدت أنها إرجاع عهدة.
 */
export function classifyRevenue(bankRows, decisions = new Map(), prof = PROFILES.albilad, forced = new Map()) {
  const credits = bankRows.filter((r) => r.credit > 0);
  const debits = bankRows.filter((r) => r.debit < 0);
  const debitTokens = debits.map((d) => ({ d, t: nameTokens(d.name || d.details) }));
  const buckets = new Map(prof.rules.map((r) => [r.key, []]));
  const big = []; const general = []; const custody = []; const flags = [];
  for (const c of credits) {
    // نفس الاسم الأول وكلمتان مشتركتان على الأقل (بدون "عبد")
    const t = nameTokens(c.name || c.details);
    const firstOf = (set) => set.values().next().value;
    const paid = t.size >= 2 ? debitTokens.filter((x) => firstOf(x.t) === firstOf(t) && overlap(t, x.t) >= 2).map((x) => x.d) : [];
    if (paid.length) flags.push({ row: c, paid, decision: decisions.get(c.key) || 'donation' });
    if (decisions.get(c.key) === 'custody') { custody.push(c); continue; }
    const k = forced.get(c.key) || classifyCredit(c, prof);
    if (k && buckets.has(k)) buckets.get(k).push(c);
    else if (c.credit >= prof.big) big.push(c);
    else general.push(c);
  }
  const line = (label, list, kind) => ({ label, kind, count: list.length, amount: list.length ? sum(list, (r) => r.credit) : null, last: maxDate(list.map((r) => r.date)), rows: list });
  const rows = [
    ...prof.rules.map((r) => ({ ...line(r.label, buckets.get(r.key), 'rule'), key: r.key })),
    ...big.sort((a, b) => a.date.localeCompare(b.date)).map((r) => ({ ...line(r.label || r.details, [r], 'big'), key: 'other' })),
    { ...line('تبرعات عامة', general, 'general'), key: 'other' },
  ];
  const all = credits.filter((c) => !custody.includes(c));
  const total = { label: 'الإجمالي', count: all.length, amount: sum(all, (r) => r.credit), last: maxDate(all.map((r) => r.date)) };
  return { rows, total, custody: { count: custody.length, amount: sum(custody, (r) => r.credit), rows: custody }, flags };
}

// ---------- المطابقة ----------
/** مطابقة واحد لواحد: أفضل الأزواج أولاً (تطابق الأسماء ثم أقرب تاريخ) */
function greedy(cands) {
  cands.sort((a, b) => b.ov - a.ov || a.rank - b.rank || a.dd - b.dd || a.q.i - b.q.i || a.b.i - b.b.i);
  const usedQ = new Set(); const usedB = new Set(); const pairs = [];
  for (const c of cands) {
    if (usedQ.has(c.q.i) || usedB.has(c.b.i)) continue;
    usedQ.add(c.q.i); usedB.add(c.b.i); pairs.push(c);
  }
  return pairs;
}

function exactPairs(qLines, bRows, qAmt, bAmt, compatible = () => true) {
  const byAmt = new Map();
  for (const b of bRows) byAmt.set(c100(bAmt(b)), [...(byAmt.get(c100(bAmt(b))) || []), b]);
  const cands = [];
  for (const q of qLines) {
    const qt = tokens(q.beneficiary); const qd = tokens(q.short);
    for (const b of byAmt.get(c100(qAmt(q))) || []) {
      if (!compatible(q, b)) continue;
      const bt = tokens(b.details);
      const ov = overlap(qt, bt);
      const ovDesc = overlap(qd, bt);
      const d = dd(q.date, b.date);
      let kind;
      if (ov > 0) kind = 'name';
      else if (!bt.size || !qt.size) kind = 'nameless';
      else kind = 'other';
      if (kind !== 'name' && d > DATE_WINDOW) continue;
      cands.push({ q, b, ov: ov * 100 + ovDesc, dd: d, kind, rank: kind === 'nameless' ? 0 : 1 });
    }
  }
  return greedy(cands);
}

/**
 * يبني تقرير التسوية من كشف البنك (مقروء) وكشف قيود (مقروء).
 * opts.decisions: قرارات العمليات المشكوك أنها إرجاع عهدة
 */
export function reconcile(bank, qoyod, opts = {}) {
  const decisions = opts.decisions || new Map();
  const prof = opts.profile || PROFILES.albilad;
  const forced = opts.forced || new Map(); // عمليات طوبقت بسندات (مثل اشتراكات العضوية) ← بندها
  const ruleLabel = ruleLabelOf(prof);
  const bRows = bank.rows; const qLines = qoyod.lines;
  const revenue = classifyRevenue(bRows, decisions, prof, forced);

  // ---- المصروفات ----
  const qExp = qLines.filter((l) => l.credit > 0);
  const bExp = bRows.filter((r) => r.debit < 0);
  const pairs = exactPairs(qExp, bExp, (q) => q.credit, (b) => -b.debit);
  const mQ = new Set(pairs.map((p) => p.q.i)); const mB = new Set(pairs.map((p) => p.b.i));
  let uQ = qExp.filter((q) => !mQ.has(q.i));
  let uB = bExp.filter((b) => !mB.has(b.i));

  // قيود مكررة: نفس المبلغ ونفس الوصف، والزائد منها لا يقابله شيء في البنك
  const duplicates = [];
  for (const g of qoyod.checks?.duplicates || []) {
    const lines = g.map((i) => qLines[i]).filter((l) => l.credit > 0);
    if (lines.length < 2) continue;
    const unmatched = lines.filter((l) => !mQ.has(l.i));
    const extra = unmatched.length === lines.length ? unmatched.slice(1) : unmatched;
    for (const l of extra) duplicates.push({ line: l, of: lines.find((o) => o !== l) });
  }
  const dupSet = new Set(duplicates.map((d) => d.line.i));
  uQ = uQ.filter((q) => !dupSet.has(q.i));

  // سند بمبلغ مختلف: نفس المستفيد (تطابق اسم) بمبلغ مختلف
  const amtCands = [];
  for (const q of uQ) {
    const qt = tokens(q.beneficiary);
    for (const b of uB) {
      const ov = overlap(qt, tokens(b.details));
      const d = dd(q.date, b.date);
      if (ov < 1 || d > 15) continue;
      amtCands.push({ q, b, ov, dd: d, rank: Math.abs(c100(q.credit) + c100(b.debit)) });
    }
  }
  amtCands.sort((a, b) => b.ov - a.ov || a.rank - b.rank || a.dd - b.dd);
  const amountDiffs = []; const aQ = new Set(); const aB = new Set();
  for (const c of amtCands) {
    if (aQ.has(c.q.i) || aB.has(c.b.i)) continue;
    aQ.add(c.q.i); aB.add(c.b.i);
    amountDiffs.push({ q: c.q, b: c.b, diff: r2(-c.b.debit - c.q.credit) });
  }
  uQ = uQ.filter((q) => !aQ.has(q.i));
  uB = uB.filter((b) => !aB.has(b.i));
  const bankOnly = uB.filter((b) => !isFee(b));
  let fees = uB.filter(isFee);
  // رسوم البنك المسجلة في قيود كقيد واحد بمجموعها (كلها، أو رسوم نفس المرجع مثل رسوم نقاط البيع وضريبتها)
  const feeBatches = [];
  const feeGroups = [fees, ...new Map(fees.map((f) => [f.ref, fees.filter((o) => o.ref === f.ref)])).values()].filter((g) => g.length > 1);
  for (const g of feeGroups) {
    if (!g.every((f) => fees.includes(f))) continue;
    const total = c100(-sum(g, (f) => f.debit));
    const q = uQ.find((l) => c100(l.credit) === total);
    if (!q) continue;
    feeBatches.push({ q, rows: g, amount: q.credit });
    uQ = uQ.filter((l) => l !== q); fees = fees.filter((f) => !g.includes(f));
  }
  const qoyodOnly = uQ;

  const B = r2(-sum(bExp, (b) => b.debit)); const Q = sum(qExp, (q) => q.credit);
  const s = {
    bankOnly: r2(-sum(bankOnly, (b) => b.debit)), fees: r2(-sum(fees, (b) => b.debit)),
    dup: sum(duplicates, (d) => d.line.credit), qoyodOnly: sum(qoyodOnly, (q) => q.credit), vdiff: sum(amountDiffs, (a) => a.diff),
  };
  const bridge = [
    { label: 'مصروفات قيود', amount: Q, base: true },
    { label: 'تحويلات في البنك غير مسجلة في قيود', amount: s.bankOnly, sign: '+' },
    { label: 'رسوم بنكية غير مسجلة في قيود', amount: s.fees, sign: '+' },
    { label: 'قيود مكررة', amount: s.dup, sign: '−' },
    { label: 'مسجل في قيود وغير موجود في البنك', amount: s.qoyodOnly, sign: '−' },
    { label: 'فرق مبالغ السندات (البنك − قيود)', amount: s.vdiff, sign: '±' },
  ];
  const bridged = r2(Q + s.bankOnly + s.fees - s.dup - s.qoyodOnly + s.vdiff);
  bridge.push({ label: 'مصروفات البنك', amount: B, total: true });
  const unexplained = r2(B - bridged);

  // ---- الإيرادات في قيود: مطابقة بالمبلغ داخل نفس البند، ثم مقارنة إجمالي كل بند ----
  const qInc = qLines.filter((l) => l.debit > 0);
  const bInc = bRows.filter((r) => r.credit > 0);
  const bCat = (b) => forced.get(b.key) || classifyCredit(b, prof) || 'other';
  const incPairs = exactPairs(qInc, bInc, (q) => q.debit, (b) => b.credit, (q, b) => classifyQoyodIncome(q, prof) === bCat(b));
  {
    const mq = new Set(incPairs.map((p) => p.q.i)); const mb = new Set(incPairs.map((p) => p.b.i));
    for (const p of exactPairs(qInc.filter((q) => !mq.has(q.i)), bInc.filter((b) => !mb.has(b.i)), (q) => q.debit, (b) => b.credit)) incPairs.push({ ...p, crossCat: true });
  }
  const incMatchedQ = new Set(incPairs.map((p) => p.q.i));
  const qCatMap = new Map(incPairs.map((p) => [p.q.i, bCat(p.b)]));
  const qCat = (q) => qCatMap.get(q.i) || classifyQoyodIncome(q, prof);
  const revCompare = [...prof.rules.map((r) => r.key), 'other'].map((key) => {
    const bl = bInc.filter((b) => bCat(b) === key); const ql = qInc.filter((q) => qCat(q) === key);
    return { key, label: ruleLabel(key), bank: sum(bl, (b) => b.credit), qoyod: sum(ql, (q) => q.debit), bankCount: bl.length, qoyodCount: ql.length, qLines: ql };
  }).map((x) => ({ ...x, diff: r2(x.bank - x.qoyod) }));
  const noDeposit = []; const batches = [];
  for (const x of revCompare) {
    // إيداع في قيود يساوي فرق البند بالضبط ولا يقابله إيداع في البنك
    if (x.diff < 0) { const l = x.qLines.find((q) => !incMatchedQ.has(q.i) && c100(q.debit) === -c100(x.diff)); if (l) noDeposit.push({ line: l, cat: x.label }); }
    else if (x.bankCount > x.qoyodCount && x.qoyodCount > 0) batches.push({ label: x.label, bankCount: x.bankCount, qoyodCount: x.qoyodCount, amount: x.bank });
  }

  // ---- اختلافات لا تغير الإجمالي ----
  const crossCat = incPairs.filter((p) => p.crossCat).map((p) => ({ text: p.q.short, amount: p.q.debit, bankLabel: ruleLabel(bCat(p.b)), qoyodLabel: ruleLabel(classifyQoyodIncome(p.q, prof)) }));
  const beneficiary = pairs.filter((p) => p.kind === 'other').map((p) => ({ amount: p.q.credit, bankName: p.b.label, qoyodName: p.q.beneficiary, date: p.b.date, q: p.q, b: p.b }));
  const dates = [...pairs.map((p) => ({ p, amount: p.q.credit })), ...incPairs.map((p) => ({ p, amount: p.q.debit }))]
    .filter(({ p }) => p.q.date !== p.b.date)
    .map(({ p, amount }) => ({ text: p.q.short, amount, bankDate: p.b.date, qoyodDate: p.q.date }))
    .sort((a, b) => a.bankDate.localeCompare(b.bankDate));

  // ---- الأرصدة ----
  const Bc = r2(sum(bInc, (b) => b.credit)); const Qd = sum(qInc, (q) => q.debit);
  const bankClose = bank.meta.closing; const bookClose = qoyod.closing;
  const ob = bank.meta.opening; const oq = qoyod.opening;
  const openDiff = r2((ob ?? 0) - (oq ?? 0));
  const closeDiff = r2((bankClose ?? 0) - (bookClose ?? 0));
  const comparison = [
    { label: 'المصروفات', bank: B, qoyod: Q, diff: r2(B - Q) },
    { label: 'الإيرادات', bank: Bc, qoyod: Qd, diff: r2(Bc - Qd) },
    { label: 'الرصيد الختامي', bank: bankClose, qoyod: bookClose, diff: closeDiff },
  ];
  const equation = { opening: ob, revenue: revenue.total.amount, custody: revenue.custody.amount, expenses: B, closing: bankClose };
  equation.computed = r2((ob ?? 0) + equation.revenue + equation.custody - B);
  equation.ok = bankClose != null && Math.abs(equation.computed - bankClose) < 0.005;

  const notes = [];
  if (closeDiff) {
    notes.push(`فرق الرصيد الختامي (البنك − قيود) = ${fmt(closeDiff)}، ويتكون من:`);
    if (openDiff) notes.push(`• فرق الرصيد الافتتاحي: ${fmt(openDiff)}`);
    if (r2(Bc - Qd)) notes.push(`• فرق الإيرادات (إيرادات البنك − المسجل في قيود): ${fmt(r2(Bc - Qd))}`);
    if (r2(B - Q)) notes.push(`• فرق المصروفات (مصروفات البنك − المسجل في قيود) يُطرح: ${fmt(r2(B - Q))}`);
  } else notes.push('الرصيد الختامي في البنك يساوي الرصيد الختامي في قيود.');
  if (openDiff) notes.push(`الرصيد الافتتاحي مختلف: البنك ${fmt(ob)} وقيود ${fmt(oq)}.`);
  if (bank.meta.from && qoyod.from && (bank.meta.from.slice(0, 7) !== qoyod.from.slice(0, 7))) notes.push(`فترة كشف البنك (${bank.meta.from} – ${bank.meta.to}) تختلف عن فترة قيود (${qoyod.from} – ${qoyod.to}).`);
  if (qoyod.checks.balanceMismatches) notes.push(`الرصيد الجاري في قيود لا يطابق ${qoyod.checks.balanceMismatches} سطراً.`);
  if (qoyod.checks.gaps.length) notes.push(`أرقام قيود غير موجودة في كشف الحساب بين ${qoyod.checks.refRange[0]} و ${qoyod.checks.refRange[1]}: ${qoyod.checks.gaps.length} رقماً (${qoyod.checks.gaps.slice(0, 25).join('، ')}${qoyod.checks.gaps.length > 25 ? '…' : ''}) — قد تكون قيوداً على حسابات أخرى، للعلم فقط.`);
  const nameless = pairs.filter((p) => p.kind === 'nameless').length;
  if (nameless) notes.push(`${nameless} تحويل بدون اسم مستفيد في البنك (مثل الحوالات الفورية الصادرة) طوبق بالمبلغ والتاريخ فقط.`);
  if (unexplained) notes.push(`فرق غير مفسر في المصروفات: ${fmt(unexplained)}`);

  // ---- التسوية بالشكل المعتاد (إضافي) ----
  const dit = Math.max(0, r2(Qd - Bc)); const ur = Math.max(0, r2(Bc - Qd));
  const standard = {
    bank: [{ label: 'رصيد البنك في نهاية الشهر', amount: bankClose, base: true },
      { label: 'يضاف: إيداعات مسجلة في الدفاتر لم تظهر في البنك', amount: dit },
      { label: 'يطرح: مدفوعات مسجلة في الدفاتر لم تظهر في البنك (شيكات/تحويلات معلقة)', amount: s.qoyodOnly }],
    books: [{ label: 'رصيد الدفاتر (قيود) في نهاية الشهر', amount: bookClose, base: true },
      { label: 'يضاف: إيرادات في البنك لم تسجل في الدفاتر (صافي)', amount: ur },
      { label: 'يطرح: تحويلات في البنك لم تسجل في الدفاتر', amount: s.bankOnly },
      { label: 'يطرح: رسوم بنكية لم تسجل في الدفاتر', amount: s.fees },
      { label: 'يضاف: قيود مكررة', amount: s.dup },
      { label: 'يطرح/يضاف: فرق مبالغ السندات', amount: s.vdiff },
      { label: 'فرق الرصيد الافتتاحي', amount: openDiff }],
  };
  standard.adjBank = r2((bankClose ?? 0) + dit - s.qoyodOnly);
  standard.adjBooks = r2((bookClose ?? 0) + ur - s.bankOnly - s.fees + s.dup - s.vdiff + openDiff);
  standard.diff = r2(standard.adjBank - standard.adjBooks);

  // ---- قائمة الملاحظات القابلة للتصحيح (للمقارنة بين النسخ) ----
  const issues = [
    ...bankOnly.map((b) => ({ key: `bankOnly|${b.key}`, text: `في البنك وغير موجود في قيود: ${b.label} — ${fmt(-b.debit)} (${b.date})` })),
    ...fees.map((b) => ({ key: `fee|${b.key}`, text: `رسوم بنكية غير مسجلة: ${b.desc || b.label} — ${fmt(-b.debit)} (${b.date})` })),
    ...duplicates.map((d) => ({ key: `dup|${d.line.key}`, text: `قيد مكرر: ${d.line.short} — ${fmt(d.line.credit)} (قيد ${d.line.ref})` })),
    ...qoyodOnly.map((q) => ({ key: `qoyodOnly|${q.key}`, text: `في قيود وغير موجود في البنك: ${q.short} — ${fmt(q.credit)} (قيد ${q.ref})` })),
    ...amountDiffs.map((a) => ({ key: `amount|${a.b.key}`, text: `سند بمبلغ مختلف: ${a.q.beneficiary} — قيود ${fmt(a.q.credit)}، البنك ${fmt(-a.b.debit)}` })),
    ...noDeposit.map((n) => ({ key: `noDeposit|${n.line.key}`, text: `إيداع في قيود بلا إيداع مطابق في البنك: ${n.line.short} — ${fmt(n.line.debit)}` })),
    ...revCompare.filter((x) => x.diff).map((x) => ({ key: `rev|${x.key}`, text: `إيرادات ${x.label}: البنك ${fmt(x.bank)}، قيود ${fmt(x.qoyod)}، الفرق ${fmt(x.diff)}` })),
  ];

  return {
    profile: { key: prof.key, bank: prof.bank, big: prof.big },
    bankMeta: bank.meta, bankChecks: bank.checks, bankWarnings: bank.warnings || [],
    qoyodInfo: { account: qoyod.account, accountCode: qoyod.accountCode, from: qoyod.from, to: qoyod.to, opening: oq, closing: bookClose, checks: qoyod.checks, warnings: qoyod.warnings || [] },
    revenue, equation,
    expenses: { bankTotal: B, qoyodTotal: Q, diff: r2(B - Q), bridge, unexplained, pairs, counts: { name: pairs.filter((p) => p.kind === 'name').length, nameless, other: beneficiary.length } },
    incPairs, bankOnly, fees, errors: { duplicates, noDeposit, amountDiffs, qoyodOnly },
    nonTotal: { beneficiary, dates, batches, feeBatches, crossCat }, revCompare, comparison, notes, standard, issues,
  };
}

/** مقارنة تقرير النسخة الحالية بتقرير النسخة السابقة من قيود */
export function compareRuns(prev, cur) {
  const before = new Map(prev.issues.map((i) => [i.key, i]));
  const now = new Set(cur.issues.map((i) => i.key));
  return {
    remaining: cur.issues.map((i) => ({ ...i, isNew: !before.has(i.key) })),
    fixed: prev.issues.filter((i) => !now.has(i.key)),
    prevComparison: prev.comparison,
  };
}

export function fmt(n) {
  if (n == null) return '—';
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
