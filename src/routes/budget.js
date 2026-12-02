// صفحة "الموازنة التقديرية": بنود الموازنة لكل برنامج/قسم، ومقارنتها بالمصروف الفعلي من التقرير المالي
import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, flash } from '../auth.js';
import { audit } from '../audit.js';
import { contentDisposition } from '../files.js';
import { toInt, str, fmtAmount, currentPeriod, parseAmount } from '../util.js';
import { budgetSummary, programs, EXPENSE_CATEGORIES, REVENUE_SOURCES, HQ_RE, SUB_KINDS } from '../budget.js';
import { S, buildXlsx, newSheet } from '../xlsxWriter.js';

export const router = Router();
router.use('/admin/budget', requireLogin, requireAdmin);

// الافتراضي: موازنة العام القادم
const pickYear = (v) => { const y = toInt(v); return y >= 2020 && y <= 2100 ? y : Number(currentPeriod().slice(0, 4)) + 1; };
const back = (year, anchor = '') => `/admin/budget?year=${year}${anchor ? `#${anchor}` : ''}`;
const yearsList = (year) => { const cur = Number(currentPeriod().slice(0, 4)); const s = new Set([year]); for (let y = 2024; y <= cur + 1; y++) s.add(y); return [...s].sort((a, b) => b - a); };

router.get('/admin/budget', (req, res) => {
  const year = pickYear(req.query.year);
  const sum = budgetSummary(year);
  const prevCount = q.get('SELECT COUNT(*) AS n FROM budget_lines WHERE year = ? AND deleted_at IS NULL', year - 1).n;
  res.render('admin/budget', {
    title: 'الموازنة التقديرية', year, years: yearsList(year), sum, prevCount,
    EXPENSE_CATEGORIES, REVENUE_SOURCES, SUB_KINDS, fmtAmount,
  });
});

// إضافة بند أو تعديله
router.post('/admin/budget/line', (req, res) => {
  const year = pickYear(req.body.year);
  const id = toInt(req.body.id);
  const section = req.body.section === 'revenue' ? 'revenue' : 'expense';
  const cityId = section === 'expense' ? toInt(req.body.city_id) : null;
  const item = str(req.body.item, 200).replace(/\s+/g, ' ');
  const category = str(req.body.category, 100);
  const amount = parseAmount(req.body.amount);
  const notes = str(req.body.notes, 500) || null;
  const anchor = section === 'revenue' ? 'revenue' : `p${cityId}`;
  const fail = (m) => { flash(req, 'error', m); res.redirect(back(year, anchor)); };
  const prog = section === 'expense' ? programs().find((p) => p.id === cityId) : null;
  if (section === 'expense' && !prog) return fail('اختاري البرنامج أو القسم');
  // المقر الرئيسي: البند يتبع برنامجاً أو نشاطاً باسمه (اختياري)
  const sub = prog && HQ_RE.test(prog.name) ? str(req.body.sub, 100).replace(/\s+/g, ' ') || null : null;
  const subKind = sub ? (SUB_KINDS.includes(req.body.sub_kind) ? req.body.sub_kind : 'برنامج') : null;
  if (!item) return fail('اكتبي اسم البند');
  if (amount === null || !Number.isFinite(amount) || amount < 0) return fail('اكتبي المبلغ المقدّر (رقم)');
  if (id) {
    const old = q.get('SELECT * FROM budget_lines WHERE id = ? AND deleted_at IS NULL', id);
    if (!old) return fail('البند غير موجود');
    q.run('UPDATE budget_lines SET category = ?, item = ?, amount = ?, notes = ?, sub = ?, sub_kind = ?, updated_by = ?, updated_at = ? WHERE id = ?',
      category, item, amount, notes, sub, subKind, req.user.id, new Date().toISOString(), id);
    audit(req, { action: 'budget_update', entityType: 'budget', entityId: id, summary: `تعديل بند الموازنة "${item}" (${year})`,
      details: { المبلغ: [fmtAmount(old.amount), fmtAmount(amount)], ...(old.item !== item ? { البند: [old.item, item] } : {}) } });
    flash(req, 'success', `تم تعديل البند: ${item}`);
  } else {
    const r = q.run('INSERT INTO budget_lines (year, section, city_id, category, item, amount, notes, sub, sub_kind, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      year, section, cityId, category, item, amount, notes, sub, subKind, req.user.id);
    audit(req, { action: 'budget_update', entityType: 'budget', entityId: Number(r.lastInsertRowid), summary: `إضافة بند للموازنة ${year}${sub ? ` (${subKind}: ${sub})` : ''}: ${item} — ${fmtAmount(amount)}` });
    flash(req, 'success', `تمت إضافة البند: ${item}`);
  }
  res.redirect(back(year, anchor));
});

router.post('/admin/budget/line/:id/delete', (req, res) => {
  const l = q.get('SELECT * FROM budget_lines WHERE id = ? AND deleted_at IS NULL', toInt(req.params.id));
  if (!l) return res.redirect('/admin/budget');
  q.run('UPDATE budget_lines SET deleted_at = ?, updated_by = ? WHERE id = ?', new Date().toISOString(), req.user.id, l.id);
  audit(req, { action: 'budget_update', entityType: 'budget', entityId: l.id, summary: `حذف بند الموازنة "${l.item}" (${l.year}) — ${fmtAmount(l.amount)}` });
  flash(req, 'success', `تم حذف البند: ${l.item}`);
  res.redirect(back(l.year, l.section === 'revenue' ? 'revenue' : `p${l.city_id}`));
});

// نسخ بنود السنة السابقة (بنفس المبالغ أو بزيادة نسبة)
router.post('/admin/budget/copy', (req, res) => {
  const year = pickYear(req.body.year);
  const pct = Number(str(req.body.pct, 6) || 0);
  if (!Number.isFinite(pct) || pct < -100 || pct > 500) { flash(req, 'error', 'نسبة التغيير غير صحيحة'); return res.redirect(back(year)); }
  const prev = q.all('SELECT * FROM budget_lines WHERE year = ? AND deleted_at IS NULL', year - 1);
  if (!prev.length) { flash(req, 'error', `لا توجد بنود في موازنة ${year - 1}`); return res.redirect(back(year)); }
  const n = tx(() => {
    let c = 0;
    for (const l of prev) {
      q.run('INSERT INTO budget_lines (year, section, city_id, category, item, amount, notes, sub, sub_kind, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
        year, l.section, l.city_id, l.category, l.item, Math.round(l.amount * (1 + pct / 100) * 100) / 100, l.notes, l.sub, l.sub_kind, req.user.id);
      c++;
    }
    return c;
  });
  audit(req, { action: 'budget_update', entityType: 'budget', summary: `نسخ ${n} بند من موازنة ${year - 1} إلى ${year}${pct ? ` بتغيير ${pct}%` : ''}` });
  flash(req, 'success', `تم نسخ ${n} بند من موازنة ${year - 1}`);
  res.redirect(back(year));
});

// تنزيل Excel: الملخص والبنود
router.get('/admin/budget/excel', (req, res) => {
  const year = pickYear(req.query.year);
  const sum = budgetSummary(year);
  const sh = newSheet('الملخص', [2, 30, 15, 15, 13, 13, 13, 13, 15, 10, 15]);
  sh.set(2, 1, { v: `الموازنة التقديرية لعام ${year} ومقارنتها بالفعلي`, s: S.title }, 24);
  for (let c = 2; c <= 10; c++) sh.set(2, c, { s: S.title });
  sh.merges.push('B2:K3');
  ['البرنامج / القسم', 'المخصص', 'الفعلي', 'الربع الأول', 'الربع الثاني', 'الربع الثالث', 'الربع الرابع', 'المتبقي', 'نسبة التنفيذ', `فعلي ${year - 1}`].forEach((t, i) => sh.set(5, 1 + i, { v: t, s: S.head }, 28));
  let r = 6;
  for (const p of sum.programs) {
    sh.set(r, 1, { v: p.name, s: S.name }, 22);
    sh.set(r, 2, { v: p.budget, s: S.money });
    sh.set(r, 3, { v: p.actual, s: p.over ? S.moneyY : S.money });
    p.q.forEach((v, i) => sh.set(r, 4 + i, { v, s: S.money }));
    sh.set(r, 8, { f: `C${r}-D${r}`, v: p.remaining, s: S.money });
    sh.set(r, 9, { f: `IF(C${r}=0,"",D${r}/C${r})`, v: p.pct == null ? '' : p.pct / 100, s: S.cell });
    sh.set(r, 10, { v: p.prevActual, s: S.money });
    r++;
  }
  sh.set(r, 1, { v: 'إجمالي المصروفات', s: S.total }, 24);
  for (const [c, col] of [[2, 'C'], [3, 'D'], [4, 'E'], [5, 'F'], [6, 'G'], [7, 'H'], [8, 'I']]) sh.set(r, c, { f: `SUM(${col}6:${col}${r - 1})`, v: 0, s: S.moneyT });
  sh.set(r, 9, { s: S.total });
  sh.set(r, 10, { f: `SUM(K6:K${r - 1})`, v: 0, s: S.moneyT });
  r += 2;
  sh.set(r, 1, { v: 'إجمالي الإيرادات', s: S.name }, 22); sh.set(r, 2, { v: sum.totals.revBudget, s: S.money }); sh.set(r, 3, { v: sum.totals.revActual, s: S.money }); sh.set(r, 10, { v: sum.totals.prevRev, s: S.money });
  sum.totals.revQ.forEach((v, i) => sh.set(r, 4 + i, { v, s: S.money }));
  r++;
  sh.set(r, 1, { v: 'الفائض / العجز', s: S.total }, 22); sh.set(r, 2, { v: sum.totals.surplusBudget, s: S.moneyT }); sh.set(r, 3, { v: sum.totals.surplusActual, s: S.moneyT });

  const ls = newSheet('البنود', [2, 12, 26, 30, 34, 15, 30]);
  ['النوع', 'البرنامج / القسم', 'التصنيف', 'البند', 'المبلغ المقدّر', 'ملاحظات'].forEach((t, i) => ls.set(2, 1 + i, { v: t, s: S.head }, 26));
  let k = 3;
  const progName = new Map(sum.programs.map((p) => [p.id, p.name]));
  for (const l of [...sum.revenueLines, ...sum.programs.flatMap((p) => p.lines)]) {
    ls.set(k, 1, { v: l.section === 'revenue' ? 'إيراد' : 'مصروف', s: S.cell }, 22);
    ls.set(k, 2, { v: l.section === 'revenue' ? 'الجمعية' : `${progName.get(l.city_id) || ''}${l.sub ? ` — ${l.sub_kind || 'برنامج'}: ${l.sub}` : ''}`, s: S.cell });
    ls.set(k, 3, { v: l.category, s: S.cell });
    ls.set(k, 4, { v: l.item, s: S.cell });
    ls.set(k, 5, { v: l.amount, s: S.money });
    ls.set(k, 6, { v: l.notes || '', s: S.cell });
    k++;
  }
  audit(req, { action: 'export_excel', summary: `تنزيل الموازنة التقديرية ${year}` });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': contentDisposition('attachment', `الموازنة التقديرية ${year}.xlsx`) });
  res.send(buildXlsx([sh, ls]));
});
