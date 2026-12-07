// قراءة الفاتورة التفصيلية للتأمينات الاجتماعية، وقراءة بيان سابق (تأمينات أو رواتب)، ومطابقة الأسماء العربية
import XLSX from 'xlsx';
import { SECTIONS, normCity } from '../common.js';

// ---------- توحيد النصوص ----------
/** عنوان عمود: بدون (ر.س) ورمز الريال الخاص والنقطتين والمسافات الزائدة */
export function normHeader(s) {
  return String(s ?? '')
    .replace(/[-]/g, '') // رمز الريال (U+EAA8) وغيره من الرموز الخاصة
    .replace(/\(\s*ر\.?\s*س\.?\s*\)/g, '')
    .replace(/[:：]/g, '')
    .replace(/[‎‏ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
/** توحيد الحروف العربية للمقارنة: أإآ→ا، ة→ه، ى→ي، بدون تشكيل ولا تطويل */
export function normAr(s) {
  return String(s ?? '')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/[‎‏ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
/** مفتاح الاسم: موحّد وبدون مسافات */
export const nameKey = (s) => normAr(s).replace(/\s+/g, '');
const labelKey = (s) => normAr(normHeader(s)).replace(/[\s()]/g, '');

const STOP = new Set(['بن', 'بنت', 'ابن', 'ال']);
/** كلمات الاسم: "عبد الله" تُدمج، و"بن/بنت" تُحذف */
export function nameTokens(s) {
  const t = normAr(s).replace(/[^ء-ي\s]/g, ' ').split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < t.length; i++) {
    if ((t[i] === 'عبد' || t[i] === 'ابو') && t[i + 1]) { out.push(t[i] + t[i + 1]); i++; continue; }
    if (!STOP.has(t[i])) out.push(t[i]);
  }
  return out;
}
function lev(a, b) {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}
const tokEq = (a, b) => a === b || (a.length >= 4 && b.length >= 4 && lev(a, b) <= 1);

/**
 * درجة تشابه اسم مختصر (من البيان) مع اسم كامل (من التأمينات) بين 0 و1.
 * الاسم الأول لازم يتطابق، ثم نسبة بقية كلمات الاسم المختصر الموجودة في الاسم الكامل.
 */
export function nameScore(short, full) {
  if (!short || !full) return 0;
  if (nameKey(short) === nameKey(full)) return 1;
  let a = nameTokens(short); let b = nameTokens(full);
  if (!a.length || !b.length) return 0;
  if (a.length > b.length) [a, b] = [b, a];
  const restA = a.slice(1); const restB = b.slice(1);
  const found = restA.filter((t) => restB.some((u) => tokEq(t, u))).length;
  const frac = restA.length ? found / restA.length : 0.3; // اسم من كلمة واحدة لا يكفي للتأكيد
  if (tokEq(a[0], b[0])) {
    const lastBonus = restA.length && tokEq(restA[restA.length - 1], restB[restB.length - 1] || '') ? 0 : -0.05;
    return Math.max(0, Math.min(1, 0.5 + 0.5 * frac + (frac === 1 ? 0 : lastBonus)));
  }
  return 0.4 * frac;
}

/**
 * مطابقة قائمتين بالأسماء: كل عنصر في left يأخذ أفضل عنصر في right (بدون تكرار).
 * يُرجع Map(leftIndex → { j, score, sure }) — sure إذا الدرجة ≥ الحد وبدون منافس بنفس الدرجة.
 */
export function matchNames(left, right, { min = 0.75, getL = (x) => x, getR = (x) => x } = {}) {
  const pairs = [];
  left.forEach((l, i) => right.forEach((r, j) => { const s = nameScore(getL(l), getR(r)); if (s >= 0.3) pairs.push({ i, j, s }); }));
  pairs.sort((x, y) => y.s - x.s);
  const usedL = new Set(); const usedR = new Set(); const out = new Map();
  for (const p of pairs) {
    if (usedL.has(p.i) || usedR.has(p.j)) continue;
    // منافس بنفس الدرجة على أي من الطرفين = غير مؤكد
    const tie = pairs.some((q) => q !== p && Math.abs(q.s - p.s) < 1e-9 && ((q.i === p.i && !usedR.has(q.j)) || (q.j === p.j && !usedL.has(q.i))));
    usedL.add(p.i); usedR.add(p.j);
    out.set(p.i, { j: p.j, score: p.s, sure: p.s >= min && !tie });
  }
  return out;
}

// ---------- الأشهر ----------
const AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'ابريل', 'مايو', 'يونيو', 'يوليو', 'اغسطس', 'سبتمبر', 'اكتوبر', 'نوفمبر', 'ديسمبر'];
const EN_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** "أكتوبر 2026" → "2026-10" */
export function periodFromText(s) {
  const t = normAr(s);
  const m = t.match(/(يناير|فبراير|مارس|ابريل|مايو|يونيو|يوليو|اغسطس|سبتمبر|اكتوبر|نوفمبر|ديسمبر)\s*(\d{4})/);
  if (!m) return null;
  return `${m[2]}-${String(AR_MONTHS.indexOf(m[1]) + 1).padStart(2, '0')}`;
}
/** "05 Dec 2025" → "2025-12-05" */
export function isoFromEn(s) {
  const m = String(s ?? '').trim().match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})$/);
  if (m) { const mi = EN_MONTHS.indexOf(m[2].toLowerCase()); if (mi >= 0) return `${m[3]}-${String(mi + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
  if (s instanceof Date) return s.toISOString().slice(0, 10);
  return String(s ?? '').trim() || null;
}
/** "2025-12-05" → "05/12/2025" */
export const dmy = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? iso.split('-').reverse().join('/') : (iso || ''));

// ---------- أدوات الورقة ----------
function grid(ws) {
  const rng = XLSX.utils.decode_range(ws['!ref'] || 'A1');
  const at = (r, c) => { const x = ws[XLSX.utils.encode_cell({ r, c })]; return x ? x.v : undefined; };
  return { rng, at };
}
const num = (v) => (typeof v === 'number' ? v : (typeof v === 'string' && /^-?[\d,]+(\.\d+)?$/.test(v.trim()) ? Number(v.replace(/,/g, '')) : null));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const findSheet = (wb, re) => wb.SheetNames.find((n) => re.test(normAr(n)));
/** أول رقم في صف فيه نص يطابق الشرط */
function valueByLabel(ws, test) {
  if (!ws) return null;
  const { rng, at } = grid(ws);
  for (let r = rng.s.r; r <= rng.e.r; r++) {
    let hit = false; const nums = [];
    for (let c = rng.s.c; c <= rng.e.c; c++) {
      const v = at(r, c);
      if (typeof v === 'string' && test(normAr(normHeader(v)))) hit = true;
      else if (typeof v === 'number') nums.push(v);
    }
    if (hit && nums.length) return nums[0];
  }
  return null;
}
/** صف العناوين: أول صف فيه كل العناوين المطلوبة → { row, cols: {عنوان: عمود} } */
function headerRow(ws, wanted, { from = 0 } = {}) {
  const { rng, at } = grid(ws);
  const keys = wanted.map((w) => normAr(w));
  for (let r = Math.max(rng.s.r, from); r <= rng.e.r; r++) {
    const cols = {};
    for (let c = rng.s.c; c <= rng.e.c; c++) {
      const v = at(r, c);
      if (typeof v !== 'string') continue;
      const k = normAr(normHeader(v));
      const i = keys.indexOf(k);
      if (i >= 0 && cols[wanted[i]] == null) cols[wanted[i]] = c;
    }
    if (wanted.every((w) => cols[w] != null)) return { row: r, cols };
  }
  return null;
}
const ID_RE = /(\d{8,12})/;
const idOf = (v) => { if (typeof v === 'number') return String(Math.round(v)); const m = String(v ?? '').match(ID_RE); return m ? m[1] : null; };

/**
 * يقرأ الفاتورة التفصيلية للتأمينات.
 * يُرجع { invoicePeriod, periodText, dueText, target, invoiceAmount, lateFines, subsSheetTotal, subsTotal, adjsTotal, subs, adjs, warnings }
 */
export function parseGosiInvoice(buf) {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const warnings = [];
  const sumName = findSheet(wb, /ملخص/);
  const subName = findSheet(wb, /^الاشتراكات/);
  const adjName = findSheet(wb, /التسويات المدينه/);
  if (!subName) throw new Error('الملف لا يحتوي ورقة «الاشتراكات»، تأكدي أنه الفاتورة التفصيلية من التأمينات');
  const sumWs = sumName ? wb.Sheets[sumName] : null;

  // فترة الفاتورة: نص "شهر سنة" في أول الصفوف (بجانب "الفاتورة التفصيلية لـ")
  let periodText = ''; let invoicePeriod = null;
  for (const n of [sumName, subName].filter(Boolean)) {
    const { rng, at } = grid(wb.Sheets[n]);
    for (let r = rng.s.r; r <= Math.min(rng.e.r, 6) && !invoicePeriod; r++) {
      for (let c = rng.s.c; c <= rng.e.c; c++) {
        const v = at(r, c);
        if (typeof v === 'string' && periodFromText(v)) { invoicePeriod = periodFromText(v); periodText = v.replace(/الفاتورة التفصيلية لـ?/, '').trim(); break; }
      }
    }
    if (invoicePeriod) break;
  }
  if (!invoicePeriod) warnings.push('ما عرفت شهر الفاتورة من الملف');

  // الموعد النهائي للسداد: في نفس الصف نص الشهر والسنة ورقم اليوم
  let dueText = '';
  if (sumWs) {
    const { rng, at } = grid(sumWs);
    for (let r = rng.s.r; r <= rng.e.r && !dueText; r++) {
      const vals = []; let hit = false;
      for (let c = rng.s.c; c <= rng.e.c; c++) { const v = at(r, c); if (v == null || v === '') continue; if (typeof v === 'string' && /الموعد النهائي للسداد/.test(v)) hit = true; else vals.push(v); }
      if (hit) {
        const my = vals.find((v) => typeof v === 'string' && periodFromText(v));
        const day = vals.find((v) => /^\d{1,2}$/.test(String(v).trim()));
        dueText = [day, my].filter(Boolean).map((v) => String(v).trim()).join(' ');
      }
    }
  }
  const target = valueByLabel(sumWs, (t) => t === 'مستحقات الشهر الحالي');
  const invoiceAmount = valueByLabel(sumWs, (t) => t === 'مبلغ الفاتوره');
  const lateFines = valueByLabel(sumWs, (t) => t === 'غرامات تاخير السداد');
  if (target == null) warnings.push('ما لقيت «مستحقات الشهر الحالي» في ملخص الفاتورة');

  // ---------- الاشتراكات ----------
  const subWs = wb.Sheets[subName];
  const hdr = headerRow(subWs, ['اسم المشترك', 'رقم الهوية', 'المبلغ الإجمالي']);
  if (!hdr) throw new Error('ما لقيت عناوين الأعمدة في ورقة «الاشتراكات» (اسم المشترك، رقم الهوية، المبلغ الإجمالي)');
  const more = headerRow(subWs, ['الجنسية'], { from: hdr.row })?.cols || {};
  const optional = (label) => { const h = headerRow(subWs, [label], { from: hdr.row }); return h && h.row <= hdr.row + 6 ? h.cols[label] : null; };
  const cWage = optional('الأجر الخاضع للاشتراك'); const cRate = optional('معدل الحساب'); const cUnit = optional('وحدة الاشتراك');
  const { rng, at } = grid(subWs);
  const subs = [];
  for (let r = hdr.row + 1; r <= rng.e.r; r++) {
    const name = at(r, hdr.cols['اسم المشترك']);
    const nid = idOf(at(r, hdr.cols['رقم الهوية']));
    const total = num(at(r, hdr.cols['المبلغ الإجمالي']));
    if (!nid || typeof name !== 'string' || !name.trim() || total == null) continue;
    subs.push({
      nid, name: name.replace(/\s+/g, ' ').trim(), total: r2(total), row: r + 1,
      nationality: String(at(r, more['الجنسية']) ?? '').trim(),
      wage: cWage != null ? num(at(r, cWage)) : null,
      rate: cRate != null ? String(at(r, cRate) ?? '').trim() : '',
      unit: cUnit != null ? String(at(r, cUnit) ?? '').trim() : '',
    });
  }
  const subsSheetTotal = valueByLabel(subWs, (t) => t === 'الاجمالي');

  // ---------- التسويات المدينة ----------
  const adjs = [];
  if (adjName) {
    const ws = wb.Sheets[adjName];
    const h = headerRow(ws, ['المبلغ الإجمالي', 'غرامات التأخير', 'تفاصيل الاشتراك']);
    if (h) {
      const g = grid(ws);
      const sub = headerRow(ws, ['من', 'إلى'], { from: h.row });
      const cFrom = sub && sub.row <= h.row + 8 ? sub.cols['من'] : null;
      const cTo = sub && sub.row <= h.row + 8 ? sub.cols['إلى'] : null;
      const cDate = headerRow(ws, ['تاريخ التسوية'], { from: h.row })?.cols['تاريخ التسوية'];
      const cName = h.cols['تفاصيل الاشتراك'];
      for (let r = (sub ? sub.row : h.row) + 1; r <= g.rng.e.r; r++) {
        const total = num(g.at(r, h.cols['المبلغ الإجمالي']));
        const name = g.at(r, cName);
        if (total == null || typeof name !== 'string' || !name.trim()) continue;
        let nid = null;
        for (let k = 0; k <= 4 && !nid; k++) { const v = g.at(r + k, cName); if (typeof v === 'string' && /الهويه|الهوية|اقامه|إقامة|\d{8,}/.test(v)) nid = idOf(v); }
        adjs.push({
          nid, name: name.replace(/\s+/g, ' ').trim(), total: r2(total), fine: r2(num(g.at(r, h.cols['غرامات التأخير'])) || 0), row: r + 1,
          from: cFrom != null ? isoFromEn(g.at(r, cFrom)) : null, to: cTo != null ? isoFromEn(g.at(r, cTo)) : null,
          date: cDate != null ? isoFromEn(g.at(r, cDate)) : null,
        });
        if (!nid) warnings.push(`تسوية بدون رقم هوية في الصف ${r + 1}`);
      }
    }
  }
  const subsTotal = r2(subs.reduce((s, x) => s + x.total, 0));
  const adjsTotal = r2(adjs.reduce((s, x) => s + x.total, 0));
  if (subsSheetTotal != null && Math.abs(r2(subsSheetTotal) - subsTotal) > 0.005) warnings.push(`مجموع صفوف الاشتراكات ${subsTotal} لا يساوي إجمالي الورقة ${r2(subsSheetTotal)}`);
  if (!subs.length) warnings.push('ما لقيت أي مشتركة في ورقة «الاشتراكات»');
  return {
    invoicePeriod, periodText, dueText, target: target == null ? null : r2(target), invoiceAmount: invoiceAmount == null ? null : r2(invoiceAmount),
    lateFines: r2(lateFines || 0), subsSheetTotal: subsSheetTotal == null ? null : r2(subsSheetTotal), subsTotal, adjsTotal, subs, adjs, warnings,
  };
}

// ---------- البيان السابق (تأمينات أو رواتب) ----------
const SECTION_BY_LABEL = new Map(SECTIONS.map((s) => [labelKey(s.label), s.key]));
export const sectionKeyOf = (label) => SECTION_BY_LABEL.get(labelKey(label)) || null;

/**
 * يقرأ بيان (تأمينات أو رواتب) بأقسامه: { sections: { key: [{ name, amount, city, row }] }, order: [{ key, name, city, amount }] }
 * يتوقف عند صف "إجمالي الرواتب".
 */
export function parseStatement(buf) {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const { rng, at } = grid(ws);
  let cNo = 1; let cName = 2; let cAmt = 3; let cCity = 4;
  const sections = Object.fromEntries(SECTIONS.map((s) => [s.key, []]));
  const order = [];
  let cur = null;
  for (let r = rng.s.r; r <= rng.e.r; r++) {
    const texts = [];
    for (let c = rng.s.c; c <= rng.e.c; c++) { const v = at(r, c); if (typeof v === 'string' && v.trim()) texts.push({ c, v }); }
    if (texts.some((t) => /إجمالي الرواتب|اجمالي الرواتب|حسب المدينة/.test(t.v))) { if (cur) break; }
    const sec = texts.map((t) => sectionKeyOf(t.v)).find(Boolean);
    if (sec) {
      cur = sec;
      const cityHdr = texts.find((t) => normHeader(t.v) === 'المدينة'); if (cityHdr) cCity = cityHdr.c;
      continue;
    }
    const nameHdr = texts.find((t) => /^الإسم|^الاسم/.test(normHeader(t.v)));
    if (nameHdr) {
      cName = nameHdr.c;
      const noHdr = texts.find((t) => normHeader(t.v) === 'م'); if (noHdr) cNo = noHdr.c;
      const amtHdr = texts.find((t) => /الراتب|المبلغ/.test(t.v)); if (amtHdr) cAmt = amtHdr.c;
      continue;
    }
    if (!cur) continue;
    const no = at(r, cNo); const name = at(r, cName);
    if (typeof no !== 'number' || typeof name !== 'string' || !name.trim()) continue;
    const amount = num(at(r, cAmt));
    let city = SECTIONS.find((s) => s.key === cur).city ? normCity(at(r, cCity)) : '';
    if (/^[؟?\-–]*$/.test(city)) city = ''; // "؟" = مدينة غير معروفة
    const row = { key: cur, name: name.replace(/\s+/g, ' ').trim(), amount: amount == null ? null : r2(amount), city, row: r + 1 };
    sections[cur].push(row); order.push(row);
  }
  return { sections, order };
}
