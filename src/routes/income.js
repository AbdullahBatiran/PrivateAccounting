// صفحة "قائمة الدخل": إيرادات الدور من المستخلصات ومصروفاتها من قيود (قراءة فقط)، شهرياً لكل مدينة
import { Router } from 'express';
import { requireLogin, requireAdmin, flash } from '../auth.js';
import { audit } from '../audit.js';
import { contentDisposition } from '../files.js';
import { toInt, fmtAmount, currentPeriod, MONTHS_AR } from '../util.js';
import { incomeStatement, syncYear, syncStatus, CATEGORIES } from '../incomeStatement.js';
import { caseRevenueFor } from './cases.js';
import { hasKey } from '../qoyod.js';
import { S, buildXlsx, newSheet } from '../xlsxWriter.js';

export const router = Router();
router.use('/admin/income', requireLogin, requireAdmin);

const pickYear = (v) => { const y = toInt(v); return y >= 2020 && y <= 2100 ? y : Number(currentPeriod().slice(0, 4)); };
const yearsList = (year) => { const cur = Number(currentPeriod().slice(0, 4)); const s = new Set([year]); for (let y = 2025; y <= cur; y++) s.add(y); return [...s].sort((a, b) => b - a); };

router.get('/admin/income', (req, res) => {
  const year = pickYear(req.query.year);
  const st = syncStatus();
  // أول فتح للسنة، أو مضى على آخر قراءة أكثر من 12 ساعة: تُقرأ قيود في الخلفية
  if (hasKey() && !st.running && (st.year !== year || !st.at || Date.now() - Date.parse(st.at) > 12 * 3600e3)) syncYear(year);
  res.render('admin/income', {
    title: 'التحليل المالي للدور', year, years: yearsList(year), data: incomeStatement(year, caseRevenueFor),
    CATEGORIES, MONTHS_AR, fmtAmount, keyOk: hasKey(), sync: syncStatus(),
  });
});

router.post('/admin/income/sync', (req, res) => {
  const year = pickYear(req.body.year);
  if (!hasKey()) { flash(req, 'error', 'مفتاح قيود غير موجود في ملف .env'); return res.redirect(`/admin/income?year=${year}`); }
  syncYear(year);
  audit(req, { action: 'income_sync', summary: `قراءة مصروفات الدور من قيود لسنة ${year} (قراءة فقط)` });
  flash(req, 'success', 'جارٍ قراءة المصروفات من قيود (قراءة فقط)… حدّثي الصفحة بعد دقيقة');
  res.redirect(`/admin/income?year=${year}`);
});

// تنزيل Excel بنفس أوراق ملف المشرفة: قائمة الدخل، تفاصيل المصروفات، تفاصيل الإيرادات
router.get('/admin/income/excel', (req, res) => {
  const year = pickYear(req.query.year);
  const d = incomeStatement(year, caseRevenueFor);
  const M = MONTHS_AR;
  const col = (i) => String.fromCharCode(65 + i);
  // 1) قائمة الدخل
  const sh = newSheet('قائمة الدخل', [2, 14, 16, ...M.map(() => 13), 15]);
  sh.set(2, 1, { v: `قائمة الدخل الشهرية لدور الإيواء حسب المدينة — ${year}م`, s: S.title }, 26);
  for (let c = 2; c <= 15; c++) sh.set(2, c, { s: S.title });
  sh.merges.push('B2:P2');
  sh.set(3, 1, { v: 'الإيرادات من المستخلصات بعد خصم المؤشرات، والمصروفات من قيود (حساب الدار في كل قيد). جميع المبالغ بالريال السعودي.', s: S.note });
  ['#', 'المدينة', 'إجمالي الإيرادات', 'إجمالي المصروفات', 'صافي الدخل'].forEach((t, i) => sh.set(5, 1 + i, { v: t, s: S.head }, 26));
  let r = 6;
  const first = r;
  d.cities.forEach((c, i) => {
    sh.set(r, 1, { v: i + 1, s: S.cell }, 20); sh.set(r, 2, { v: c.city, s: S.name });
    sh.set(r, 3, { v: c.revTotal, s: S.money }); sh.set(r, 4, { v: c.expTotal, s: S.money });
    sh.set(r, 5, { f: `D${r}-E${r}`, v: c.netTotal, s: S.money }); r++;
  });
  sh.set(r, 2, { v: 'إجمالي الدور', s: S.total }, 22);
  for (const [cc, L] of [[3, 'D'], [4, 'E'], [5, 'F']]) sh.set(r, cc, { f: `SUM(${L}${first}:${L}${r - 1})`, v: 0, s: S.moneyT });
  r++;
  sh.set(r, 2, { v: 'الإيراد الثابت (بدون الضريبة)', s: S.name }, 22); sh.set(r, 3, { v: d.totals.fixedTotal, s: S.money }); sh.set(r, 5, { f: `D${r}`, v: d.totals.fixedTotal, s: S.money });
  r++;
  sh.set(r, 2, { v: 'الإجمالي النهائي', s: S.total }, 24);
  sh.set(r, 3, { f: `D${r - 2}+D${r - 1}`, v: 0, s: S.moneyT }); sh.set(r, 4, { f: `E${r - 2}`, v: 0, s: S.moneyT }); sh.set(r, 5, { f: `D${r}-E${r}`, v: 0, s: S.moneyT });
  r += 2;
  sh.set(r, 1, { v: 'قائمة الدخل التفصيلية حسب الأشهر', s: S.label }, 24); r++;
  ['المدينة', 'البند', ...M, 'الإجمالي'].forEach((t, i) => sh.set(r, 1 + i, { v: t, s: S.head }, 24)); r++;
  for (const c of d.cities) {
    const rows = [['إيرادات', c.rev], ['مصروفات', c.exp]];
    rows.forEach(([label, arr], k) => {
      sh.set(r, 1, { v: k === 0 ? c.city : '', s: S.name }, 20); sh.set(r, 2, { v: label, s: S.cell });
      arr.forEach((v, i) => sh.set(r, 3 + i, { v, s: S.money }));
      sh.set(r, 15, { f: `SUM(D${r}:${col(14)}${r})`, v: 0, s: S.moneyT }); r++;
    });
    sh.set(r, 2, { v: 'صافي الدخل', s: S.total }, 20);
    for (let i = 0; i <= 12; i++) sh.set(r, 3 + i, { f: `${col(3 + i)}${r - 2}-${col(3 + i)}${r - 1}`, v: 0, s: S.moneyT });
    r++;
  }
  // 2) تفاصيل المصروفات حسب البند
  const ex = newSheet('تفاصيل المصروفات', [2, 6, 14, ...CATEGORIES.map(() => 15), 16]);
  ex.set(2, 1, { v: `تفاصيل مصروفات الدور حسب البند والمدينة — ${year}م (من قيود)`, s: S.title }, 24);
  for (let c = 2; c <= CATEGORIES.length + 3; c++) ex.set(2, c, { s: S.title });
  ['#', 'المدينة', ...CATEGORIES, 'إجمالي المدينة'].forEach((t, i) => ex.set(4, 1 + i, { v: t, s: S.head }, 34));
  let k = 5;
  d.cities.forEach((c, i) => {
    ex.set(k, 1, { v: i + 1, s: S.cell }, 20); ex.set(k, 2, { v: c.city, s: S.name });
    CATEGORIES.forEach((cat, j) => ex.set(k, 3 + j, { v: c.cats[cat] || 0, s: S.money }));
    ex.set(k, 3 + CATEGORIES.length, { f: `SUM(D${k}:${col(2 + CATEGORIES.length)}${k})`, v: c.expTotal, s: S.moneyT }); k++;
  });
  ex.set(k, 2, { v: 'إجمالي البند', s: S.total }, 22);
  for (let j = 0; j <= CATEGORIES.length; j++) ex.set(k, 3 + j, { f: `SUM(${col(3 + j)}5:${col(3 + j)}${k - 1})`, v: 0, s: S.moneyT });
  // 3) تفاصيل الإيرادات
  const rv = newSheet('تفاصيل الإيرادات', [2, 6, 14, ...M.map(() => 13), 15]);
  rv.set(2, 1, { v: `تفاصيل الإيرادات حسب المدينة والشهر — ${year}م (من المستخلصات بعد الخصم)`, s: S.title }, 24);
  for (let c = 2; c <= 15; c++) rv.set(2, c, { s: S.title });
  ['#', 'المدينة', ...M, 'الإجمالي'].forEach((t, i) => rv.set(4, 1 + i, { v: t, s: S.head }, 24));
  let j = 5;
  d.cities.forEach((c, i) => {
    rv.set(j, 1, { v: i + 1, s: S.cell }, 20); rv.set(j, 2, { v: c.city, s: S.name });
    c.rev.forEach((v, m) => rv.set(j, 3 + m, { v, s: S.money }));
    rv.set(j, 15, { f: `SUM(D${j}:O${j})`, v: c.revTotal, s: S.moneyT }); j++;
  });
  rv.set(j, 2, { v: 'الإجمالي', s: S.total }, 22);
  for (let m = 0; m <= 12; m++) rv.set(j, 3 + m, { f: `SUM(${col(3 + m)}5:${col(3 + m)}${j - 1})`, v: 0, s: S.moneyT });
  j++;
  rv.set(j, 2, { v: 'الإيراد الثابت (بدون الضريبة)', s: S.name }, 22);
  d.totals.fixed.forEach((v, m) => rv.set(j, 3 + m, { v, s: S.money }));
  rv.set(j, 15, { f: `SUM(D${j}:O${j})`, v: d.totals.fixedTotal, s: S.moneyT });
  audit(req, { action: 'export_excel', summary: `تنزيل التحليل المالي للدور ${year}` });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': contentDisposition('attachment', `التحليل المالي للدور ${year}.xlsx`) });
  res.send(buildXlsx([sh, ex, rv]));
});
