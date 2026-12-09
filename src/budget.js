// الموازنة التقديرية: بنود الموازنة لكل برنامج/قسم (فروع النظام)، ومقارنتها بالفعلي من التقرير المالي
import { q, db } from './db.js';
import { reportRows, ordersCityId } from './expenses.js';

// تصنيفات بنود المصروفات (بالترتيب المعتمد)، وتُضاف إليها التصنيفات التي تضيفها المشرفة
export const EXPENSE_CATEGORIES = [
  'الرواتب والأجور', 'التأمينات الاجتماعية', 'التأمين الطبي', 'مصاريف حكومية', 'الإيجارات', 'كهرباء وهاتف ومياه',
  'المواصلات والتنقلات', 'صيانة وإصلاح', 'مصروفات نهاية الخدمة', 'مصروفات اجازات', 'عمولات بنكية', 'استشارات مهنية',
  'تدريب وتأهيل', 'مستلزمات عامة', 'أخرى', 'مصروفات محملة على النشاط', 'كسوة', 'إعاشة', 'أمن وسلامة',
  'عاملات وحراسات أمنية', 'انتداب وسفر', 'دعم الايواء', 'جلسات الدعم', 'المساعدات النقدية المقيدة',
  'المساعدات النقدية غير المقيدة', 'المساعدات العينية', 'مساعدات أثاث وأجهزة (ليست أصول)', 'مساعدات القضايا القانونية للحالات',
];
db.exec('CREATE TABLE IF NOT EXISTS budget_categories (name TEXT PRIMARY KEY, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\')))');
/** كل تصنيفات المصروفات: المعتمدة، ثم المضافة، ثم أي تصنيف قديم مستخدم في البنود */
export function expenseCategories() {
  const extra = [
    ...q.all('SELECT name FROM budget_categories ORDER BY created_at').map((r) => r.name),
    ...q.all("SELECT DISTINCT category FROM budget_lines WHERE section = 'expense' AND deleted_at IS NULL AND category <> ''").map((r) => r.category),
  ];
  return [...new Set([...EXPENSE_CATEGORIES, ...extra])];
}
/** يحفظ تصنيفاً جديداً كتبته المشرفة ليظهر في القائمة دائماً */
export function rememberCategory(name, userId) {
  if (name && !EXPENSE_CATEGORIES.includes(name)) q.run('INSERT OR IGNORE INTO budget_categories (name, created_by) VALUES (?, ?)', name, userId ?? null);
}
export const REVENUE_SOURCES = ['إسناد حكومي (عقد الوزارة)', 'تبرعات', 'منصات التبرع', 'أوقاف واستثمارات', 'اشتراكات', 'أخرى'];

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const HQ_RE = /المقر الرئيسي/;
// تصنيف بنود المقر الرئيسي: كل برنامج/نشاط أو إدارة سطر مستقل بمخصصه
export const SUB_KINDS = ['إدارة', 'برامج وأنشطة'];
export const KIND_LABELS = { 'إدارة': 'الإدارة', 'برامج وأنشطة': 'البرامج والأنشطة' };
/** قسم بند المقر: «إدارة» أو «برامج وأنشطة» (الأنواع القديمة «برنامج»/«نشاط» = برامج وأنشطة)، و'' إن لم يُحدَّد */
export function kindOf(l) {
  const k = String(l?.sub_kind ?? l?.subKind ?? '').trim();
  if (k === 'إدارة') return 'إدارة';
  if (['برامج وأنشطة', 'برنامج', 'نشاط'].includes(k)) return 'برامج وأنشطة';
  return l?.sub ? 'برامج وأنشطة' : '';
}
const quarterOf = (date) => (/^\d{4}-\d{2}/.test(date || '') ? Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1 : null);

/** فروع لا تظهر في الموازنة (مصروفاتها الفعلية تبقى في الإجمالي) */
export const NOT_BUDGETED = /مخزون الجمعي|دور ال[إا]يواء|الخدمات التطوعي/;
/** البرامج والأقسام = فروع النظام (المدن) ما عدا مجلد أوامر الصرف وما سبق */
export function programs() {
  return q.all('SELECT id, name FROM cities WHERE is_active = 1 AND id IS NOT ? ORDER BY id', ordersCityId()).filter((c) => !NOT_BUDGETED.test(c.name));
}

export function budgetLines(year) {
  return q.all('SELECT * FROM budget_lines WHERE year = ? AND deleted_at IS NULL ORDER BY section DESC, city_id, id', year);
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
    // المقر: قسمان ثابتان (الإدارة، البرامج والأنشطة) تحت كل منهما بنوده، وبنود قديمة لم يُحدَّد قسمها إن وُجدت
    const kinds = [];
    if (isHQ) {
      for (const kind of [...SUB_KINDS, '']) {
        const kl = ls.filter((l) => kindOf(l) === kind); // بترتيب الإدخال
        if (!kind && !kl.length) continue;
        const names = [];
        for (const l of kl) {
          if (!l.sub) continue;
          let g = names.find((x) => x.name === l.sub);
          if (!g) { g = { name: l.sub, budget: 0 }; names.push(g); }
          g.budget = r2(g.budget + l.amount);
        }
        kinds.push({ kind, label: kind ? KIND_LABELS[kind] : 'بنود لم يُحدَّد قسمها', lines: kl, names, budget: r2(kl.reduce((s, l) => s + l.amount, 0)) });
      }
    }
    return {
      ...p, isHQ, kinds, lines: ls, budget, actual: a.total, q: a.q, byType: a.byType, prevActual: prev.byProgram.get(p.id).total,
      remaining: r2(budget - a.total), pct: budget ? Math.round((a.total / budget) * 1000) / 10 : null,
      over: budget > 0 && a.total > budget, near: budget > 0 && a.total <= budget && a.total >= budget * 0.9,
    };
  });
  // نافذة الملخص: الدور كلها في سطر واحد (مجموعها)، وتفاصيل كل دار تحته عند الطلب
  const isDar = (p) => /^دار\s/.test(p.name.trim());
  const dars = progs.filter(isDar);
  const summaryRows = [];
  for (const p of progs) {
    if (!isDar(p)) { summaryRows.push(p); continue; }
    if (p !== dars[0]) continue;
    const sumOf = (k) => r2(dars.reduce((s, d) => s + (Number(d[k]) || 0), 0));
    const budget = sumOf('budget'); const actual = sumOf('actual');
    summaryRows.push({
      isGroup: true, name: 'الدور', members: dars, budget, actual, prevActual: sumOf('prevActual'),
      q: [0, 1, 2, 3].map((i) => r2(dars.reduce((s, d) => s + (d.q[i] || 0), 0))),
      remaining: r2(budget - actual), pct: budget ? Math.round((actual / budget) * 1000) / 10 : null,
      over: budget > 0 && actual > budget, near: budget > 0 && actual <= budget && actual >= budget * 0.9,
    });
  }
  const revenueLines = lines.filter((l) => l.section === 'revenue');
  const revBudget = r2(revenueLines.reduce((s, l) => s + l.amount, 0));
  const expBudget = r2(progs.reduce((s, p) => s + p.budget, 0));
  const expActual = r2(progs.reduce((s, p) => s + p.actual, 0) + act.unassigned);
  return {
    year, programs: progs, summaryRows, revenueLines,
    totals: {
      revBudget, revActual: act.revenue.total, revQ: act.revenue.q,
      expBudget, expActual, unassigned: act.unassigned,
      prevExp: r2([...prev.byProgram.values()].reduce((s, a) => s + a.total, 0) + prev.unassigned), prevRev: prev.revenue.total,
      surplusBudget: r2(revBudget - expBudget), surplusActual: r2(act.revenue.total - expActual),
      pct: expBudget ? Math.round((expActual / expBudget) * 1000) / 10 : null,
    },
  };
}
