// صفحة "جرد الأصول": المصروفات المعيّنة أصولاً في التقرير المالي، وجردها السنوي (الحالة والموقع والعدد)
import { Router } from 'express';
import { q } from '../db.js';
import { requireLogin, requireAdmin, flash } from '../auth.js';
import { audit } from '../audit.js';
import { contentDisposition } from '../files.js';
import { toInt, str, fmtAmount, fmtDateTime, currentPeriod, parseAmount } from '../util.js';
import { reportRows } from '../expenses.js';
import { S, buildXlsx, newSheet } from '../xlsxWriter.js';

export const router = Router();
router.use('/admin/assets', requireLogin, requireAdmin);

export const ASSET_STATUS = ['موجود', 'يحتاج صيانة', 'تالف', 'مفقود', 'مستبعد'];
const pickYear = (v) => { const y = toInt(v); return y >= 2020 && y <= 2100 ? y : Number(currentPeriod().slice(0, 4)); };
const yearsList = (year) => { const cur = Number(currentPeriod().slice(0, 4)); const s = new Set([year]); for (let y = 2025; y <= cur; y++) s.add(y); return [...s].sort((a, b) => b - a); };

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
  res.render('admin/assets', {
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
