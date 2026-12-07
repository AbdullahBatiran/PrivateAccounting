// مطابقة الأسماء: عربي↔عربي (أسماء المسير والبيان وكشف الإضافي) وعربي↔إنجليزي (ملف البنك) بهيكل حروف تقريبي

/** توحيد الاسم العربي: الهمزات والتاء المربوطة والألف المقصورة والتشكيل والمسافات و"عبد الله" */
export function normAr(s) {
  return String(s ?? '')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/\bعبد\s+/g, 'عبد').replace(/(^|\s)عبد\s+/g, '$1عبد')
    .replace(/[^ء-يa-zA-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
const STOP = new Set(['بن', 'بنت', 'ابن']);
const tokensAr = (s) => normAr(s).split(' ').filter((t) => t && !STOP.has(t));
const noAl = (t) => (t.length > 4 && t.startsWith('ال') ? t.slice(2) : t);

/** تشابه اسمين عربيين 0..1 (نسبة الكلمات المشتركة من الاسم الأقصر، مع وزن للاسم الأول) */
export function simAr(a, b) {
  const A = tokensAr(a); const B = tokensAr(b);
  if (!A.length || !B.length) return 0;
  if (A.join(' ') === B.join(' ')) return 1;
  const used = new Set(); let hit = 0;
  for (const t of A) {
    const j = B.findIndex((u, i) => !used.has(i) && (u === t || noAl(u) === noAl(t)));
    if (j >= 0) { used.add(j); hit += 1; }
  }
  const base = hit / Math.min(A.length, B.length);
  const first = A[0] === B[0] ? 1 : 0;
  const last = noAl(A[A.length - 1]) === noAl(B[B.length - 1]) ? 1 : 0;
  return Math.min(1, base * 0.7 + first * 0.2 + last * 0.1);
}

// هيكل الحروف الساكنة: العربي يُحوَّل لحروف لاتينية تقريبية، والإنجليزي تُحذف منه حروف العلة
const AR2L = {
  ا: '', أ: '', إ: '', آ: '', ء: '', ؤ: '', ئ: '', ع: '', ب: 'b', ت: 't', ث: 't', ج: 'j', ح: 'h', خ: 'k', د: 'd', ذ: 'd', ر: 'r', ز: 'z',
  س: 's', ش: 's', ص: 's', ض: 'd', ط: 't', ظ: 'z', غ: 'g', ف: 'f', ق: 'k', ك: 'k', ل: 'l', م: 'm', ن: 'n', ه: 'h', ة: '', و: '', ي: '', ى: '',
};
const squeeze = (s) => s.replace(/(.)\1+/g, '$1');
function skelAr(tok) {
  const t = String(tok).replace(/[ً-ٟـ]/g, '');
  return squeeze([...t].map((ch) => AR2L[ch] ?? '').join(''));
}
function skelEn(tok) {
  let t = String(tok).toLowerCase().replace(/[^a-z]/g, '');
  t = t.replace(/kh/g, 'k').replace(/sh/g, 's').replace(/th/g, 't').replace(/dh/g, 'd').replace(/gh/g, 'g').replace(/ph/g, 'f')
    .replace(/q/g, 'k').replace(/c/g, 'k').replace(/x/g, 'ks').replace(/v/g, 'f').replace(/p/g, 'b');
  t = t.replace(/h$/, '');
  return squeeze(t.replace(/[aeiouyw]/g, ''));
}
function lcs(a, b) {
  if (!a || !b) return 0;
  const dp = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let prev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}
const ratio = (a, b) => (a && b ? (2 * lcs(a, b)) / (a.length + b.length) : 0);

/** تشابه اسم عربي مع اسم إنجليزي 0..1 */
export function simArEn(ar, en) {
  const A = tokensAr(ar).map(skelAr).filter(Boolean);
  const E = String(en ?? '').split(/\s+/).map(skelEn).filter(Boolean);
  if (!A.length || !E.length) return 0;
  const whole = ratio(A.join(''), E.join(''));
  const first = ratio(A[0], E[0]);
  const lastA = A[A.length - 1].replace(/^l/, ''); const lastE = E[E.length - 1].replace(/^l/, '');
  const last = ratio(lastA, lastE);
  return whole * 0.5 + first * 0.3 + last * 0.2;
}

/**
 * مطابقة قائمتين بأعلى درجة أولاً (كل عنصر يُستخدم مرة واحدة).
 * score(a, b) → رقم (أكبر = أفضل، أقل من minScore = لا تطابق). يُرجع لكل عنصر من left: { j, score, sure }
 * sure = الفرق واضح بينه وبين ثاني أفضل مرشح.
 */
export function assign(left, right, score, { minScore = 0.35, margin = 0.08 } = {}) {
  const pairs = [];
  left.forEach((a, i) => right.forEach((b, j) => { const s = score(a, b); if (s >= minScore) pairs.push({ i, j, s }); }));
  pairs.sort((x, y) => y.s - x.s || x.i - y.i || x.j - y.j);
  const out = left.map(() => ({ j: -1, score: 0, sure: false }));
  const usedL = new Set(); const usedR = new Set();
  for (const p of pairs) {
    if (usedL.has(p.i) || usedR.has(p.j)) continue;
    usedL.add(p.i); usedR.add(p.j);
    out[p.i] = { j: p.j, score: p.s, sure: false };
  }
  // واثق: لا يوجد مرشح آخر قريب منه (لنفس العنصر أو لنفس المقابل)
  out.forEach((o, i) => {
    if (o.j < 0) return;
    const rivals = pairs.filter((p) => (p.i === i && p.j !== o.j) || (p.j === o.j && p.i !== i));
    const best2 = Math.max(0, ...rivals.map((p) => p.s));
    o.sure = o.score - best2 >= margin;
  });
  return out;
}
