// حساب مسير الرواتب لكل موظفة، وصف ملف البنك، ونموذج بيان الرواتب (الأقسام وجدول المدن) — دوال بدون قاعدة بيانات
import { SECTIONS, CITY_ORDER, normCity, cityRank, roundHalfUp, r2 } from '../common.js';

export const SHEET_JAM = 'الجمعية';
export const SHEET_DOR = 'الدور';
export const SANED_RATE = 0.0075;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
/** هل بدل السكن = 15% من الأساسي (يُكتب في المسير كمعادلة =F*15%) */
export const housingIs15 = (basic, housing) => Math.abs(num(housing) - num(basic) * 0.15) < 0.006;
const isWhole = (n) => Math.abs(n - Math.round(n)) < 1e-9;

/**
 * سطر المسير لموظفة في شهر. line = { sheet, basic, housing, transport, nature, days, ot, part_deduct, extra_deduct,
 *   ins_rate, saned_rate, ins_override, saned_override, prorate_ins, bank_exact }
 * القيم المحسوبة تطابق ما يحسبه Excel من الخلايا المكتوبة (معادلة أو قيمة).
 */
export function calcLine(line) {
  const basic = num(line.basic); const housing = num(line.housing); const transport = num(line.transport);
  const days = line.days == null || line.days === '' ? 30 : num(line.days);
  const nature = num(line.nature); const ot = num(line.ot);
  const basicE = (basic / 30) * days;
  const housingE = (housing / 30) * days;
  const transportE = (transport / 30) * days;
  const total = basicE + housingE + transportE + nature + ot;
  const part = num(line.part_deduct) + num(line.extra_deduct);
  const rate = line.ins_rate == null || line.ins_rate === '' ? 0.09 : num(line.ins_rate);
  const sanedRate = line.saned_rate == null || line.saned_rate === '' ? SANED_RATE : num(line.saned_rate);
  const partial = days < 30;
  const prorate = partial && !!line.prorate_ins;
  const jam = line.sheet === SHEET_JAM;
  // التأمينات: أجر الاشتراك = الأساسي + السكن مقرباً لأقرب ريال (كما في التأمينات)، أو أيام الشهر لمن بدأت أثناءه
  const insWage = basic + roundHalfUp(housing);
  const pick = (override, r) => {
    if (override != null && override !== '') return { v: num(override), mode: 'override' };
    if (prorate) return { v: (basicE + housingE) * r, mode: 'prorated' };
    if (jam && isWhole(housing)) return { v: (basic + housing) * r, mode: 'formula' };
    return { v: r2(insWage * r), mode: 'value' };
  };
  const ins = pick(line.ins_override, rate);
  const saned = pick(line.saned_override, sanedRate);
  const ded = part + ins.v + saned.v;
  const net = total - ded;
  // ملف البنك: كل عمود مقرب لأقرب ريال، والصافي = أساسي + سكن + بدلات − حسميات
  const F = roundHalfUp(basic); const G = roundHalfUp(housing); const H = roundHalfUp(transport + nature + ot);
  let I; let A;
  if (partial || line.bank_exact) { A = roundHalfUp(net); I = F + G + H - A; } else { I = roundHalfUp(ded); A = F + G + H - I; }
  return {
    days, basicE, housingE, transportE, nature, ot, total, part, rate, sanedRate, ins: ins.v, insMode: ins.mode, saned: saned.v, sanedMode: saned.mode,
    ded, net, partial, prorate, bank: { A, F, G, H, I }, gap: r2(A - net),
  };
}

/** أيام العمل في الشهر من تاريخ البداية/النهاية (الشهر = 30 يوماً) */
export function daysInPeriod(period, { start, end } = {}) {
  let from = 1; let to = 30;
  const inP = (d) => d && String(d).slice(0, 7) === period;
  if (inP(start)) from = Math.min(30, Number(String(start).slice(8, 10)) || 1);
  if (inP(end)) to = Math.min(30, Number(String(end).slice(8, 10)) || 30);
  return Math.max(0, to - from + 1);
}

/** ترتيب المسير: الجمعية أولاً ثم الدور، وداخل كل ورقة بالترتيب */
export const msirOrder = (a, b) => (a.sheet === b.sheet ? 0 : a.sheet === SHEET_JAM ? -1 : 1) || (num(a.sort) - num(b.sort)) || String(a.name_ar).localeCompare(String(b.name_ar), 'ar');

/**
 * نموذج بيان الرواتب: lines (مع calc و placement { section, city } و aid) → أقسام + جدول المدن + تنبيهات
 * order: ترتيب الأسماء في بيان الشهر السابق (Map الاسم → موضعه) — تبقى كل موظفة في مكانها، والجديدات في آخر قسمها
 */
export const bayanName = (s) => String(s || '').replace(/\s+/g, ' ').trim();
export function bayanModel(lines, { order } = {}) {
  const pos = (l) => (order?.has(bayanName(l.name_ar)) ? order.get(bayanName(l.name_ar)) : Infinity);
  const ordered = [...lines].sort((a, b) => (order && pos(a) !== pos(b) ? (pos(a) === Infinity ? 1 : pos(b) === Infinity ? -1 : pos(a) - pos(b)) : 0) || msirOrder(a, b));
  const warnings = [];
  const sections = SECTIONS.map((s) => ({ ...s, rows: [] }));
  for (const l of ordered) {
    let sec = sections.find((s) => s.key === l.placement?.section);
    if (!sec) {
      warnings.push({ nid: l.national_id, msg: `«${l.name_ar}» بدون قسم في البيان — وُضعت في قسم موظفات دور الإيواء بدون مدينة` });
      sec = sections.find((s) => s.key === 'shelter');
    }
    const city = sec.city ? normCity(l.placement?.city || '') : '';
    if (sec.city && !city) warnings.push({ nid: l.national_id, msg: `«${l.name_ar}» بدون مدينة — خانة المدينة صفراء ولا تدخل في جدول المدن` });
    sec.rows.push({ nid: l.national_id, name: l.name_ar, amount: l.calc.bank.A, city, aid: !!l.aid && sec.key === 'shelter' });
  }
  sections.forEach((s) => { s.total = s.rows.reduce((t, r) => t + r.amount, 0); });
  const grand = sections.reduce((t, s) => t + s.total, 0);
  const shelter = sections.find((s) => s.key === 'shelter');
  const cities = [...new Set([...CITY_ORDER, ...shelter.rows.map((r) => r.city).filter(Boolean)])].sort((a, b) => cityRank(a) - cityRank(b) || a.localeCompare(b, 'ar'));
  const cityRows = cities.map((c) => ({ label: c, kind: 'city', city: c, amount: shelter.rows.filter((r) => r.city === c && !r.aid).reduce((t, r) => t + r.amount, 0) }));
  const cases = sections.find((s) => s.key === 'shelter_cases');
  const caseRows = cases.rows.map((r) => ({ label: `${r.name} (${r.city || '—'})`, kind: 'case', nid: r.nid, amount: r.amount }));
  const hq = sections.find((s) => s.key === 'hq_cases');
  const aidRows = shelter.rows.filter((r) => r.aid);
  const tail = [
    { label: 'قسم الإدارة', kind: 'admin', amount: sections.find((s) => s.key === 'admin').total },
    { label: 'قسم النشاط', kind: 'activity', amount: sections.find((s) => s.key === 'activity').total },
    { label: 'قسم المساعدات', kind: 'aid', amount: hq.total + aidRows.reduce((t, r) => t + r.amount, 0) },
  ];
  const table = [...cityRows, ...caseRows, ...tail];
  const tableTotal = table.reduce((t, r) => t + r.amount, 0);
  if (tableTotal !== grand) warnings.push({ msg: `جدول المدن (${tableTotal}) لا يساوي إجمالي الرواتب (${grand}) — راجعي الموظفات بدون مدينة` });
  return { sections, grand, table, tableTotal, warnings };
}
