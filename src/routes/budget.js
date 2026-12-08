// صفحة "الموازنة التقديرية": بنود الموازنة لكل برنامج/قسم، ومقارنتها بالمصروف الفعلي من التقرير المالي
import fs from 'node:fs';
import { Router } from 'express';
import { q, tx, db } from '../db.js';
import { requireLogin, requireAdmin, flash, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import { contentDisposition, upload, cleanupTemp, fixName } from '../files.js';
import { parseBudgetWorkbook } from '../budgetImport.js';
import { toInt, str, fmtAmount, currentPeriod, parseAmount } from '../util.js';
import { budgetSummary, programs, expenseCategories, rememberCategory, REVENUE_SOURCES, HQ_RE, SUB_KINDS, KIND_LABELS, kindOf } from '../budget.js';
import { S, newSheet } from '../xlsxWriter.js';
import { budgetXlsx } from '../budgetOut.js';

export const router = Router();
router.use('/admin/budget', requireLogin, requireAdmin);

// ملفات الموازنة المقروءة بانتظار التأكيد (المعاينة قبل الحفظ)
db.exec(`CREATE TABLE IF NOT EXISTS budget_imports (
  id INTEGER PRIMARY KEY, year INTEGER NOT NULL, file_name TEXT NOT NULL, parsed TEXT NOT NULL,
  created_by INTEGER, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), applied_at TEXT
)`);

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
    EXPENSE_CATEGORIES: expenseCategories(), REVENUE_SOURCES, SUB_KINDS, KIND_LABELS, kindOf, fmtAmount,
  });
});

// إضافة بند أو تعديله
router.post('/admin/budget/line', (req, res) => {
  const year = pickYear(req.body.year);
  const id = toInt(req.body.id);
  const section = req.body.section === 'revenue' ? 'revenue' : 'expense';
  const cityId = section === 'expense' ? toInt(req.body.city_id) : null;
  let item = str(req.body.item, 200).replace(/\s+/g, ' ');
  let category = str(req.body.category, 100).replace(/\s+/g, ' ');
  if (category === '__new') category = '';
  let amount = parseAmount(req.body.amount);
  const notes = str(req.body.notes, 500) || null;
  const anchor = section === 'revenue' ? 'revenue' : `p${cityId}`;
  const fail = (m) => { flash(req, 'error', m); res.redirect(back(year, anchor)); };
  const prog = section === 'expense' ? programs().find((p) => p.id === cityId) : null;
  if (section === 'expense' && !prog) return fail('اختاري البرنامج أو القسم');
  // المقر الرئيسي: البند تحت «الإدارة» أو «البرامج والأنشطة»، ويمكن أن يتبع برنامجاً أو إدارة باسمها (اختياري)
  const isHQ = !!(prog && HQ_RE.test(prog.name));
  const sub = isHQ ? str(req.body.sub, 100).replace(/\s+/g, ' ') || null : null;
  const subKind = isHQ ? kindOf({ sub_kind: str(req.body.sub_kind, 30), sub }) || null : null;
  // إضافة برنامج/نشاط أو إدارة جديدة: سطر واحد باسمها وتصنيفها
  if (!item && sub) item = sub;
  // الخانات اختيارية: المبلغ الفارغ = 0، والبند بلا اسم يُحفظ فارغاً. الصف الفارغ تماماً لا يُضاف
  if (!id && !item && !category && amount === null && !notes) return fail('لم يُكتب شيء في البند');
  if (amount === null) amount = 0;
  if (!Number.isFinite(amount) || amount < 0) return fail('المبلغ المقدّر لازم يكون رقماً');
  if (section === 'expense') rememberCategory(category, req.user.id);
  if (id) {
    const old = q.get('SELECT * FROM budget_lines WHERE id = ? AND deleted_at IS NULL', id);
    if (!old) return fail('البند غير موجود');
    q.run('UPDATE budget_lines SET category = ?, item = ?, amount = ?, notes = ?, sub = ?, sub_kind = ?, updated_by = ?, updated_at = ? WHERE id = ?',
      category, item, amount, notes, sub, subKind, req.user.id, new Date().toISOString(), id);
    audit(req, { action: 'budget_update', entityType: 'budget', entityId: id, summary: `تعديل بند الموازنة "${item}" (${year})`,
      details: { المبلغ: [fmtAmount(old.amount), fmtAmount(amount)], ...(old.item !== item ? { البند: [old.item, item] } : {}) } });
    flash(req, 'success', `تم تعديل البند${item ? `: ${item}` : ''}`);
  } else {
    const r = q.run('INSERT INTO budget_lines (year, section, city_id, category, item, amount, notes, sub, sub_kind, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      year, section, cityId, category, item, amount, notes, sub, subKind, req.user.id);
    audit(req, { action: 'budget_update', entityType: 'budget', entityId: Number(r.lastInsertRowid), summary: `إضافة بند للموازنة ${year}${subKind ? ` (${KIND_LABELS[subKind]}${sub ? `: ${sub}` : ''})` : ''}: ${item || category} — ${fmtAmount(amount)}` });
    flash(req, 'success', `تمت إضافة البند${item ? `: ${item}` : ''}`);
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

// تنزيل Excel: بشكل نموذج الجمعية (المشاريع، العمومية، المساعدات، دور الإيواء، التدفق النقدي، الإيرادات) + الملخص والبنود
router.get('/admin/budget/excel', (req, res) => {
  const year = pickYear(req.query.year);
  const sum = budgetSummary(year);
  const sh = newSheet('الملخص والفعلي', [2, 30, 15, 15, 13, 13, 13, 13, 15, 10, 15]);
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
    ls.set(k, 2, { v: l.section === 'revenue' ? 'الجمعية' : `${progName.get(l.city_id) || ''}${kindOf(l) ? ` — ${kindOf(l)}${l.sub ? `: ${l.sub}` : ''}` : ''}`, s: S.cell });
    ls.set(k, 3, { v: l.category, s: S.cell });
    ls.set(k, 4, { v: l.item, s: S.cell });
    ls.set(k, 5, { v: l.amount, s: S.money });
    ls.set(k, 6, { v: l.notes || '', s: S.cell });
    k++;
  }
  audit(req, { action: 'export_excel', summary: `تنزيل الموازنة التقديرية ${year}` });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': contentDisposition('attachment', `الموازنة التقديرية ${year}.xlsx`) });
  // أوراق نموذج الجمعية أولاً، ثم الملخص مع الفعلي، ثم كل البنود
  res.send(budgetXlsx(sum, { extraSheets: [sh, ls] }));
});

// ---------- استيراد الموازنة من Excel: قراءة ثم معاينة ثم حفظ ----------
router.post('/admin/budget/import', (req, res) => {
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const year = pickYear(req.body?.year);
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(back(year, 'import')); };
    if (err) return fail('تعذّر استلام الملف (قد يكون أكبر من الحد المسموح)');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّثي الصفحة');
    if (!req.file) return fail('اختاري ملف الموازنة (Excel)');
    const name = fixName(req.file.originalname);
    if (!/\.xlsx?$/i.test(name)) return fail('ملف الموازنة لازم يكون Excel (.xlsx)');
    let parsed;
    try { parsed = parseBudgetWorkbook(fs.readFileSync(req.file.path), { year }); } catch (e) {
      console.error('budget import', e);
      return fail('تعذّرت قراءة ملف Excel.');
    }
    cleanupTemp(tmp);
    if (!parsed.lines.length) { flash(req, 'error', `لم تُقرأ بنود من الملف. ${parsed.warnings.concat(parsed.skipped).join(' ')}`); return res.redirect(back(year, 'import')); }
    const id = Number(q.run('INSERT INTO budget_imports (year, file_name, parsed, created_by) VALUES (?,?,?,?)', year, name, JSON.stringify(parsed), req.user.id).lastInsertRowid);
    res.redirect(`/admin/budget/import/${id}`);
  });
});

const getImport = (id) => q.get('SELECT * FROM budget_imports WHERE id = ?', toInt(id));

router.get('/admin/budget/import/:id', (req, res) => {
  const imp = getImport(req.params.id);
  if (!imp) return res.redirect('/admin/budget');
  const existing = q.get('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS s FROM budget_lines WHERE year = ? AND deleted_at IS NULL', imp.year);
  res.render('admin/budget-import', { title: `استيراد الموازنة ${imp.year}`, imp, p: JSON.parse(imp.parsed), existing, fmtAmount });
});

router.post('/admin/budget/import/:id/apply', (req, res) => {
  const imp = getImport(req.params.id);
  if (!imp) return res.redirect('/admin/budget');
  if (imp.applied_at) { flash(req, 'error', 'هذا الملف حُفظ في الموازنة من قبل'); return res.redirect(back(imp.year)); }
  const replace = req.body.mode === 'replace';
  const p = JSON.parse(imp.parsed);
  const now = new Date().toISOString();
  const { removed, added } = tx(() => {
    let removed = 0;
    if (replace) removed = Number(q.run('UPDATE budget_lines SET deleted_at = ?, updated_by = ? WHERE year = ? AND deleted_at IS NULL', now, req.user.id, imp.year).changes);
    for (const l of p.lines) {
      q.run('INSERT INTO budget_lines (year, section, city_id, category, item, amount, notes, sub, sub_kind, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
        imp.year, l.section, l.section === 'expense' ? l.progId : null, l.category || '', l.item, l.amount, l.notes || null, l.sub || null, kindOf(l) || null, req.user.id);
    }
    q.run('UPDATE budget_imports SET applied_at = ? WHERE id = ?', now, imp.id);
    return { removed, added: p.lines.length };
  });
  audit(req, { action: 'budget_update', entityType: 'budget', summary: `استيراد الموازنة التقديرية ${imp.year} من Excel (${imp.file_name}): ${added} بند — إيرادات ${fmtAmount(p.totals.revenue)}، مصروفات ${fmtAmount(p.totals.expense)}${removed ? `، واستُبدلت ${removed} بنود سابقة (محفوظة في السجل)` : ''}` });
  flash(req, 'success', `استُوردت ${added} بند في موازنة ${imp.year}${removed ? ` (بدلاً من ${removed} بند سابق)` : ''}.`);
  res.redirect(back(imp.year));
});
