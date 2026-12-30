// ورقة "دعم الايواء" في المحتوى المحلي (تحليل اليوميات): سطر لكل موظف/ة، وشهور السنة، ثم نهاية الخدمة والإجازات والتذاكر والبدلات والإجمالي السنوي
// الشهر تلقائي = مجموع يوميات الموظف/ة في التقرير المالي، والمكتوب يدوياً يغلبه (والفارغ يعيده للتلقائي)
import { q, tx } from './db.js';

export const EXTRAS = [['eos', 'نهاية الخدمة المكونة'], ['leaves', 'الإجازات'], ['tickets', 'التذاكر'], ['other', 'بدلات اخرى']];
export const MONEY_COLS = [...Array.from({ length: 12 }, (_, i) => `m${i + 1}`), ...EXTRAS.map(([k]) => k)];
const INFO = { nationalId: 'national_id', nationality: 'nationality', saudi: 'saudi', gender: 'gender' };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** مفتاح الموظف/ة: الاسم بلا مسافات ولا فروق همزات وتاء مربوطة */
export const personKey = (name) => String(name || '').normalize('NFKC').replace(/[\u064B-\u065F\u0640\u200B-\u200F]/g, '')
  .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/[ىی]/g, 'ي').replace(/ھ/g, 'ه').replace(/\s+/g, '').slice(0, 200);

const records = (year) => q.all('SELECT * FROM local_content_shelter WHERE year = ? ORDER BY id', year);

/** جدول السنة من سطور ورقة الإيواء + المكتوب يدوياً */
export function shelterTable(year, lines) {
  const recs = records(year);
  const byKey = new Map(recs.map((r) => [r.key, r]));
  // الاسم المدموج أو المعروض يقود إلى سطر صاحبه
  const target = new Map();
  for (const r of recs) { if (r.merged_into) target.set(r.key, r.merged_into); else if (!byKey.has(personKey(r.name))) target.set(personKey(r.name), r.key); }
  const rows = new Map();
  const rowOf = (key, name) => {
    if (!rows.has(key)) rows.set(key, { key, name: String(name || '').replace(/\s+/g, ' ').trim(), auto: Array(12).fill(0), lines: 0, merged: [] });
    return rows.get(key);
  };
  for (const r of recs) if (!r.merged_into) rowOf(r.key, r.name);
  for (const r of recs) if (r.merged_into) rowOf(r.merged_into, byKey.get(r.merged_into)?.name || r.name).merged.push({ key: r.key, name: r.name });
  for (const l of lines) {
    const k = personKey(l.supplier);
    const row = rowOf(target.get(k) || k, l.supplier);
    row.auto[Number(String(l.date).slice(5, 7)) - 1] += l.amount; row.lines++;
  }
  const out = [...rows.values()].map((row) => {
    const rec = byKey.get(row.key);
    const cells = Object.fromEntries(MONEY_COLS.map((c, i) => {
      const auto = i < 12 ? r2(row.auto[i]) : 0; const set = rec?.[c] ?? null;
      return [c, { auto, value: set ?? auto, edited: set != null }];
    }));
    return {
      key: row.key, name: row.name, lines: row.lines, merged: row.merged, cells,
      nationalId: rec?.national_id || '', nationality: rec?.nationality || '', saudi: rec?.saudi || '', gender: rec?.gender || '',
      edited: MONEY_COLS.some((c) => cells[c].edited), total: r2(MONEY_COLS.reduce((s, c) => s + cells[c].value, 0)),
    };
  });
  // حسب أول شهر عمل فيه، ثم ترتيب الإضافة (كملف الجمعية)
  const first = (r) => { const i = MONEY_COLS.findIndex((c) => r.cells[c].value); return i < 0 ? 99 : i; };
  out.sort((a, b) => first(a) - first(b));
  return { rows: out, totals: Object.fromEntries(MONEY_COLS.map((c) => [c, r2(out.reduce((s, r) => s + r.cells[c].value, 0))])), total: r2(out.reduce((s, r) => s + r.total, 0)) };
}

/** يحفظ سطراً: v = { name, nationalId, nationality, saudi, gender, m1..m12, eos, leaves, tickets, other } (الشهر الفارغ null = تلقائي) */
export function saveShelter(year, key, v, userId) {
  const cols = ['name', ...Object.values(INFO), ...MONEY_COLS];
  const vals = [v.name, ...Object.keys(INFO).map((f) => v[f] || null), ...MONEY_COLS.map((c) => v[c] ?? null)];
  q.run(`INSERT INTO local_content_shelter (year, key, ${cols.join(', ')}, updated_by) VALUES (?, ?, ${cols.map(() => '?').join(', ')}, ?)
         ON CONFLICT(year, key) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}, merged_into = NULL, updated_by = excluded.updated_by, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
  year, key, ...vals, userId ?? null);
}

/** يدمج سطر from في سطر to (اسمان لشخص واحد). يرجع أسماء الخانات المكتوبة في السطرين معاً، وعندها لا يدمج */
export function mergeShelter(year, from, to, toName, userId) {
  return tx(() => {
    const get = (k) => q.get('SELECT * FROM local_content_shelter WHERE year = ? AND key = ?', year, k);
    const a = get(from); let b = get(to);
    const clash = b ? MONEY_COLS.filter((c) => a?.[c] != null && b[c] != null) : [];
    if (clash.length) return clash;
    if (!b) { saveShelter(year, to, { name: toName }, userId); b = get(to); }
    if (a) {
      for (const c of [...Object.values(INFO), ...MONEY_COLS]) if (b[c] == null && a[c] != null) q.run(`UPDATE local_content_shelter SET ${c} = ? WHERE id = ?`, a[c], b.id);
      q.run(`UPDATE local_content_shelter SET ${[...Object.values(INFO), ...MONEY_COLS].map((c) => `${c} = NULL`).join(', ')} WHERE id = ?`, a.id);
    }
    q.run('UPDATE local_content_shelter SET merged_into = ? WHERE year = ? AND merged_into = ?', to, year, from);
    q.run('UPDATE local_content_shelter SET merged_into = ? WHERE year = ? AND key = ?', to, year, from);
    return [];
  });
}
export const unmergeShelter = (year, key) => q.run('DELETE FROM local_content_shelter WHERE year = ? AND key = ? AND merged_into IS NOT NULL', year, key).changes;

/** يحذف المكتوب يدوياً: من له يوميات في التقرير يرجع لأرقامها، ومن أضيف يدوياً يُحذف */
export function clearShelter(year, key, keepRow) {
  if (keepRow) q.run(`UPDATE local_content_shelter SET ${MONEY_COLS.map((c) => `${c} = NULL`).join(', ')} WHERE year = ? AND key = ?`, year, key);
  else q.run('DELETE FROM local_content_shelter WHERE year = ? AND (key = ? OR merged_into = ?)', year, key, key);
}
