// استيراد الموازنة التقديرية من ملف Excel: نموذج الجمعية (ورقة لكل باب: المشاريع، العمومية، المساعدات، دار الإيواء، الإيرادات)
// أو ملف "البنود" الذي ينزّله النظام نفسه. يُقرأ الملف فقط ولا يُعدّل.
import XLSX from 'xlsx';
import { programs, HQ_RE, EXPENSE_CATEGORIES, REVENUE_SOURCES } from './budget.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const normB = (s) => String(s ?? '').normalize('NFKC').replace(/[ـ]/g, '').replace(/[إأآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim();
const clean = (s) => String(s ?? '').normalize('NFKC').replace(/ـ+/g, '').replace(/\s+/g, ' ').trim();
const amountOf = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = String(v ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[,\s]/g, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

/** تصنيف بند المصروف من اسمه (يُعدّل لاحقاً من الصفحة إن لزم) */
export function guessCategory(item, fallback = 'أخرى') {
  const t = normB(item);
  // الكلمات بعد التطبيع (ة←ه، أ←ا، ى←ي)؛ الأخص أولاً
  const rules = [
    [/نهايه (ال)?خدمه/, 'مصروفات نهاية الخدمة'],
    [/اجازات|اجازه/, 'مصروفات اجازات'],
    [/رواتب|اجور|مكافا/, 'الرواتب والأجور'],
    [/تامين.*(صحي|طبي)|(صحي|طبي).*تامين/, 'التأمين الطبي'],
    [/تامين/, 'التأمينات الاجتماعية'],
    [/محمله/, 'مصروفات محملة على النشاط'],
    [/مساعدات.*(قضايا|قانوني)/, 'مساعدات القضايا القانونية للحالات'],
    [/مساعدات.*(اثاث|اجهزه)/, 'مساعدات أثاث وأجهزة (ليست أصول)'],
    [/مساعدات.*عينيه/, 'المساعدات العينية'],
    [/مساعدات.*(?<!غير )مقيده/, 'المساعدات النقدية المقيدة'],
    [/مساعدات/, 'المساعدات النقدية غير المقيدة'],
    [/دعم (ال)?ايواء|يوميات/, 'دعم الايواء'],
    [/جلسات/, 'جلسات الدعم'],
    [/حراس|عاملات|نظافه/, 'عاملات وحراسات أمنية'],
    [/(^|\s)(ال)?امن(\s|$)|سلامه/, 'أمن وسلامة'],
    [/ايجار/, 'الإيجارات'],
    [/كسوه/, 'كسوة'],
    [/اعاشه|مخزون/, 'إعاشة'],
    [/صيانه|اصلاح/, 'صيانة وإصلاح'],
    [/كهرباء|مياه|هاتف|اتصالات|انترنت/, 'كهرباء وهاتف ومياه'],
    [/انتداب|سفر/, 'انتداب وسفر'],
    [/وقود|بنزين|سيارات|مواصلات|تنقل/, 'المواصلات والتنقلات'],
    [/عمولات|بنكيه/, 'عمولات بنكية'],
    [/استشار/, 'استشارات مهنية'],
    [/تدريب|تاهيل|تطوير العاملين/, 'تدريب وتأهيل'],
    [/حكومي|تصديقات|رسوم/, 'مصاريف حكومية'],
    [/مستلزمات|ادوات|ضيافه|نثريات|قرطاسيه/, 'مستلزمات عامة'],
  ];
  return rules.find(([re]) => re.test(t))?.[1] || fallback;
}
export function guessSource(item) {
  const t = normB(item);
  if (/اسناد|حكومي|الوزاره|عقد/.test(t) && !/منصات/.test(t)) return 'إسناد حكومي (عقد الوزارة)';
  if (/منصات|منصه/.test(t)) return 'منصات التبرع';
  if (/اوقاف|استثمار/.test(t)) return 'أوقاف واستثمارات';
  if (/عضوي|اشتراك/.test(t)) return 'اشتراكات';
  if (/تبرع/.test(t)) return 'تبرعات';
  return 'أخرى';
}

/** وجهة ورقة من نموذج الجمعية حسب اسمها: إيرادات، أو برنامج (مع برنامج/إدارة داخل المقر الرئيسي) */
// موازنة 2026 فقط: ورقة دور الإيواء تُوضع داخل المقر الرئيسي كمجموعة «دور الإيواء» (بطلب المشرفة)
const SHELTER_UNDER_HQ_YEARS = [2026];
function targetOfSheet(name, title, progs, year) {
  const t = normB(`${name} ${title}`);
  const n = normB(name);
  const hq = progs.find((p) => HQ_RE.test(p.name));
  const find = (re) => progs.find((p) => re.test(normB(p.name)));
  if (/تدفق/.test(n)) return { skip: 'جدول التدفق النقدي (ملخص للمراجعة فقط)' };
  if (/ايراد/.test(n)) return { section: 'revenue' };
  if (/ايواء/.test(t)) {
    if (SHELTER_UNDER_HQ_YEARS.includes(year)) return hq ? { section: 'expense', prog: hq, sub: 'دور الإيواء', subKind: 'برامج وأنشطة', fallback: 'أخرى' } : { missing: 'المقر الرئيسي' };
    const p = find(/ايواء/); return p ? { section: 'expense', prog: p } : { missing: 'دور الإيواء' };
  }
  if (/مساعدات|الخدمه الاجتماعيه/.test(t)) { const p = find(/مساعدات/); return p ? { section: 'expense', prog: p } : { missing: 'مساعدات اجتماعية' }; }
  if (/مشاريع/.test(t)) return hq ? { section: 'expense', prog: hq, sub: 'المشاريع', subKind: 'برامج وأنشطة', fallback: 'مصروفات محملة على النشاط' } : { missing: 'المقر الرئيسي' };
  if (/عموميه|اداريه/.test(t)) return hq ? { section: 'expense', prog: hq, sub: 'المصروفات العمومية', subKind: 'إدارة', fallback: 'أخرى' } : { missing: 'المقر الرئيسي' };
  const p = progs.find((x) => normB(x.name) && t.includes(normB(x.name)));
  return p ? { section: 'expense', prog: p } : { missing: name };
}

/** ورقة بعمودي "البيان" و"الإجمالي" (نموذج الجمعية): تُقرأ البنود حتى سطر الإجمالي */
function readFormSheet(aoa) {
  let head = -1; let labelCol = -1; let amountCol = -1;
  for (let r = 0; r < Math.min(aoa.length, 15) && head < 0; r++) {
    const row = aoa[r].map((c) => normB(c).replace(/\s/g, ''));
    const l = row.findIndex((c) => /^البيان/.test(c)); const a = row.findIndex((c) => /^الاجمالي$|^المبلغ|^التقدير$/.test(c) && c);
    if (l >= 0 && a >= 0 && a !== l) { head = r; labelCol = l; amountCol = a; }
  }
  if (head < 0) return null;
  const title = aoa.slice(0, head + 1).flat().map(clean).find((c) => /نموذج|موازنه|موازنة/.test(c) && c.length > 12) || '';
  const lines = []; let total = null;
  for (let r = head + 1; r < aoa.length; r++) {
    const row = aoa[r];
    const label = clean(row[labelCol]);
    const amt = amountOf(row[amountCol]);
    // سطر الإجمالي قد يكون في أي عمود
    if (row.some((c) => /^الاجمالي$/.test(normB(c).replace(/\s/g, '')))) { total = amt ?? row.map(amountOf).find((v) => v != null && v > 0) ?? null; break; }
    if (!label || amt == null) continue;
    if (/^\d{4}$/.test(label)) continue;
    lines.push({ item: label, amount: r2(amt) });
  }
  return { lines, total: total == null ? null : r2(total), title };
}

/** ملف "البنود" الذي ينزّله النظام: النوع | البرنامج / القسم | التصنيف | البند | المبلغ المقدّر | ملاحظات */
function readSystemSheet(aoa, progs) {
  const hi = aoa.findIndex((row) => row.some((c) => normB(c) === 'النوع') && row.some((c) => /المبلغ/.test(normB(c))));
  if (hi < 0) return null;
  const h = aoa[hi].map(normB);
  const col = (re) => h.findIndex((c) => re.test(c));
  const C = { type: col(/^النوع$/), prog: col(/البرنامج/), cat: col(/التصنيف/), item: col(/^البند$/), amount: col(/المبلغ/), notes: col(/ملاحظات/) };
  const out = []; const missing = new Set();
  for (const row of aoa.slice(hi + 1)) {
    const item = clean(row[C.item]); const amount = amountOf(row[C.amount]);
    if (!item || amount == null) continue;
    if (normB(row[C.type]) === 'ايراد') { out.push({ section: 'revenue', category: clean(row[C.cat]) || guessSource(item), item, amount: r2(amount), notes: clean(row[C.notes]) || null }); continue; }
    const [pname, subPart] = clean(row[C.prog]).split(' — ');
    const prog = progs.find((p) => normB(p.name) === normB(pname));
    if (!prog) { missing.add(pname); continue; }
    const m = subPart?.match(/^(برامج وأنشطة|برنامج|نشاط|إدارة)(?:: (.+))?$/);
    out.push({ section: 'expense', progId: prog.id, progName: prog.name, sub: m ? m[2] : null, subKind: m ? m[1] : null,
      category: clean(row[C.cat]) || guessCategory(item), item, amount: r2(amount), notes: clean(row[C.notes]) || null });
  }
  return { lines: out, missing: [...missing] };
}

/**
 * يقرأ ملف الموازنة ويُرجع { lines, groups, checks, warnings, skipped, year }؛ opts.year: سنة الموازنة التي يُستورد لها
 * lines: [{ section, progId, progName, sub, subKind, category, item, amount, notes }]
 */
export function parseBudgetWorkbook(buf, opts = {}) {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: false });
  const progs = programs();
  const lines = []; const warnings = []; const skipped = []; const checks = [];
  let year = null;
  // ملف نزّلته من النظام فيه ورقة "البنود": هي المرجع، وأوراق النموذج فيه ملخص لها فلا تُستورد مرتين
  const aoaOf = (name) => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '', raw: true });
  const hasSystem = wb.SheetNames.some((n) => readSystemSheet(aoaOf(n), progs));
  for (const name of wb.SheetNames) {
    const aoa = aoaOf(name);
    if (!aoa.some((r) => r.some((c) => c !== ''))) continue;
    // أول 6 صفوف فيها كتابة (ملف النظام يبدأ بترويسة الجمعية: شعار وشريط بلا نص)
    const y = aoa.filter((r) => r.some((c) => c !== '')).slice(0, 6).flat().map((c) => String(c).match(/\b(20\d{2})\b/)?.[1]).find(Boolean);
    if (y && !year) year = Number(y);
    const sys = readSystemSheet(aoa, progs);
    if (sys) {
      lines.push(...sys.lines);
      sys.missing.forEach((m) => warnings.push(`البرنامج "${m}" غير موجود في النظام، فلم تُستورد بنوده.`));
      continue;
    }
    if (hasSystem) continue;
    const form = readFormSheet(aoa);
    if (!form) { if (!/الملخص/.test(name)) skipped.push(`${clean(name)}: لم يُعثر فيها على عمودي "البيان" و"الإجمالي"`); continue; }
    const tg = targetOfSheet(name, form.title, progs, opts.year ?? year);
    if (tg.skip) { skipped.push(`${clean(name)}: ${tg.skip}`); continue; }
    if (tg.missing) { warnings.push(`الورقة "${clean(name)}": لم يُعرف البرنامج المقابل لها في النظام (${tg.missing}).`); continue; }
    const sum = r2(form.lines.reduce((s, l) => s + l.amount, 0));
    checks.push({ sheet: clean(name), count: form.lines.length, sum, total: form.total, ok: form.total == null || Math.abs(form.total - sum) < 0.02 });
    if (form.total != null && Math.abs(form.total - sum) >= 0.02) warnings.push(`الورقة "${clean(name)}": مجموع البنود ${sum} لا يساوي الإجمالي المكتوب ${form.total}.`);
    for (const l of form.lines) {
      if (tg.section === 'revenue') lines.push({ section: 'revenue', category: guessSource(l.item), item: l.item, amount: l.amount, notes: null });
      else lines.push({ section: 'expense', progId: tg.prog.id, progName: tg.prog.name, sub: tg.sub || null, subKind: tg.subKind || null, category: guessCategory(l.item, tg.fallback || 'أخرى'), item: l.item, amount: l.amount, notes: null });
    }
  }
  // تجميع للعرض: الإيرادات ثم كل برنامج (وداخل المقر كل برنامج/إدارة)
  const groups = [];
  for (const l of lines) {
    const key = l.section === 'revenue' ? 'revenue' : `${l.progId}|${l.sub || ''}`;
    let g = groups.find((x) => x.key === key);
    if (!g) { g = { key, label: l.section === 'revenue' ? 'الإيرادات' : `${l.progName}${l.sub ? ` — ${l.subKind}: ${l.sub}` : ''}`, section: l.section, lines: [], total: 0 }; groups.push(g); }
    g.lines.push(l); g.total = r2(g.total + l.amount);
  }
  groups.sort((a, b) => (a.section === 'revenue' ? -1 : 0) - (b.section === 'revenue' ? -1 : 0));
  const revenue = r2(lines.filter((l) => l.section === 'revenue').reduce((s, l) => s + l.amount, 0));
  const expense = r2(lines.filter((l) => l.section === 'expense').reduce((s, l) => s + l.amount, 0));
  if (!lines.length) warnings.push('لم تُقرأ أي بنود من الملف.');
  return { lines, groups, checks, warnings, skipped, year, totals: { revenue, expense, surplus: r2(revenue - expense) } };
}

export const VALID = { EXPENSE_CATEGORIES, REVENUE_SOURCES };
