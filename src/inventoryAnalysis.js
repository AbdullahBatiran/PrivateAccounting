// تحليل استهلاك المخزون حسب عدد الحالات: لكل دار ولكل صنف الكمية المستخدمة مقسومة على «حالة × شهر»
// (مجموع عدد حالات الدار في كل شهر مجرود)، ومقارنتها بمتوسط الدور التي لديها نفس الصنف.
// عدد الحالات من تقرير الحالات لنفس الشهر، وإن لم يُرفع: العدد الذي كتبته الدار مع الجرد
import { q } from './db.js';
import { DARS, REGIONS, normKey } from './cases.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
export const HIGH = 1.5; // أعلى من المتوسط بنسبة 50% فأكثر
export const LOW = 0.5;  // أقل من نصف المتوسط

/** دور تقرير الحالات المقابلة لدار المخزون: «دار جده» ← جدة، «دار عسير» ← أبها وبيشة */
export function caseDarsOf(cityName) {
  const k = normKey(cityName);
  const d = DARS.find((x) => normKey(x) === k);
  if (d) return [d];
  const r = REGIONS.find((x) => normKey(x.title) === k || normKey(x.title).endsWith(k));
  return r ? r.dars : [];
}

const itemKey = (name, unit) => `${normKey(name)}|${normKey(unit)}`;
const statusOf = (ratio, n) => (ratio == null || n < 2 ? null : ratio >= HIGH ? 'high' : ratio <= LOW ? 'low' : 'normal');

/**
 * from/to: YYYY-MM. caseStats(period) → Map(اسم دار التقرير → { cases, days }) أو null
 * يعيد { dars, items, months } — dars: لكل دار الأشهر والحالات وأصنافها بمعدلاتها؛ items: لكل صنف الدور ومتوسطه
 */
export function consumptionAnalysis({ from, to, caseStats }) {
  const counts = q.all(`SELECT ic.id, ic.city_id, ic.period, ic.cases_count, c.name AS city FROM inventory_counts ic JOIN cities c ON c.id = ic.city_id
    WHERE ic.reopened_at IS NULL AND ic.period >= ? AND ic.period <= ? ORDER BY c.id, ic.period`, from, to);
  const statsCache = new Map();
  const stats = (p) => { if (!statsCache.has(p)) statsCache.set(p, caseStats(p)); return statsCache.get(p); };
  const dars = new Map();
  for (const c of counts) {
    let d = dars.get(c.city_id);
    if (!d) { d = { cityId: c.city_id, name: c.city, months: [], caseMonths: 0, days: 0, sources: new Set(), items: new Map() }; dars.set(c.city_id, d); }
    // عدد حالات الشهر
    const st = stats(c.period); const names = caseDarsOf(c.city);
    let cases = null; let days = null; let source = null;
    if (st && names.length) {
      cases = names.reduce((s, n) => s + (st.get(n)?.cases || 0), 0);
      days = names.reduce((s, n) => s + (st.get(n)?.days || 0), 0);
      source = 'report';
    }
    if ((cases == null || (!cases && c.cases_count)) && c.cases_count != null) { cases = c.cases_count; days = null; source = 'dar'; }
    d.months.push({ period: c.period, cases, days, source });
    if (source) d.sources.add(source);
    const lines = q.all('SELECT name, unit, grp, purchased, used FROM inventory_lines WHERE count_id = ? ORDER BY sort', c.id);
    for (const l of lines) {
      const k = itemKey(l.name, l.unit);
      let it = d.items.get(k);
      if (!it) { it = { key: k, name: l.name, unit: l.unit, grp: l.grp || '', used: 0, purchased: 0, usedWithCases: 0, caseMonths: 0, monthly: [] }; d.items.set(k, it); }
      it.used += Number(l.used) || 0; it.purchased += Number(l.purchased) || 0;
      if (cases > 0) { it.usedWithCases += Number(l.used) || 0; it.caseMonths += cases; }
      it.monthly.push({ period: c.period, used: Number(l.used) || 0, cases });
    }
    if (cases > 0) d.caseMonths += cases;
    if (days) d.days += days;
  }
  // معدل كل صنف لكل دار، ثم متوسط الدور لكل صنف (مجموع المستخدم ÷ مجموع حالة×شهر)
  const items = new Map();
  for (const d of dars.values()) {
    for (const it of d.items.values()) {
      it.rate = it.caseMonths ? r3(it.usedWithCases / it.caseMonths) : null;
      let g = items.get(it.key);
      if (!g) { g = { key: it.key, name: it.name, unit: it.unit, grp: it.grp, dars: [], used: 0, caseMonths: 0 }; items.set(it.key, g); }
      g.dars.push({ cityId: d.cityId, name: d.name, used: r2(it.used), purchased: r2(it.purchased), caseMonths: it.caseMonths, rate: it.rate });
      if (it.rate != null) { g.used += it.usedWithCases; g.caseMonths += it.caseMonths; }
    }
  }
  for (const g of items.values()) {
    g.avg = g.caseMonths ? r3(g.used / g.caseMonths) : null;
    g.withRate = g.dars.filter((x) => x.rate != null).length;
    for (const x of g.dars) { x.ratio = g.avg && x.rate != null ? r2(x.rate / g.avg) : null; x.status = statusOf(x.ratio, g.withRate); }
    g.dars.sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
    g.used = r2(g.used);
  }
  const darList = [...dars.values()].map((d) => {
    const list = [...d.items.values()].map((it) => {
      const g = items.get(it.key);
      const ratio = g.avg && it.rate != null ? r2(it.rate / g.avg) : null;
      return { ...it, used: r2(it.used), purchased: r2(it.purchased), avg: g.avg, darsWithItem: g.withRate, ratio, status: statusOf(ratio, g.withRate) };
    }).sort((a, b) => (b.ratio ?? -1) - (a.ratio ?? -1) || a.name.localeCompare(b.name, 'ar'));
    return {
      cityId: d.cityId, name: d.name, months: d.months, caseMonths: d.caseMonths, days: d.days,
      source: d.sources.has('report') && d.sources.has('dar') ? 'mixed' : [...d.sources][0] || null,
      avgCases: d.months.filter((m) => m.cases != null).length ? r2(d.caseMonths / d.months.filter((m) => m.cases != null).length) : null,
      items: list,
      high: list.filter((x) => x.status === 'high'), low: list.filter((x) => x.status === 'low'),
      missingCases: d.months.filter((m) => !m.cases).map((m) => m.period),
    };
  });
  // أبرز الملاحظات: أعلى الأصناف استهلاكاً للحالة مقارنة بالمتوسط
  const top = darList.flatMap((d) => d.high.map((x) => ({ dar: d.name, cityId: d.cityId, ...x }))).sort((a, b) => b.ratio - a.ratio).slice(0, 8);
  return {
    from, to, dars: darList,
    items: [...items.values()].sort((a, b) => b.dars.length - a.dars.length || a.name.localeCompare(b.name, 'ar')),
    top,
  };
}
