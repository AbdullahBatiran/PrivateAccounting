import { Router } from 'express';
import XLSX from 'xlsx';
import { brandXlsx } from '../xlsxBrand.js';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, flash, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import fs from 'node:fs';
import { contentDisposition, upload, cleanupTemp, fixName } from '../files.js';
import { currentPeriod, fmtPeriod, fmtDate, fmtDateTime, toInt, str, systemYears, defaultYear, inSystemRange, buildUrl } from '../util.js';
import {
  inventoryMonths, periodOpen, citiesForUser, canAccessCity, activeCount, countLines, prefillLines,
  parseLines, summarize, lineDiff, parseItemList, MAX_LINES, activeDars, fmtQty, parseInventorySheet,
  carryFrom, applyCarry, refreshNextOpening,
} from '../inventory.js';
import { consumptionAnalysis, HIGH, LOW } from '../inventoryAnalysis.js';
import { caseStatsFor } from './cases.js';
import { newSheet, buildXlsx, S } from '../xlsxWriter.js';

export const router = Router();
router.use('/inventory', requireLogin);
router.use('/admin/inventory', requireLogin, requireAdmin);

/** السنة المطلوبة من الرابط إن كانت ضمن سنوات النظام، وإلا السنة الافتراضية */
const pickYear = (req) => (systemYears().includes(toInt(req.query.year)) ? toInt(req.query.year) : defaultYear());

/** خريطة "city|period" → الجرد الساري، لسنة معينة */
function countsMap(year) {
  const rows = q.all(
    `SELECT ic.*, u.full_name AS submitter_name FROM inventory_counts ic JOIN users u ON u.id = ic.submitted_by
      WHERE ic.reopened_at IS NULL AND ic.period LIKE ?`, `${year}-%`,
  );
  return new Map(rows.map((r) => [`${r.city_id}|${r.period}`, r]));
}

// ======================= صفحة الدار =======================
router.get('/inventory', (req, res) => {
  if (req.user.isAdmin) return res.redirect('/admin/inventory');
  const year = pickYear(req);
  res.render('inventory/index', {
    title: 'جرد المخزون', cities: citiesForUser(req.user), months: inventoryMonths(year), counts: countsMap(year),
    cur: currentPeriod(), year, years: systemYears(),
  });
});

function renderForm(req, res, { city, period, rows, form = {}, errors = [], source = null, status = 200, editId = null, fromFile = null }) {
  // بداية الشهر للأصناف الموجودة في الجرد السابق = متبقيها هناك (مقفلة في النموذج)
  const carry = carryFrom(city.id, period);
  applyCarry(rows, carry, true);
  res.status(status).render('inventory/form', {
    title: `${editId ? 'تعديل ' : ''}جرد مخزون ${city.name} — ${fmtPeriod(period)}`, city, period, rows, errors, source, editId, fromFile, carryPeriod: carry.period,
    form: { count_date: fmtDate(new Date()), employee_name: req.user.full_name, cases_count: '', notes: '', ...form },
  });
}

/** يتحقق من المدينة والشهر؛ يُرجع { city, period } أو يرسل الرد ويُرجع null */
function checkTarget(req, res, cityId, period) {
  const city = q.get('SELECT id, name FROM cities WHERE id = ? AND is_active = 1', cityId);
  if (!city || !canAccessCity(req.user, city.id)) {
    res.status(403).render('error', { title: 'غير مسموح', message: 'لا يمكنك إدخال جرد لهذه الدار.' });
    return null;
  }
  if (!inSystemRange(period)) {
    res.status(400).render('error', { title: 'شهر غير متاح', message: `جرد المخزون متاح من ${systemYears()[0]} إلى ${systemYears().at(-1)} فقط.` });
    return null;
  }
  if (!periodOpen(period)) {
    res.status(400).render('error', { title: 'لم يبدأ هذا الشهر بعد', message: `لا يمكن إدخال جرد ${fmtPeriod(period)} قبل بداية الشهر.` });
    return null;
  }
  return { city, period };
}

router.get('/inventory/new', (req, res) => {
  const t = checkTarget(req, res, toInt(req.query.city), str(req.query.period, 7));
  if (!t) return;
  const existing = activeCount(t.city.id, t.period);
  if (existing) return res.redirect(`/inventory/${existing.id}`);
  const { source, lines } = prefillLines(t.city.id, t.period);
  const rows = lines.length ? lines : Array.from({ length: 5 }, () => ({}));
  renderForm(req, res, { ...t, rows, source });
});

// رفع جرد دار من ملف Excel (المشرفة لأي دار، وحساب الدار لداره فقط): تُعبَّأ الأصناف في نموذج الجرد للمراجعة ثم الإرسال (لا يُحفظ شيء قبل الإرسال)
router.post(['/admin/inventory/upload', '/inventory/upload'], (req, res) => {
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const back = req.user.isAdmin ? '/admin/inventory' : '/inventory';
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(buildUrl(back, { period: req.user.isAdmin ? (str(req.body?.period, 7) || undefined) : undefined }) + '#upload'); };
    if (err) return fail('تعذّر استلام الملف (قد يكون أكبر من الحد المسموح)');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّثي الصفحة');
    if (!req.file) return fail('اختاري ملف الجرد (Excel)');
    const name = fixName(req.file.originalname);
    if (!/\.(xlsx|xls|csv)$/i.test(name)) return fail('ملف الجرد لازم يكون Excel (.xlsx أو .xls أو .csv)');
    const cityId = toInt(req.body.city_id); const period = str(req.body.period, 7);
    const city = q.get('SELECT id, name FROM cities WHERE id = ? AND is_active = 1', cityId);
    if (!city) return fail('اختاري الدار');
    if (!canAccessCity(req.user, city.id)) return fail('لا يمكنك رفع جرد لهذه الدار.');
    if (!/^\d{4}-\d{2}$/.test(period) || !inSystemRange(period) || !periodOpen(period)) return fail('اختاري شهراً متاحاً (ضمن سنوات النظام ولم يأتِ بعد)');
    const existing = activeCount(city.id, period);
    if (existing) { cleanupTemp(tmp); flash(req, 'error', `يوجد جرد مُرسل لـ ${city.name} — ${fmtPeriod(period)}. افتحيه واضغطي «تعديل» لتغييره.`); return res.redirect(`/inventory/${existing.id}`); }
    let parsed;
    try {
      const wb = XLSX.read(fs.readFileSync(req.file.path), { type: 'buffer', raw: false });
      const carry = carryFrom(city.id, period);
      parsed = wb.SheetNames.map((n) => parseInventorySheet(XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '', raw: false }), carry)).find((p) => p.rows.length)
        || { rows: [], errors: ['لم تُقرأ أصناف من الملف: لازم يكون فيه عمود «اسم الصنف» وتحته الأصناف'] };
    } catch (e) {
      console.error('inventory upload', e);
      return fail('تعذّرت قراءة ملف Excel');
    }
    cleanupTemp(tmp);
    if (!parsed.rows.length) return fail(parsed.errors.join(' '));
    audit(req, { action: 'inventory_upload', entityType: 'inventory', summary: `رفع ملف جرد ${city.name} — ${fmtPeriod(period)} (${parsed.rows.length} صنف) للمراجعة قبل الإرسال`, details: { الملف: name } });
    renderForm(req, res, { city, period, rows: parsed.rows, errors: parsed.errors, fromFile: { name, count: parsed.rows.length, missing: parsed.missing } });
  });
});

/** يقرأ نموذج الجرد ويتحقق منه (للإرسال من الدار وللتعديل من المشرف) */
function readCount(req) {
  const form = {
    count_date: str(req.body.count_date, 10),
    employee_name: str(req.body.employee_name, 100),
    cases_count: str(req.body.cases_count, 6),
    notes: str(req.body.notes, 2000),
  };
  const { rows, lines, errors } = parseLines(req.body);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.count_date)) errors.unshift('أدخل تاريخ الجرد');
  if (!form.employee_name) errors.unshift('أدخل اسم الموظفة');
  const cases = form.cases_count === '' ? null : toInt(form.cases_count);
  if (form.cases_count !== '' && (cases === null || cases < 0 || String(cases) !== form.cases_count)) errors.unshift('عدد الحالات يجب أن يكون رقماً صحيحاً');
  if (!req.body.confirm) errors.push('أكّد أن البيانات صحيحة ونهائية قبل الإرسال');
  return { form, rows, lines, errors, cases };
}

/** يحفظ جرداً جديداً بأصنافه (داخل معاملة) ويُرجع رقمه */
function insertCount(userId, cityId, period, form, cases, lines) {
  const r = q.run(
    'INSERT INTO inventory_counts (city_id, period, count_date, employee_name, cases_count, notes, submitted_by) VALUES (?,?,?,?,?,?,?)',
    cityId, period, form.count_date, form.employee_name, cases, form.notes || null, userId,
  );
  const cid = Number(r.lastInsertRowid);
  lines.forEach((l, i) => q.run(
    'INSERT INTO inventory_lines (count_id, sort, grp, name, unit, opening, purchased, used, remaining, notes) VALUES (?,?,?,?,?,?,?,?,?,?)',
    cid, i + 1, l.grp, l.name, l.unit, l.opening, l.purchased, l.used, l.remaining, l.notes,
  ));
  return cid;
}

/** بعد حفظ جرد شهر أو حذفه: يرحّل المتبقي إلى بداية الشهر في جرد الدار التالي إن كان مُدخلاً، ويُرجع نص تنبيه */
function carryForward(req, cityId, cityName, period) {
  const nx = refreshNextOpening(cityId, period, req.user.id);
  if (!nx || !nx.changed.length) return '';
  audit(req, {
    action: 'inventory_carry', entityType: 'inventory', entityId: nx.count,
    summary: `ترحيل المتبقي إلى بداية الشهر في جرد ${cityName} لشهر ${fmtPeriod(nx.period)} (${nx.changed.length} صنف)`,
    details: Object.fromEntries(nx.changed.slice(0, 40).map((c) => [c.name, [fmtQty(c.from), fmtQty(c.to)]])),
  });
  return ` وتحدّثت «بداية الشهر» لـ ${nx.changed.length} صنف في جرد ${fmtPeriod(nx.period)}.`;
}

router.post('/inventory', (req, res) => {
  const t = checkTarget(req, res, toInt(req.body.city_id), str(req.body.period, 7));
  if (!t) return;
  const { form, rows, lines, errors, cases } = readCount(req);
  if (activeCount(t.city.id, t.period)) errors.unshift(`تم إرسال جرد ${t.city.name} لشهر ${fmtPeriod(t.period)} مسبقاً ولا يمكن إرساله مرة ثانية.`);
  if (errors.length) return renderForm(req, res, { ...t, rows, form, errors, status: 400 });
  applyCarry(lines, carryFrom(t.city.id, t.period));

  let id; let carried = '';
  try {
    id = tx(() => {
      const cid = insertCount(req.user.id, t.city.id, t.period, form, cases, lines);
      carried = carryForward(req, t.city.id, t.city.name, t.period);
      const s = summarize(lines);
      audit(req, {
        action: 'inventory_submit', entityType: 'inventory', entityId: cid,
        summary: `إرسال جرد مخزون ${t.city.name} لشهر ${fmtPeriod(t.period)} (${s.items} صنف)`,
        details: { 'تاريخ الجرد': form.count_date, 'الموظفة': form.employee_name, 'أصناف نافدة': s.finished, 'أصناف فيها فرق': s.diffs },
      });
      return cid;
    });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) {
      return renderForm(req, res, { ...t, rows, form, errors: [`تم إرسال جرد ${t.city.name} لشهر ${fmtPeriod(t.period)} مسبقاً.`], status: 409 });
    }
    throw e;
  }
  flash(req, 'success', `تم إرسال جرد ${t.city.name} لشهر ${fmtPeriod(t.period)}. لا يمكن تعديله بعد الآن.${carried}`);
  res.redirect(`/inventory/${id}`);
});

router.get('/inventory/:id', (req, res, next) => {
  const id = toInt(req.params.id);
  if (!id) return next();
  const c = q.get(
    `SELECT ic.*, ci.name AS city_name, u.full_name AS submitter_name, ru.full_name AS reopener_name
       FROM inventory_counts ic JOIN cities ci ON ci.id = ic.city_id JOIN users u ON u.id = ic.submitted_by
       LEFT JOIN users ru ON ru.id = ic.reopened_by
      WHERE ic.id = ?`, id,
  );
  if (!c || !(req.user.isAdmin || canAccessCity(req.user, c.city_id))) return next();
  const lines = countLines(c.id);
  res.render('inventory/view', { title: `جرد مخزون ${c.city_name} — ${fmtPeriod(c.period)}`, c, lines, s: summarize(lines), lineDiff });
});

// ======================= المشرف =======================
// ---------- تحليل الاستهلاك حسب عدد الحالات ----------
function analysisParams(req) {
  const year = pickYear(req);
  const months = inventoryMonths(year);
  const ok = (p) => /^\d{4}-\d{2}$/.test(p || '');
  let from = ok(req.query.from) ? req.query.from : months[0];
  let to = ok(req.query.to) ? req.query.to : months.at(-1);
  if (from > to) [from, to] = [to, from];
  return { year, months, from, to, city: toInt(req.query.city), item: str(req.query.item, 200) };
}

router.get('/admin/inventory/analysis', (req, res) => {
  const p = analysisParams(req);
  const a = consumptionAnalysis({ from: p.from, to: p.to, caseStats: caseStatsFor });
  const dar = a.dars.find((d) => d.cityId === p.city) || null;
  const item = a.items.find((i) => i.key === p.item) || null;
  res.render('inventory/analysis', { title: 'تحليل استهلاك المخزون', ...p, years: systemYears(), a, dar, item, HIGH, LOW });
});

router.get('/admin/inventory/analysis.xlsx', (req, res) => {
  const p = analysisParams(req);
  const a = consumptionAnalysis({ from: p.from, to: p.to, caseStats: caseStatsFor });
  const range = `${fmtPeriod(p.from)} — ${fmtPeriod(p.to)}`;
  const statusTxt = (s) => ({ high: 'مرتفع', low: 'منخفض', normal: 'طبيعي' }[s] || '—');
  const sh = newSheet('ملخص الدور', [2, 20, 12, 14, 14, 14, 12, 12, 12]);
  sh.set(2, 1, { v: `تحليل استهلاك المخزون حسب عدد الحالات — ${range}`, s: S.title }, 26);
  ['الدار', 'الأشهر المجرودة', 'حالة × شهر', 'متوسط الحالات شهرياً', 'أيام الإقامة', 'الأصناف', 'مرتفعة', 'منخفضة'].forEach((t, i) => sh.set(4, 1 + i, { v: t, s: S.head }, 28));
  let r = 5;
  for (const d of a.dars) {
    [d.name, d.months.length, d.caseMonths, d.avgCases ?? '', d.days || '', d.items.length, d.high.length, d.low.length].forEach((v, i) => sh.set(r, 1 + i, { v, s: i ? S.cell : S.name }, 22));
    r++;
  }
  const det = newSheet('تفاصيل الأصناف', [2, 18, 28, 10, 12, 12, 12, 16, 16, 10, 10]);
  det.set(2, 1, { v: `استهلاك الحالة الواحدة شهرياً لكل صنف مقارنة بمتوسط الدور — ${range}`, s: S.title }, 26);
  ['الدار', 'الصنف', 'الوحدة', 'المستخدم', 'المشترى', 'حالة × شهر', 'لكل حالة شهرياً', 'متوسط الدور', 'النسبة', 'التقييم'].forEach((t, i) => det.set(4, 1 + i, { v: t, s: S.head }, 28));
  r = 5;
  for (const d of a.dars) for (const it of d.items) {
    [d.name, it.name, it.unit, it.used, it.purchased, it.caseMonths, it.rate ?? '', it.avg ?? '', it.ratio != null ? `${Math.round(it.ratio * 100)}%` : '', statusTxt(it.status)]
      .forEach((v, i) => det.set(r, 1 + i, { v, s: i === 1 ? S.name : it.status === 'high' && i === 9 ? S.cellY : S.cell }, 22));
    r++;
  }
  audit(req, { action: 'inventory_export', summary: `تنزيل تحليل استهلاك المخزون (${range})` });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': contentDisposition('attachment', `تحليل استهلاك المخزون ${p.from} إلى ${p.to}.xlsx`) });
  res.send(buildXlsx([sh, det]));
});

router.get('/admin/inventory', (req, res) => {
  const year = pickYear(req);
  const months = inventoryMonths(year);
  const cur = currentPeriod();
  const counts = countsMap(year);
  const withData = months.filter((m) => [...counts.values()].some((c) => c.period === m));
  let period = str(req.query.period, 7);
  if (!months.includes(period)) period = withData.at(-1) || (months.includes(cur) ? cur : months[0]);

  const cities = activeDars();
  const rows = cities.map((city) => {
    const c = counts.get(`${city.id}|${period}`);
    return { city, c, s: c ? summarize(countLines(c.id)) : null };
  });
  const done = rows.filter((r) => r.c).length;
  const tplCounts = new Map(q.all('SELECT city_id, COUNT(*) AS n FROM inventory_templates GROUP BY city_id').map((r) => [r.city_id, r.n]));
  res.render('inventory/admin', {
    title: 'جرد المخزون', months, cur, counts, cities, period, rows, done, tplCounts, year, years: systemYears(),
  });
});

// ---------- قائمة الأصناف الابتدائية لكل دار ----------
function itemsCity(req, res) {
  const city = q.get('SELECT id, name FROM cities WHERE id = ?', toInt(req.query.city ?? req.body?.city_id));
  if (!city) { res.redirect('/admin/inventory'); return null; }
  return city;
}

router.get('/admin/inventory/items', (req, res) => {
  const city = itemsCity(req, res);
  if (!city) return;
  const items = q.all('SELECT grp, name, unit FROM inventory_templates WHERE city_id = ? ORDER BY sort, id', city.id);
  const text = items.map((i) => [i.grp || '', i.name, i.unit].join('\t')).join('\n');
  res.render('inventory/items', { title: `أصناف ${city.name}`, city, text, items, errors: [] });
});

router.post('/admin/inventory/items', (req, res) => {
  const city = itemsCity(req, res);
  if (!city) return;
  const text = str(req.body.items, 200_000);
  const { items, errors } = parseItemList(text);
  if (items.length > MAX_LINES) errors.push(`عدد الأصناف أكبر من الحد المسموح (${MAX_LINES})`);
  if (errors.length) return res.status(400).render('inventory/items', { title: `أصناف ${city.name}`, city, text, items, errors });
  const before = q.get('SELECT COUNT(*) AS n FROM inventory_templates WHERE city_id = ?', city.id).n;
  tx(() => {
    q.run('DELETE FROM inventory_templates WHERE city_id = ?', city.id);
    items.forEach((it, i) => q.run('INSERT INTO inventory_templates (city_id, sort, grp, name, unit) VALUES (?,?,?,?,?)', city.id, i + 1, it.grp, it.name, it.unit));
    audit(req, {
      action: 'inventory_items_update', entityType: 'city', entityId: city.id,
      summary: `تحديث قائمة أصناف جرد ${city.name}: ${items.length} صنف (كانت ${before})`,
    });
  });
  flash(req, 'success', `تم حفظ ${items.length} صنف لـ ${city.name}. ستظهر في أول جرد للدار.`);
  res.redirect('/admin/inventory');
});

router.post('/admin/inventory/:id/reopen', (req, res) => {
  const id = toInt(req.params.id);
  const c = q.get('SELECT ic.*, ci.name AS city_name FROM inventory_counts ic JOIN cities ci ON ci.id = ic.city_id WHERE ic.id = ? AND ic.reopened_at IS NULL', id);
  if (!c) return res.redirect('/admin/inventory');
  const reason = str(req.body.reason, 500);
  if (!reason) {
    flash(req, 'error', 'اكتب سبب إعادة الفتح');
    return res.redirect(`/inventory/${id}`);
  }
  tx(() => {
    closeCount(req, id, 'reopen', reason);
    audit(req, {
      action: 'inventory_reopen', entityType: 'inventory', entityId: id,
      summary: `إعادة فتح جرد مخزون ${c.city_name} لشهر ${fmtPeriod(c.period)} ليُدخل من جديد`,
      details: { السبب: reason },
    });
  });
  flash(req, 'success', `أُعيد فتح جرد ${c.city_name} لشهر ${fmtPeriod(c.period)}. الجرد القديم محفوظ للاطلاع، وتستطيع الدار إدخاله من جديد.`);
  res.redirect('/admin/inventory');
});

// ---------- المشرف: تعديل الجرد المرسل وحذفه واسترجاعه (النسخ القديمة تبقى محفوظة) ----------
function liveCount(id) {
  return q.get('SELECT ic.*, ci.name AS city_name FROM inventory_counts ic JOIN cities ci ON ci.id = ic.city_id WHERE ic.id = ? AND ic.reopened_at IS NULL', id);
}
/** يغلق نسخة الجرد (لا تُحذف من قاعدة البيانات) */
function closeCount(req, id, kind, reason) {
  q.run('UPDATE inventory_counts SET reopened_at = ?, reopened_by = ?, reopen_reason = ?, closed_kind = ? WHERE id = ?', new Date().toISOString(), req.user.id, reason, kind, id);
}

router.get('/admin/inventory/:id/edit', (req, res) => {
  const c = liveCount(toInt(req.params.id));
  if (!c) return res.redirect('/admin/inventory');
  const rows = countLines(c.id).map((l) => ({ grp: l.grp, name: l.name, unit: l.unit, opening: fmtQty(l.opening), purchased: fmtQty(l.purchased), used: fmtQty(l.used), remaining: fmtQty(l.remaining), notes: l.notes }));
  renderForm(req, res, {
    city: { id: c.city_id, name: c.city_name }, period: c.period, rows, editId: c.id,
    form: { count_date: c.count_date, employee_name: c.employee_name, cases_count: c.cases_count ?? '', notes: c.notes || '' },
  });
});

router.post('/admin/inventory/:id/edit', (req, res) => {
  const c = liveCount(toInt(req.params.id));
  if (!c) return res.redirect('/admin/inventory');
  const city = { id: c.city_id, name: c.city_name };
  const { form, rows, lines, errors, cases } = readCount(req);
  if (errors.length) return renderForm(req, res, { city, period: c.period, rows, form, errors, status: 400, editId: c.id });
  const before = summarize(countLines(c.id));
  applyCarry(lines, carryFrom(c.city_id, c.period));
  let carried = '';
  const id = tx(() => {
    closeCount(req, c.id, 'edit', 'عدّله المشرف (حلّت محله نسخة جديدة)');
    const cid = insertCount(req.user.id, c.city_id, c.period, form, cases, lines);
    carried = carryForward(req, c.city_id, c.city_name, c.period);
    const after = summarize(lines);
    audit(req, {
      action: 'inventory_edit', entityType: 'inventory', entityId: cid,
      summary: `تعديل جرد مخزون ${c.city_name} لشهر ${fmtPeriod(c.period)} (النسخة السابقة رقم ${c.id} محفوظة)`,
      details: { 'عدد الأصناف': [before.items, after.items], 'أصناف نافدة': [before.finished, after.finished], 'أصناف فيها فرق': [before.diffs, after.diffs] },
    });
    return cid;
  });
  flash(req, 'success', `تم حفظ تعديل جرد ${c.city_name} لشهر ${fmtPeriod(c.period)}. النسخة السابقة محفوظة في السجل.${carried}`);
  res.redirect(`/inventory/${id}`);
});

router.post('/admin/inventory/:id/delete', (req, res) => {
  const c = liveCount(toInt(req.params.id));
  if (!c) return res.redirect('/admin/inventory');
  tx(() => {
    closeCount(req, c.id, 'delete', 'حذفه المشرف');
    audit(req, { action: 'inventory_delete', entityType: 'inventory', entityId: c.id, summary: `حذف جرد مخزون ${c.city_name} لشهر ${fmtPeriod(c.period)} (يُسترجع من سلة المحذوفات)` });
    carryForward(req, c.city_id, c.city_name, c.period);
  });
  flash(req, 'success', `حُذف جرد ${c.city_name} لشهر ${fmtPeriod(c.period)}. يمكن استرجاعه من سلة المحذوفات.`);
  res.redirect(buildUrl('/admin/inventory', { period: c.period }));
});

/** الاسترجاع: نسخة جديدة مطابقة للجرد المحذوف (إن لم يُدخل جرد آخر لنفس الشهر) */
router.post('/admin/inventory/:id/restore', (req, res) => {
  const c = q.get("SELECT ic.*, ci.name AS city_name FROM inventory_counts ic JOIN cities ci ON ci.id = ic.city_id WHERE ic.id = ? AND ic.closed_kind = 'delete'", toInt(req.params.id));
  if (!c) return res.redirect('/admin/trash');
  if (activeCount(c.city_id, c.period)) {
    flash(req, 'error', `يوجد جرد آخر لـ ${c.city_name} لشهر ${fmtPeriod(c.period)}. احذفيه أولاً ثم استرجعي هذا.`);
    return res.redirect('/admin/trash');
  }
  const lines = countLines(c.id);
  const id = tx(() => {
    const cid = insertCount(c.submitted_by, c.city_id, c.period, { count_date: c.count_date, employee_name: c.employee_name, notes: c.notes }, c.cases_count, lines);
    q.run("UPDATE inventory_counts SET closed_kind = 'restored' WHERE id = ?", c.id);
    audit(req, { action: 'inventory_restore', entityType: 'inventory', entityId: cid, summary: `استرجاع جرد مخزون ${c.city_name} لشهر ${fmtPeriod(c.period)} من سلة المحذوفات` });
    carryForward(req, c.city_id, c.city_name, c.period);
    return cid;
  });
  flash(req, 'success', `تم استرجاع جرد ${c.city_name} لشهر ${fmtPeriod(c.period)}`);
  res.redirect(`/inventory/${id}`);
});

router.get('/admin/inventory/export.xlsx', (req, res) => {
  const year = pickYear(req);
  const months = inventoryMonths(year);
  const counts = countsMap(year);
  const cities = activeDars();

  const summary = [['الدار', 'الشهر', 'الحالة', 'تاريخ الجرد', 'الموظفة', 'عدد الحالات', 'عدد الأصناف', 'أصناف نافدة', 'أصناف فيها فرق', 'أرسله', 'وقت الإرسال']];
  const details = [['الدار', 'الشهر', 'المجموعة', 'الصنف', 'الوحدة', 'بداية الشهر', 'المشتراة', 'المستخدمة', 'المتبقية', 'الفرق عن المتوقع', 'ملاحظات']];
  for (const city of cities) {
    for (const m of months) {
      const c = counts.get(`${city.id}|${m}`);
      if (!c) {
        if (m <= currentPeriod()) summary.push([city.name, fmtPeriod(m), 'لم يُرسل', '', '', '', '', '', '', '', '']);
        continue;
      }
      const lines = countLines(c.id);
      const s = summarize(lines);
      summary.push([city.name, fmtPeriod(m), 'مُرسل', c.count_date, c.employee_name, c.cases_count ?? '', s.items, s.finished, s.diffs, c.submitter_name, fmtDateTime(c.submitted_at)]);
      for (const l of lines) {
        details.push([city.name, fmtPeriod(m), l.grp || '', l.name, l.unit, l.opening, l.purchased, l.used, l.remaining, lineDiff(l) || '', l.notes || '']);
      }
    }
  }
  const wb = XLSX.utils.book_new();
  const ws1 = XLSX.utils.aoa_to_sheet(summary);
  ws1['!cols'] = [18, 14, 10, 12, 20, 10, 10, 10, 12, 18, 18].map((wch) => ({ wch }));
  const ws2 = XLSX.utils.aoa_to_sheet(details);
  ws2['!cols'] = [18, 14, 16, 40, 10, 10, 10, 10, 10, 12, 30].map((wch) => ({ wch }));
  XLSX.utils.book_append_sheet(wb, ws1, 'الملخص');
  XLSX.utils.book_append_sheet(wb, ws2, 'التفاصيل');
  wb.Workbook = { Views: [{ RTL: true }] };
  const buf = brandXlsx(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })); // قالب الجمعية
  audit(req, { action: 'inventory_export', summary: `تصدير جرد المخزون لسنة ${year} إلى Excel` });
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': contentDisposition('attachment', `جرد المخزون ${year}.xlsx`),
  });
  res.send(buf);
});
