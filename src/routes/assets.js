// صفحة "جرد الأصول": المصروفات المعيّنة أصولاً في التقرير المالي، وجردها السنوي (الحالة والموقع والعدد)
import { Router } from 'express';
import fs from 'node:fs';
import XLSX from 'xlsx';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, flash, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import { contentDisposition, upload, cleanupTemp } from '../files.js';
import { groups, netFixedAssets, activeAssets, baselineYears, parseRegister, importRegister, registerMatch, groupOf, matchAssetReport, applyAssetReport } from '../fixedAssets.js';
import { parseAssetReportPdf, parseAssetReportAoa } from '../assetReport.js';
import { toInt, str, fmtAmount, fmtDateTime, currentPeriod, parseAmount } from '../util.js';
import { reportRows } from '../expenses.js';
import { S, buildXlsx, newSheet } from '../xlsxWriter.js';

export const router = Router();
router.use('/admin/assets', requireLogin, requireAdmin);

export const ASSET_STATUS = ['موجود', 'يحتاج صيانة', 'تالف', 'مفقود', 'مستبعد'];
const pickYear = (v) => { const y = toInt(v); return y >= 2020 && y <= 2100 ? y : Number(currentPeriod().slice(0, 4)); };
// السنوات: من 2025 حتى العام القادم (نموذج صافي الأصول الثابتة للعام القادم)
const yearsList = (year) => { const cur = Number(currentPeriod().slice(0, 4)); const s = new Set([year]); for (let y = 2025; y <= cur + 1; y++) s.add(y); return [...s].sort((a, b) => b - a); };

/** الأصول حتى نهاية السنة (المشتراة فيها أو قبلها) مع جرد السنة وآخر جرد سابق */
export function assetsFor(year) {
  const counts = new Map(q.all('SELECT c.*, u.full_name AS by_name FROM asset_counts c LEFT JOIN users u ON u.id = c.counted_by WHERE c.year <= ? ORDER BY c.year', year)
    .map((c) => [`${c.entry_id}:${c.year}`, c]));
  const lastOf = (id) => { for (let y = year - 1; y >= 2020; y--) { const c = counts.get(`${id}:${y}`); if (c) return c; } return null; };
  return reportRows({}).filter((r) => r.isAsset && (!r.date || r.date.slice(0, 4) <= String(year)))
    .sort((a, b) => String(a.city).localeCompare(String(b.city), 'ar') || String(a.date).localeCompare(String(b.date)))
    .map((r) => ({ ...r, count: counts.get(`${r.id}:${year}`) || null, last: lastOf(r.id) }));
}

router.get('/admin/assets', (req, res) => {
  const year = pickYear(req.query.year);
  const assets = assetsFor(year);
  const counted = assets.filter((a) => a.count);
  const register = activeAssets();
  const linked = new Set(register.map((a) => a.entry_id).filter(Boolean));
  const gs = groups();
  const fa = netFixedAssets(year);
  // إهلاك السنة في السجل لكل مجموعة، لمقارنته بالنموذج
  const regDep = {};
  for (const a of register) regDep[a.grp] = Math.round(((regDep[a.grp] || 0) + (fa.perAsset.get(a.id)?.dep || 0)) * 100) / 100;
  // المستبعدة في آخر السجل
  const isGone = (a) => !!a.disposed_date && a.disposed_date.slice(0, 4) <= String(year);
  const grpF = gs.some((g) => g.key === req.query.grp) ? req.query.grp : '';
  res.render('admin/assets', {
    fa, regDep, registerDep: Math.round(Object.values(regDep).reduce((s, v) => s + v, 0) * 100) / 100, groups: gs, grpF, baselineYears: baselineYears(),
    baseRows: Object.fromEntries(q.all('SELECT * FROM fixed_asset_opening WHERE year = ?', (baselineYears().filter((y) => y < year).pop() ?? baselineYears().pop() ?? year - 1)).map((r) => [r.grp, r])),
    match: registerMatch(fa), isGone,
    register: register.filter((a) => !grpF || a.grp === grpF).sort((a, b) => isGone(a) - isGone(b)), registerCount: register.length,
    registerTotal: register.filter((a) => !a.disposed_date || a.disposed_date.slice(0, 4) > String(year)).reduce((s, a) => s + a.cost, 0),
    pendingReport: assets.filter((a) => !linked.has(a.id)), guessGroup: (name) => groupOf('', name),
    title: 'جرد الأصول', year, years: yearsList(year), assets, ASSET_STATUS, fmtAmount, fmtDateTime,
    stats: {
      n: assets.length, value: assets.reduce((s, a) => s + (Number(a.amount) || 0), 0), counted: counted.length,
      byStatus: Object.fromEntries(ASSET_STATUS.map((s) => [s, counted.filter((a) => a.count.status === s).length])),
    },
  });
});

// حفظ جرد أصل لسنة
router.post('/admin/assets/:id/count', (req, res) => {
  const year = pickYear(req.body.year);
  const id = toInt(req.params.id);
  const row = q.get('SELECT id FROM expense_entries WHERE id = ? AND is_asset = 1 AND deleted_at IS NULL', id);
  const go = (type, m) => { flash(req, type, m); res.redirect(`/admin/assets?year=${year}#a${id}`); };
  if (!row) return go('error', 'الأصل غير موجود');
  if (req.body.clear === '1') {
    q.run('DELETE FROM asset_counts WHERE entry_id = ? AND year = ?', id, year);
    audit(req, { action: 'asset_count', entityType: 'expense', entityId: id, summary: `إلغاء جرد الأصل رقم ${id} لسنة ${year}` });
    return go('success', 'تم إلغاء جرد هذا الأصل');
  }
  const status = ASSET_STATUS.includes(req.body.status) ? req.body.status : null;
  if (!status) return go('error', 'اختاري حالة الأصل');
  const qty = parseAmount(req.body.qty);
  q.run(`INSERT INTO asset_counts (entry_id, year, status, location, qty, notes, counted_by) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(entry_id, year) DO UPDATE SET status = excluded.status, location = excluded.location, qty = excluded.qty, notes = excluded.notes,
           counted_by = excluded.counted_by, counted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
  id, year, status, str(req.body.location, 120) || null, Number.isFinite(qty) ? qty : null, str(req.body.notes, 500) || null, req.user.id);
  audit(req, { action: 'asset_count', entityType: 'expense', entityId: id, summary: `جرد الأصل رقم ${id} لسنة ${year}: ${status}` });
  go('success', 'تم حفظ الجرد');
});

router.get('/admin/assets/excel', (req, res) => {
  const year = pickYear(req.query.year);
  const assets = assetsFor(year);
  const sh = newSheet(`جرد الأصول ${year}`, [2, 6, 34, 16, 13, 14, 14, 18, 8, 30, 16]);
  sh.set(2, 1, { v: `جرد الأصول السنوي — ${year}م`, s: S.title }, 26);
  for (let c = 2; c <= 10; c++) sh.set(2, c, { s: S.title });
  sh.merges.push('B2:K2');
  ['#', 'الأصل', 'الدار / الجهة', 'تاريخ الشراء', 'القيمة', 'الحالة', 'الموقع', 'العدد', 'ملاحظات الجرد', 'تاريخ الجرد'].forEach((t, i) => sh.set(4, 1 + i, { v: t, s: S.head }, 28));
  let r = 5;
  assets.forEach((a, i) => {
    const c = a.count || {};
    [i + 1, a.name, a.city || '', a.date || '', { v: Number(a.amount) || 0, s: S.money }, c.status || 'لم يُجرد', c.location || '', c.qty ?? '', c.notes || '', c.counted_at ? c.counted_at.slice(0, 10) : '']
      .forEach((v, k) => sh.set(r, 1 + k, typeof v === 'object' && v !== null ? v : { v, s: k === 1 ? S.name : !a.count && k === 5 ? S.cellY : S.cell }, 22));
    r++;
  });
  sh.set(r, 4, { v: 'الإجمالي', s: S.total }, 22); sh.set(r, 5, { f: `SUM(F5:F${r - 1})`, v: 0, s: S.moneyT });
  audit(req, { action: 'export_excel', summary: `تنزيل جرد الأصول ${year}` });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': contentDisposition('attachment', `جرد الأصول ${year}.xlsx`) });
  res.send(buildXlsx([sh]));
});

// ================= الأصول الثابتة: السجل، والإهلاك، ونموذج صافي الأصول الثابتة =================
const back = (year, anchor = '') => `/admin/assets?year=${year}${anchor ? `#${anchor}` : ''}`;
const dateOrNull = (v) => { const s = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : null; };
const amountOr = (v, d = null) => { const n = parseAmount(v); return n === null || !Number.isFinite(n) ? d : Math.round(n * 100) / 100; };

// نسب الإهلاك، وتكلفة الأصول المهلكة بالكامل، والرصيد المعتمد، وتعديل إهلاك السنة يدوياً
router.post('/admin/assets/settings', (req, res) => {
  const year = pickYear(req.body.year);
  const baseYear = toInt(req.body.base_year);
  const changes = {};
  tx(() => {
    for (const g of groups()) {
      // الخانة غير المرسلة تبقى كما هي
      const rate = `rate_${g.key}` in req.body ? amountOr(req.body[`rate_${g.key}`], g.rate) : g.rate;
      const full = `full_${g.key}` in req.body ? amountOr(req.body[`full_${g.key}`], 0) : g.full_dep_cost;
      if (rate < 0 || rate > 100) continue;
      if (rate !== g.rate || full !== g.full_dep_cost) changes[g.name] = [`${g.rate}% / ${g.full_dep_cost}`, `${rate}% / ${full}`];
      q.run('UPDATE fixed_asset_groups SET rate = ?, full_dep_cost = ? WHERE key = ?', rate, full, g.key);
      if (baseYear >= 2000 && baseYear < year && (`cost_${g.key}` in req.body)) {
        const cost = amountOr(req.body[`cost_${g.key}`], 0); const accum = amountOr(req.body[`accum_${g.key}`], 0);
        const old = q.get('SELECT cost, accum FROM fixed_asset_opening WHERE year = ? AND grp = ?', baseYear, g.key);
        if (!old || old.cost !== cost || old.accum !== accum) changes[`رصيد ${baseYear} — ${g.name}`] = [old ? `${old.cost} / ${old.accum}` : '', `${cost} / ${accum}`];
        q.run(`INSERT INTO fixed_asset_opening (year, grp, cost, accum) VALUES (?,?,?,?)
               ON CONFLICT(year, grp) DO UPDATE SET cost = excluded.cost, accum = excluded.accum`, baseYear, g.key, cost, accum);
      }
      if (!(`dep_${g.key}` in req.body)) continue;
      const ov = str(req.body[`dep_${g.key}`], 30);
      const had = q.get('SELECT dep FROM fixed_asset_dep_override WHERE year = ? AND grp = ?', year, g.key);
      if (ov === '') { if (had) { q.run('DELETE FROM fixed_asset_dep_override WHERE year = ? AND grp = ?', year, g.key); changes[`إهلاك ${year} — ${g.name}`] = [had.dep, 'تلقائي']; } }
      else if (ov != null) {
        const d = amountOr(ov, null);
        if (d !== null && d >= 0 && (!had || had.dep !== d)) {
          q.run(`INSERT INTO fixed_asset_dep_override (year, grp, dep) VALUES (?,?,?) ON CONFLICT(year, grp) DO UPDATE SET dep = excluded.dep`, year, g.key, d);
          changes[`إهلاك ${year} — ${g.name}`] = [had ? had.dep : 'تلقائي', d];
        }
      }
    }
    if (Object.keys(changes).length) audit(req, { action: 'fixed_asset_update', entityType: 'fixed_assets', summary: `إعدادات إهلاك الأصول الثابتة (${year})`, details: changes });
  });
  flash(req, 'success', Object.keys(changes).length ? 'تم حفظ الإعدادات' : 'لا تغيير');
  res.redirect(back(year, 'fa-settings'));
});

const ASSET_FIELDS = { name: 'اسم الأصل', ref: 'الرقم المرجعي', category: 'التصنيف', grp: 'المجموعة', purchase_date: 'تاريخ الشراء', cost: 'التكلفة', location: 'الموقع', disposed_date: 'تاريخ الاستبعاد', notes: 'ملاحظات', depreciable: 'قابل للإهلاك' };
function assetFromBody(body) {
  const gs = groups();
  return {
    name: str(body.name, 200).replace(/\s+/g, ' '), ref: str(body.ref, 40) || null, category: str(body.category, 80) || null,
    grp: gs.some((g) => g.key === body.grp) ? body.grp : null, purchase_date: dateOrNull(body.purchase_date), cost: amountOr(body.cost, null),
    location: str(body.location, 120) || null, disposed_date: dateOrNull(body.disposed_date), notes: str(body.notes, 500) || null,
    depreciable: body.grp === 'land' ? 0 : 1,
  };
}

// إضافة أصل أو تعديله
router.post('/admin/assets/fixed', (req, res) => {
  const year = pickYear(req.body.year);
  const id = toInt(req.body.id);
  const a = assetFromBody(req.body);
  const go = (t, m) => { flash(req, t, m); res.redirect(back(year, id ? `fa${id}` : 'fa-register')); };
  if (!a.name) return go('error', 'اكتبي اسم الأصل');
  if (!a.grp) return go('error', 'اختاري مجموعة الأصل');
  if (a.cost === null || a.cost < 0) return go('error', 'اكتبي تكلفة الأصل رقماً صحيحاً');
  const entryId = toInt(req.body.entry_id) || null;
  if (id) {
    const old = q.get('SELECT * FROM fixed_assets WHERE id = ? AND deleted_at IS NULL', id);
    if (!old) return go('error', 'الأصل غير موجود');
    const changes = {};
    for (const [k, label] of Object.entries(ASSET_FIELDS)) if (String(old[k] ?? '') !== String(a[k] ?? '')) changes[label] = [old[k] ?? '', a[k] ?? ''];
    if (!Object.keys(changes).length) return go('success', 'لا تغيير');
    q.run(`UPDATE fixed_assets SET name = ?, ref = ?, category = ?, grp = ?, purchase_date = ?, cost = ?, location = ?, disposed_date = ?, notes = ?, depreciable = ?,
             updated_at = ? WHERE id = ?`, a.name, a.ref, a.category, a.grp, a.purchase_date, a.cost, a.location, a.disposed_date, a.notes, a.depreciable, new Date().toISOString(), id);
    audit(req, { action: 'fixed_asset_update', entityType: 'fixed_asset', entityId: id, summary: `تعديل الأصل الثابت «${a.name}»`, details: changes });
    return go('success', 'تم حفظ الأصل');
  }
  const r = q.run(`INSERT INTO fixed_assets (ref, name, category, grp, depreciable, purchase_date, cost, location, disposed_date, notes, entry_id, created_by)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, a.ref, a.name, a.category, a.grp, a.depreciable, a.purchase_date, a.cost, a.location, a.disposed_date, a.notes, entryId, req.user.id);
  audit(req, { action: 'fixed_asset_update', entityType: 'fixed_asset', entityId: Number(r.lastInsertRowid), summary: `إضافة الأصل الثابت «${a.name}» (${fmtAmount(a.cost)})` });
  go('success', 'تمت إضافة الأصل');
});

router.post('/admin/assets/fixed/:id/delete', (req, res) => {
  const year = pickYear(req.body.year);
  const a = q.get('SELECT * FROM fixed_assets WHERE id = ? AND deleted_at IS NULL', toInt(req.params.id));
  if (a) {
    q.run('UPDATE fixed_assets SET deleted_at = ? WHERE id = ?', new Date().toISOString(), a.id);
    audit(req, { action: 'fixed_asset_update', entityType: 'fixed_asset', entityId: a.id, summary: `حذف الأصل الثابت «${a.name}» من السجل` });
    flash(req, 'success', 'حُذف الأصل من السجل');
  }
  res.redirect(back(year, 'fa-register'));
});

// استيراد سجل الأصول من Excel (تصدير قيود: الرقم المرجعي، اسم الأصل، تصنيف الأصل، تاريخ الشراء، سعر الشراء…)
router.post('/admin/assets/fixed/import', (req, res) => {
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const year = pickYear(req.body?.year);
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(back(year, 'fa-register')); };
    if (err) return fail('تعذّر استلام الملف');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّثي الصفحة');
    if (!req.file) return fail('اختاري ملف سجل الأصول (Excel)');
    let rows = null;
    try {
      const wb = XLSX.read(fs.readFileSync(req.file.path), { type: 'buffer', cellDates: true });
      for (const n of wb.SheetNames) { rows = parseRegister(XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '', raw: true })); if (rows) break; }
    } catch (e) { console.error('assets import', e); }
    cleanupTemp(tmp);
    if (!rows || !rows.length) return fail('لم يُعثر في الملف على عمودي "اسم الأصل" و"سعر الشراء"');
    const r = tx(() => importRegister(rows, req.user.id));
    audit(req, { action: 'fixed_asset_import', entityType: 'fixed_assets', summary: `استيراد سجل الأصول الثابتة: ${r.added} جديد، ${r.updated} محدّث` });
    flash(req, 'success', `تم استيراد السجل: ${r.added} أصل جديد، ${r.updated} محدّث`);
    res.redirect(back(year, 'fa-register'));
  });
});

// استيراد مجمع إهلاك الأصول القديمة من "تقرير الأصول - إجمالي" في قيود (PDF أو Excel)
router.post('/admin/assets/fixed/dep-report', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    const tmp = req.file ? [req.file] : [];
    const year = pickYear(req.body?.year);
    const accYear = toInt(req.body?.acc_year);
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(back(year, 'fa-register')); };
    if (err) return fail('تعذّر استلام الملف');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّثي الصفحة');
    if (!req.file) return fail('اختاري ملف تقرير الأصول (PDF أو Excel)');
    if (!(accYear >= 2015 && accYear <= 2100)) return fail('اكتبي سنة مجمع الإهلاك (مثل 2025)');
    let rows = null;
    try {
      const buf = fs.readFileSync(req.file.path);
      if (buf.indexOf('%PDF-') >= 0 && buf.indexOf('%PDF-') < 1024) rows = await parseAssetReportPdf(req.file.path);
      else {
        const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
        for (const n of wb.SheetNames) { rows = parseAssetReportAoa(XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '', raw: true })); if (rows?.length) break; }
      }
    } catch (e) { console.error('asset report import', e); rows = null; }
    cleanupTemp(tmp);
    if (!rows || !rows.length) return fail('لم يُقرأ من الملف أي أصل. المطلوب "تقرير الأصول - إجمالي" من قيود بأعمدة: اسم الأصل، تاريخ التشغيل، القيمة الأولية، الإهلاك، القيمة الحالية');
    const { matched, unmatched } = matchAssetReport(rows);
    const changed = tx(() => applyAssetReport(matched, accYear));
    const accum = matched.reduce((s, m) => s + m.row.accum, 0);
    audit(req, {
      action: 'fixed_asset_import', entityType: 'fixed_assets',
      summary: `استيراد مجمع إهلاك الأصول من تقرير قيود (31/12/${accYear}): ${matched.length} أصل مطابق (${changed} محدّث) بمجمع ${fmtAmount(accum)}، و${unmatched.length} غير مطابق`,
      details: unmatched.length ? { 'غير مطابق': unmatched.slice(0, 50).map((u) => `${u.code || ''} ${u.name} (${fmtAmount(u.cost)})`).join('، ') } : undefined,
    });
    let m = `تمت قراءة ${rows.length} أصلاً: طُوبق ${matched.length} مع السجل وأُضيف لها مجمع الإهلاك في 31/12/${accYear} (${changed} محدّث).`;
    if (unmatched.length) m += ` لم يُطابق ${unmatched.length}: ${unmatched.slice(0, 8).map((u) => `${u.name} (${fmtAmount(u.cost)})`).join('، ')}${unmatched.length > 8 ? '…' : ''} — أضيفيها للسجل أولاً ثم أعيدي الاستيراد.`;
    flash(req, 'success', m);
    res.redirect(back(year, 'fa-register'));
  });
});

// تنزيل نموذج صافي الأصول الثابتة (شكل إيضاح القوائم المالية + شكل جدول الأصول) وسجل الأصول
router.get('/admin/assets/net.xlsx', (req, res) => {
  const year = pickYear(req.query.year);
  const fa = netFixedAssets(year);
  if (!fa.baseline) { flash(req, 'error', 'أدخلي الرصيد المعتمد أولاً'); return res.redirect(back(year, 'fa-settings')); }
  const m = (v) => ({ v: v ?? 0, s: S.money }); const mt = (v) => ({ v: v ?? 0, s: S.moneyT });
  // 1) شكل الإيضاح: سطر لكل مجموعة
  const note = newSheet('صافي الأصول الثابتة', [2, 22, 15, 15, 15, 15, 15, 15, 15, 15, 16, 16]);
  note.set(2, 1, { v: `صافي الأصول الثابتة — السنة المنتهية في 31 ديسمبر ${year}م`, s: S.title }, 26);
  for (let c = 2; c <= 11; c++) note.set(2, c, { s: S.title });
  note.merges.push('B2:L2');
  ['البيان', 'تكلفة الأصول بداية السنة', 'الإضافات خلال السنة', 'الاستبعادات خلال السنة', 'تكلفة الأصول نهاية السنة', 'مجمع الإهلاك بداية السنة',
    'الإهلاك خلال السنة', 'مجمع إهلاك المستبعد', 'مجمع الإهلاك نهاية السنة', `صافي قيمة الأصول في ${year}/12/31م`, `صافي قيمة الأصول في ${year - 1}/12/31م`]
    .forEach((h, i) => note.set(4, 1 + i, { v: h, s: S.head }, 40));
  let r = 5;
  for (const x of fa.rows) { [{ v: x.name, s: S.name }, m(x.costOpen), m(x.additions), m(x.disposals), m(x.costEnd), m(x.accumOpen), m(x.dep), m(x.dispAccum), m(x.accumEnd), m(x.nbvEnd), m(x.nbvOpen)].forEach((v, c) => note.set(r, 1 + c, v, 22)); r++; }
  [{ v: 'الإجمالي', s: S.total }, ...['costOpen', 'additions', 'disposals', 'costEnd', 'accumOpen', 'dep', 'dispAccum', 'accumEnd', 'nbvEnd', 'nbvOpen'].map((k) => mt(fa.total[k]))].forEach((v, c) => note.set(r, 1 + c, v, 24));
  // 2) شكل جدول الأصول (المجموعات أعمدة) كما في ملف "الاصول"
  const tbl = newSheet(String(year), [2, 26, ...fa.rows.map(() => 15), 16]);
  tbl.set(2, 1, { v: `صافي الاصول الثابتة لعام ${year} م`, s: S.title }, 26);
  ['البيان', ...fa.rows.map((x) => x.name), 'الإجمالي'].forEach((h, i) => tbl.set(4, 1 + i, { v: h, s: S.head }, 30));
  const lines = [['التكلفة'], ['الرصيد بداية السنة', 'costOpen'], ['الإضافات خلال السنة', 'additions'], ['الإستبعادات خلال السنة', 'disposals'], ['الرصيد في نهاية السنة', 'costEnd'],
    ['الإهلاك المتراكم'], ['الرصيد بداية السنة', 'accumOpen'], ['إهلاك السنة', 'dep'], ['استبعاد خلال السنة', 'dispAccum'], ['الرصيد في نهاية السنة', 'accumEnd'],
    ['القيمة الدفترية'], [`الرصيد 31 ديسمبر ${year - 1}`, 'nbvOpen'], [`الرصيد 31 ديسمبر ${year}`, 'nbvEnd']];
  r = 5;
  for (const [label, k] of lines) {
    tbl.set(r, 1, { v: label, s: k ? S.name : S.total }, 22);
    if (k) { fa.rows.forEach((x, i) => tbl.set(r, 2 + i, m(x[k]))); tbl.set(r, 2 + fa.rows.length, mt(fa.total[k])); }
    r++;
  }
  // 3) سجل الأصول
  const reg = newSheet('سجل الأصول', [2, 8, 12, 34, 22, 18, 13, 14, 16, 14, 14, 14, 18, 13]);
  ['#', 'المرجع', 'اسم الأصل', 'التصنيف', 'المجموعة', 'تاريخ الشراء', 'التكلفة', 'إهلاك الأعوام السابقة', `إهلاك ${year}`, 'مجمع الإهلاك', 'صافي القيمة', 'الموقع', 'مستبعد في'].forEach((h, i) => reg.set(2, 1 + i, { v: h, s: S.head }, 28));
  const gname = new Map(groups().map((g) => [g.key, g.name]));
  r = 3;
  const gone = (a) => !!a.disposed_date && a.disposed_date.slice(0, 4) <= String(year);
  activeAssets().sort((a, b) => gone(a) - gone(b)).forEach((a, i) => {
    const p = fa.perAsset.get(a.id);
    [i + 1, a.ref || '', { v: a.name, s: S.name }, a.category || '', gname.get(a.grp) || a.grp, a.purchase_date || '', m(a.cost),
      p ? m(p.prior) : 'ضمن الرصيد المعتمد', p && p.dep != null ? m(p.dep) : '', p ? m(p.accum) : '', p ? m(p.nbv) : '', a.location || '', a.disposed_date || '']
      .forEach((v, c) => reg.set(r, 1 + c, typeof v === 'object' ? v : { v, s: S.cell }, 20));
    r++;
  });
  // إجمالي الأصول القائمة، ثم الفرق الذي لا يُعرف أصله، ثم الإجمالي المطابق للنموذج
  const match = registerMatch(fa);
  const totalRow = (text, get) => {
    const v = ['cost', 'prior', 'dep', 'accum', 'nbv'].map((k) => Math.round(match.rows.reduce((s, x) => s + get(x)[k], 0) * 100) / 100);
    [{ v: text, s: S.total }, '', '', '', '', '', ...v.map(mt), '', ''].forEach((c, i) => reg.set(r, 1 + i, typeof c === 'object' ? c : { v: c, s: S.total }, 22));
    reg.merges.push(`B${r}:G${r}`); r++;
  };
  totalRow('إجمالي الأصول القائمة (بدون المستبعدة)', (x) => x.end.reg);
  match.rows.filter((x) => Object.values(x.end.diff).some(Boolean)).forEach((x) => {
    const d = x.end.diff;
    [{ v: `فرق عن القوائم المالية لا يُعرف أصله: ${x.name}`, s: S.name }, '', '', '', '', '', m(d.cost), m(d.prior), m(d.dep), m(d.accum), m(d.nbv), '', ''].forEach((c, i) => reg.set(r, 1 + i, typeof c === 'object' ? c : { v: c, s: S.cell }, 20));
    reg.merges.push(`B${r}:G${r}`); r++;
  });
  totalRow('الإجمالي المطابق لنموذج صافي الأصول الثابتة', (x) => x.end.form);
  audit(req, { action: 'export_excel', summary: `تنزيل صافي الأصول الثابتة ${year}` });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': contentDisposition('attachment', `صافي الأصول الثابتة ${year}.xlsx`) });
  res.send(buildXlsx([note, tbl, reg]));
});
