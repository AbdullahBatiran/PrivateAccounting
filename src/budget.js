// الموازنة التقديرية: بنود الموازنة لكل برنامج/قسم (فروع النظام)، ومقارنتها بالفعلي من التقرير المالي
import { q } from './db.js';
import { reportRows, ordersCityId } from './expenses.js';

export const EXPENSE_CATEGORIES = [
  'الرواتب والأجور', 'التأمينات الاجتماعية والطبية', 'الإيجارات', 'الإعاشة والكسوة', 'الصيانة والخدمات',
  'الكهرباء والمياه والاتصالات', 'المواصلات والتنقلات', 'البرامج والأنشطة', 'المساعدات النقدية والعينية',
  'الأثاث والأجهزة والتجهيزات (رأسمالية)', 'مصروفات عمومية وإدارية', 'أخرى',
];
export const REVENUE_SOURCES = ['إسناد حكومي (عقد الوزارة)', 'تبرعات', 'منصات التبرع', 'أوقاف واستثمارات', 'اشتراكات', 'أخرى'];

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const HQ_RE = /المقر الرئيسي/;
export const SUB_KINDS = ['برنامج', 'نشاط'];
const quarterOf = (date) => (/^\d{4}-\d{2}/.test(date || '') ? Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1 : null);

/** البرامج والأقسام = فروع النظام (المدن) ما عدا مجلد أوامر الصرف */
export function programs() {
  return q.all('SELECT id, name FROM cities WHERE is_active = 1 AND id IS NOT ? ORDER BY id', ordersCityId());
}

export function budgetLines(year) {
  return q.all('SELECT * FROM budget_lines WHERE year = ? AND deleted_at IS NULL ORDER BY section DESC, city_id, category, id', year);
}

/** الفعلي من التقرير المالي لسنة: لكل برنامج المجموع وكل ربع وكل نوع صرف */
export function actuals(year) {
  const progs = programs();
  const byName = new Map(progs.map((p) => [p.name.trim(), p.id]));
  const out = new Map(progs.map((p) => [p.id, { total: 0, q: [0, 0, 0, 0], byType: {} }]));
  let unassigned = 0;
  for (const r of reportRows({})) {
    if (!r.amount || !String(r.date || '').startsWith(String(year))) continue;
    // المدينة المعدّلة يدوياً في التقرير لها الأولوية
    const cityId = (r.edited?.city && byName.get(String(r.city).trim())) || r.cityId;
    const a = out.get(cityId);
    if (!a) { unassigned += Number(r.amount); continue; }
    a.total += Number(r.amount);
    const qq = quarterOf(r.date); if (qq) a.q[qq - 1] += Number(r.amount);
    const t = r.type || 'بدون نوع'; a.byType[t] = (a.byType[t] || 0) + Number(r.amount);
  }
  for (const a of out.values()) { a.total = r2(a.total); a.q = a.q.map(r2); for (const k of Object.keys(a.byType)) a.byType[k] = r2(a.byType[k]); }
  const rev = q.all("SELECT amount, date FROM revenues WHERE deleted_at IS NULL AND date LIKE ?", `${year}-%`);
  const revenue = { total: r2(rev.reduce((s, x) => s + (Number(x.amount) || 0), 0)), q: [0, 0, 0, 0] };
  for (const x of rev) { const qq = quarterOf(x.date); if (qq) revenue.q[qq - 1] = r2(revenue.q[qq - 1] + (Number(x.amount) || 0)); }
  return { byProgram: out, revenue, unassigned: r2(unassigned) };
}

/** ملخص الموازنة: لكل برنامج المخصص والفعلي والمتبقي ونسبة التنفيذ */
export function budgetSummary(year) {
  const lines = budgetLines(year);
  const act = actuals(year);
  const prev = actuals(year - 1); // فعلي السنة السابقة: مرجع لتقدير بنود العام القادم
  const progs = programs().map((p) => {
    const ls = lines.filter((l) => l.section === 'expense' && l.city_id === p.id);
    const budget = r2(ls.reduce((s, l) => s + l.amount, 0));
    const a = act.byProgram.get(p.id);
    // المقر الرئيسي: كل برنامج ونشاط سطر مستقل بمخصصه
    const isHQ = HQ_RE.test(p.name);
    const subs = [];
    if (isHQ) {
      for (const l of ls) {
        const kind = l.sub ? l.sub_kind || 'برنامج' : ''; const name = l.sub || '';
        let g = subs.find((x) => x.kind === kind && x.name === name);
        if (!g) { g = { kind, name, lines: [], budget: 0 }; subs.push(g); }
        g.lines.push(l); g.budget = r2(g.budget + l.amount);
      }
      subs.sort((x, y) => (x.name ? 1 : 0) - (y.name ? 1 : 0) || SUB_KINDS.indexOf(x.kind) - SUB_KINDS.indexOf(y.kind) || x.name.localeCompare(y.name, 'ar'));
    }
    return {
      ...p, isHQ, subs, lines: ls, budget, actual: a.total, q: a.q, byType: a.byType, prevActual: prev.byProgram.get(p.id).total,
      remaining: r2(budget - a.total), pct: budget ? Math.round((a.total / budget) * 1000) / 10 : null,
      over: budget > 0 && a.total > budget, near: budget > 0 && a.total <= budget && a.total >= budget * 0.9,
    };
  });
  const revenueLines = lines.filter((l) => l.section === 'revenue');
  const revBudget = r2(revenueLines.reduce((s, l) => s + l.amount, 0));
  const expBudget = r2(progs.reduce((s, p) => s + p.budget, 0));
  const expActual = r2(progs.reduce((s, p) => s + p.actual, 0) + act.unassigned);
  return {
    year, programs: progs, revenueLines,
    totals: {
      revBudget, revActual: act.revenue.total, revQ: act.revenue.q,
      expBudget, expActual, unassigned: act.unassigned,
      prevExp: r2([...prev.byProgram.values()].reduce((s, a) => s + a.total, 0) + prev.unassigned), prevRev: prev.revenue.total,
      surplusBudget: r2(revBudget - expBudget), surplusActual: r2(act.revenue.total - expActual),
      pct: expBudget ? Math.round((expActual / expBudget) * 1000) / 10 : null,
    },
  };
}
