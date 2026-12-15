// تقرير Excel لإيرادات المشاريع: ورقة «الملخص» بإجماليات الصفحات وتفصيلها (كل متجر وكل مؤسسة)،
// ثم ورقة مرتبة لكل صفحة: المشاريع مجمّعة بالمتجر/المؤسسة مع إجمالي كل مجموعة والإجمالي العام (معادلات).
import { S, buildXlsx, newSheet } from './xlsxWriter.js';
import { STORES } from './projectRevenue.js';

const EXCEL_EPOCH = 25569;
const serial = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000 + EXCEL_EPOCH : null);
const r2 = (n) => Math.round(n * 100) / 100;
const sum = (rows) => r2(rows.reduce((s, r) => s + (Number(r.amount) || 0), 0));
const colL = (c) => String.fromCharCode(65 + c); // الأعمدة هنا أقل من 26

function title(sh, text, lastCol) {
  sh.set(2, 1, { v: text, s: S.title }, 24);
  for (let c = 2; c <= lastCol; c++) sh.set(2, c, { s: S.title });
  sh.merges.push(`B2:${colL(lastCol)}3`);
}
function head(sh, r, labels) { labels.forEach((t, i) => sh.set(r, 1 + i, { v: t, s: S.head }, 28)); }

/**
 * ورقة تفصيل مجمّعة. groups: [{ name, rows }]. cols: أسماء الأعمدة بعد «#» و«المجموعة».
 * personLabel: عمود اسم المتبرع لكل سطر (صفحة الأفراد) بلا إجماليات فرعية.
 * يُرجع الورقة وعدد المشاريع والإجمالي.
 */
function groupedSheet({ name, heading, groupLabel, amountLabel, groups, withFiles, personLabel = null }) {
  const second = groupLabel || personLabel;
  const labels = ['#', second, 'المشروع', 'التاريخ', amountLabel, ...(withFiles ? ['الفواتير المرفقة'] : [])].filter(Boolean);
  const C = second ? { n: 1, g: 2, p: 3, d: 4, a: 5, f: 6 } : { n: 1, p: 2, d: 3, a: 4, f: 5 };
  const last = labels.length;
  const sh = newSheet(name, [2, 6, ...(second ? [34] : []), 40, 13, 16, ...(withFiles ? [40] : [])]);
  title(sh, heading, last);
  head(sh, 5, labels);
  let r = 6;
  let n = 0;
  const subtotalRefs = [];
  for (const g of groups) {
    if (!g.rows.length) continue;
    const first = r;
    g.rows.forEach((x) => {
      n += 1;
      sh.set(r, C.n, { v: n, s: S.cell }, 22);
      if (second) sh.set(r, C.g, { v: groupLabel ? g.name : x.person || '—', s: S.name });
      sh.set(r, C.p, { v: x.project, s: S.cell });
      const d = serial(x.date);
      sh.set(r, C.d, d ? { v: d, s: S.date } : { v: x.date, s: S.cell });
      sh.set(r, C.a, { v: Number(x.amount) || 0, s: S.money });
      if (withFiles) sh.set(r, C.f, { v: x.files.length ? x.files.map((f) => f.name).join('، ') : 'بلا فاتورة', s: x.files.length ? S.cell : S.cellY });
      r++;
    });
    if (groupLabel) {
      // إجمالي المجموعة (متجر أو مؤسسة)
      sh.set(r, 1, { v: `إجمالي ${g.name}`, s: S.total }, 22);
      for (let c = 2; c <= last; c++) sh.set(r, c, { s: S.total });
      sh.merges.push(`B${r}:${colL(C.a - 1)}${r}`);
      sh.set(r, C.a, { f: `SUM(${colL(C.a)}${first}:${colL(C.a)}${r - 1})`, v: sum(g.rows), s: S.moneyT });
      subtotalRefs.push(`${colL(C.a)}${r}`);
      r++;
    }
  }
  const total = sum(groups.flatMap((g) => g.rows));
  if (!n) { sh.set(r, 1, { v: 'لا توجد مشاريع في هذه الفترة', s: S.cell }, 22); for (let c = 2; c <= last; c++) sh.set(r, c, { s: S.cell }); sh.merges.push(`B${r}:${colL(last)}${r}`); r++; }
  sh.set(r, 1, { v: 'الإجمالي العام', s: S.total }, 24);
  for (let c = 2; c <= last; c++) sh.set(r, c, { s: S.total });
  sh.merges.push(`B${r}:${colL(C.a - 1)}${r}`);
  sh.set(r, C.a, n ? { f: groupLabel ? subtotalRefs.join('+') : `SUM(${colL(C.a)}6:${colL(C.a)}${r - 1})`, v: total, s: S.moneyT } : { v: 0, s: S.moneyT });
  return { sh, n, total };
}

export function projectRevenueXlsx({ periodLabel, stores, donors, ihsan, persons, donorNames }) {
  const storeGroups = STORES.map((s) => ({ name: s.label, rows: stores.filter((x) => x.store === s.key) }));
  const donorIds = [...new Set(donors.map((x) => x.donor_id))];
  const donorGroups = donorIds.map((id) => ({ name: donorNames.get(id) || `مؤسسة #${id}`, rows: donors.filter((x) => x.donor_id === id) }))
    .sort((a, b) => sum(b.rows) - sum(a.rows) || a.name.localeCompare(b.name, 'ar'));

  const st = groupedSheet({ name: 'متاجر', heading: `إيرادات المشاريع — المتاجر — ${periodLabel}`, groupLabel: 'المتجر', amountLabel: 'المبلغ', groups: storeGroups, withFiles: false });
  const dn = groupedSheet({ name: 'مؤسسات مانحة', heading: `إيرادات المشاريع — المؤسسات المانحة — ${periodLabel}`, groupLabel: 'المؤسسة المانحة', amountLabel: 'مبلغ الدعم', groups: donorGroups, withFiles: true });
  const ih = groupedSheet({ name: 'منصة إحسان', heading: `إيرادات المشاريع — منصة إحسان — ${periodLabel}`, groupLabel: null, amountLabel: 'المبلغ', groups: [{ name: 'منصة إحسان', rows: ihsan }], withFiles: true });
  const pn = groupedSheet({ name: 'أفراد', heading: `إيرادات المشاريع — أفراد — ${periodLabel}`, groupLabel: null, personLabel: 'اسم المتبرع', amountLabel: 'المبلغ', groups: [{ name: 'أفراد', rows: persons }], withFiles: true });
  const pages = [['متاجر', st], ['مؤسسات مانحة', dn], ['منصة إحسان', ih], ['أفراد', pn]];

  // الملخص
  const sm = newSheet('الملخص', [2, 40, 14, 18]);
  title(sm, `إيرادات المشاريع — ملخص الإجماليات — ${periodLabel}`, 3);
  head(sm, 5, ['الصفحة', 'عدد المشاريع', 'الإجمالي']);
  pages.forEach(([label, x], i) => {
    sm.set(6 + i, 1, { v: label, s: S.name }, 22);
    sm.set(6 + i, 2, { v: x.n, s: S.cell });
    sm.set(6 + i, 3, { v: x.total, s: S.money });
  });
  const tr = 6 + pages.length; // صف الإجمالي
  sm.set(tr, 1, { v: 'إجمالي إيرادات المشاريع', s: S.total }, 24);
  sm.set(tr, 2, { f: `SUM(C6:C${tr - 1})`, v: pages.reduce((s, [, x]) => s + x.n, 0), s: S.total });
  sm.set(tr, 3, { f: `SUM(D6:D${tr - 1})`, v: r2(pages.reduce((s, [, x]) => s + x.total, 0)), s: S.moneyT });

  // تفصيل المتاجر والمؤسسات
  let r = tr + 3;
  const part = (heading, groups) => {
    sm.set(r, 1, { v: heading, s: S.head }, 24); sm.set(r, 2, { v: 'عدد المشاريع', s: S.head }); sm.set(r, 3, { v: 'الإجمالي', s: S.head });
    r++;
    const first = r;
    groups.forEach((g) => {
      sm.set(r, 1, { v: g.name, s: S.name }, 22);
      sm.set(r, 2, { v: g.rows.length, s: S.cell });
      sm.set(r, 3, { v: sum(g.rows), s: S.money });
      r++;
    });
    if (!groups.length) { sm.set(r, 1, { v: 'لا يوجد', s: S.cell }, 22); sm.set(r, 2, { s: S.cell }); sm.set(r, 3, { s: S.cell }); r++; }
    sm.set(r, 1, { v: 'الإجمالي', s: S.total }, 22);
    sm.set(r, 2, groups.length ? { f: `SUM(C${first}:C${r - 1})`, v: groups.reduce((s, g) => s + g.rows.length, 0), s: S.total } : { v: 0, s: S.total });
    sm.set(r, 3, groups.length ? { f: `SUM(D${first}:D${r - 1})`, v: sum(groups.flatMap((g) => g.rows)), s: S.moneyT } : { v: 0, s: S.moneyT });
    r += 3;
  };
  part('المتاجر', storeGroups);
  part('المؤسسات المانحة (التي لها مشاريع في الفترة)', donorGroups);

  return buildXlsx([sm, ...pages.map(([, x]) => x.sh)]);
}
