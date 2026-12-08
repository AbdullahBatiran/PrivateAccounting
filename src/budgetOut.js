// ملف Excel للموازنة التقديرية بنفس شكل نموذج الجمعية:
// مصروفات المشاريع، المصروفات العمومية، مصروفات المساعدات الاجتماعية، مصروفات دار الإيواء، جدول التدفق النقدي، الإيرادات
// ثم تفصيل دور الإيواء (كل دار ببنودها)، والملخص مع الفعلي، وكل البنود — فلا يسقط أي بند أو تصنيف مكتوب في النظام.
import { S, buildXlsx, newSheet as rawSheet } from './xlsxWriter.js';
import { HQ_RE, kindOf } from './budget.js';

// الأعمدة هنا بأرقام Excel (A = 1، B = 2…)؛ كاتب الملفات يبدأ من 0
function newSheet(name, cols) {
  const sh = rawSheet(name, cols);
  const set = sh.set;
  sh.set = (r, c, cell, h) => set(r, c - 1, cell, h);
  return sh;
}
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const isShelter = (name) => /ايواء|إيواء|^دار /.test(clean(name));
const isSocial = (name) => /مساعدات|الخدمة الاجتماعية|الخدمة الإجتماعية/.test(clean(name));
/** اسم السطر في النموذج: البند إن كُتب (وليس رقماً)، وإلا التصنيف */
const labelOf = (l) => { const it = clean(l.item); return it && !/^[\d,.\s]+$/.test(it) ? it : clean(l.category) || 'أخرى'; };

/** تجميع بنود بنفس الاسم بترتيب أول ظهور */
function group(lines, label = labelOf) {
  const out = [];
  for (const l of lines) {
    const name = label(l);
    let g = out.find((x) => x.name === name);
    if (!g) { g = { name, amount: 0 }; out.push(g); }
    g.amount = r2(g.amount + (Number(l.amount) || 0));
  }
  return out;
}

/** توزيع بنود المصروفات على أوراق النموذج الأربع */
export function budgetForms(sum) {
  const f = { projects: [], general: [], social: [], shelters: [], shelterDetail: [] };
  for (const p of sum.programs) {
    if (!p.lines.length) continue;
    if (p.isHQ) {
      for (const l of p.lines) {
        if (isShelter(l.sub)) f.shelters.push(l);
        else if (kindOf(l) === 'برامج وأنشطة') f.projects.push(l);
        else f.general.push(l); // الإدارة، وبنود المقر التي لم يُحدَّد قسمها
      }
      const hs = p.lines.filter((l) => isShelter(l.sub));
      if (hs.length) f.shelterDetail.push({ name: clean(hs[0].sub), lines: hs });
    } else if (isSocial(p.name)) f.social.push(...p.lines);
    else if (isShelter(p.name)) { f.shelters.push(...p.lines); f.shelterDetail.push({ name: p.name, lines: p.lines }); }
    else f.projects.push(...p.lines.map((l) => ({ ...l, item: `${p.name} — ${labelOf(l)}` }))); // برنامج آخر: يُذكر اسمه
  }
  return {
    projects: group(f.projects), general: group(f.general), social: group(f.social), shelters: group(f.shelters),
    shelterDetail: f.shelterDetail.map((d) => { const rows = group(d.lines); return { name: d.name, rows, total: r2(rows.reduce((s, x) => s + x.amount, 0)) }; }),
    revenue: group(sum.revenueLines, (l) => clean(l.category) || labelOf(l)),
  };
}

/** ورقة مصروفات بشكل النموذج: التقدير/الفعلي/الإنحراف ثم البيان ثم الإجمالي. تُرجع مرجع خلية الإجمالي */
function expenseSheet(name, title, rows, year) {
  const sh = newSheet(name, [2, 11, 11, 11, 34, 4, 16]);
  sh.set(2, 2, { v: title, s: S.bTitle }, 40);
  for (let c = 3; c <= 7; c++) sh.set(2, c, { s: S.bTitle });
  sh.merges.push('B2:G2');
  sh.set(3, 2, { v: `مــــــوازنــــة عام ${year}م`, s: S.bHeadTan }, 25); sh.set(3, 3, { s: S.bHeadTan }); sh.set(3, 4, { s: S.bHeadTan });
  sh.set(3, 5, { v: 'البيــــــــــــــــــــــان', s: S.bHeadYellow }); sh.set(3, 6, { s: S.bHeadYellow });
  sh.set(3, 7, { v: 'الإجمالي', s: S.bHeadBlue });
  sh.set(4, 2, { v: 'التقدير', s: S.bHeadTan }, 20); sh.set(4, 3, { v: 'الفعلي', s: S.bHeadTan }); sh.set(4, 4, { v: 'الإنحراف', s: S.bHeadTan });
  sh.set(5, 2, { v: year, s: S.bHeadTan }, 20); sh.set(5, 3, { v: year, s: S.bHeadTan }); sh.set(5, 4, { v: '%', s: S.bHeadTan });
  for (const r of [4, 5]) { sh.set(r, 5, { s: S.bHeadYellow }); sh.set(r, 6, { s: S.bHeadYellow }); sh.set(r, 7, { s: S.bHeadBlue }); }
  sh.merges.push('B3:D3', 'E3:F5', 'G3:G5');
  let r = 6;
  const list = rows.length ? rows : [{ name: '', amount: '' }];
  for (const x of list) {
    sh.set(r, 2, { s: S.bTan }, 18); sh.set(r, 3, { s: S.bTan });
    sh.set(r, 4, { f: `IF(N(C${r})=0,"",(C${r}-B${r})/C${r})`, v: '', s: S.bTanPct });
    sh.set(r, 5, { v: x.name, s: S.bItem }); sh.set(r, 6, { s: S.bItem });
    sh.merges.push(`E${r}:F${r}`);
    sh.set(r, 7, x.amount === '' ? { s: S.bMoney } : { v: x.amount, s: S.bMoney });
    r++;
  }
  const total = r2(rows.reduce((s, x) => s + x.amount, 0));
  sh.set(r, 2, { f: `SUM(B6:B${r - 1})`, v: 0, s: S.bTotalMoney }, 20);
  sh.set(r, 3, { f: `SUM(C6:C${r - 1})`, v: 0, s: S.bTotalMoney });
  sh.set(r, 4, { f: `IF(N(C${r})=0,"",(C${r}-B${r})/C${r})`, v: '', s: S.bTanPct });
  sh.set(r, 5, { v: 'الإجمـــــــــــالي', s: S.bTotal }); sh.set(r, 6, { s: S.bTotal });
  sh.merges.push(`E${r}:F${r}`);
  sh.set(r, 7, { f: `SUM(G6:G${r - 1})`, v: total, s: S.bTotalMoney });
  return { sh, ref: `G${r}`, total };
}

/** ورقة بعمودي البيان والإجمالي (الإيرادات وجدول التدفق) */
function twoColHead(sh, row) {
  sh.set(row, 2, { v: 'البيــــــــــــــــــــــان', s: S.bHeadYellow }, 22); sh.set(row, 3, { s: S.bHeadYellow }); sh.set(row, 4, { v: 'الإجمالي', s: S.bHeadBlue });
  for (const r of [row + 1, row + 2]) { sh.set(r, 2, { s: S.bHeadYellow }, 22); sh.set(r, 3, { s: S.bHeadYellow }); sh.set(r, 4, { s: S.bHeadBlue }); }
  sh.merges.push(`B${row}:C${row + 2}`, `D${row}:D${row + 2}`);
}

/** sum: budgetSummary(year). extraSheets: أوراق تُلحق في آخر الملف (الملخص مع الفعلي، وكل البنود) */
export function budgetXlsx(sum, { extraSheets = [] } = {}) {
  const { year } = sum;
  const f = budgetForms(sum);
  const proj = expenseSheet('مصروفات المشاريع', `نموذج  مصروفات المشاريع التقديرية للعام المالي ${year}م`, f.projects, year);
  const gen = expenseSheet('المصروفات العمومية', `نموذج  المصروفات العمومية التقديرية للعام المالي ${year}م`, f.general, year);
  const soc = expenseSheet('مصروفات المساعدات الإجتماعية', `نموذج  مصروفات الخدمة الإجتماعية التقديرية للعام المالي ${year}م`, f.social, year);
  const shl = expenseSheet('مصروفات دار الايواء', `نموذج  مصروفات دار الايواء التقديرية للعام المالي ${year}م`, f.shelters, year);

  // الإيرادات
  const rev = newSheet('الايرادات', [2, 30, 4, 18]);
  twoColHead(rev, 2);
  let r = 5;
  for (const x of (f.revenue.length ? f.revenue : [{ name: '', amount: '' }])) {
    rev.set(r, 2, { v: x.name, s: S.bCfLabel }, 24); rev.set(r, 3, { s: S.bCfLabel }); rev.merges.push(`B${r}:C${r}`);
    rev.set(r, 4, x.amount === '' ? { s: S.bCfMoney } : { v: x.amount, s: S.bCfMoney });
    r++;
  }
  const revTotal = r2(f.revenue.reduce((s, x) => s + x.amount, 0));
  rev.set(r, 2, { v: 'الإجمالي', s: S.bGrayLabel }, 24); rev.set(r, 3, { s: S.bGrayLabel }); rev.merges.push(`B${r}:C${r}`);
  rev.set(r, 4, { f: `SUM(D5:D${r - 1})`, v: revTotal, s: S.bGreenMoney });
  const revRef = `D${r}`;

  // جدول التدفق النقدي: إجماليات الأوراق بمعادلات
  const cf = newSheet('جدول التدفق النقدي', [2, 30, 4, 22]);
  cf.set(2, 2, { v: `جدول التدفق النقدي للموازنة التقديرية للعام المالي ${year}م`, s: S.bTitle }, 40);
  cf.set(2, 3, { s: S.bTitle }); cf.set(2, 4, { s: S.bTitle }); cf.merges.push('B2:D2');
  twoColHead(cf, 3);
  r = 6;
  const q = (n) => `'${n}'`;
  for (const [label, s, ref, v] of [
    ['مصروفات المشاريع', proj.sh.name, proj.ref, proj.total], ['المصروفات العمومية', gen.sh.name, gen.ref, gen.total],
    ['مصروفات دار الايواء', shl.sh.name, shl.ref, shl.total], ['مصروفات الخدمة الإجتماعية', soc.sh.name, soc.ref, soc.total],
    ['الإيرادات', rev.name, revRef, revTotal]]) {
    cf.set(r, 2, { v: label, s: S.bCfLabel }, 30); cf.set(r, 3, { s: S.bCfLabel }); cf.merges.push(`B${r}:C${r}`);
    cf.set(r, 4, { f: `${q(s)}!${ref}`, v, s: S.bCfMoney });
    r++;
  }
  const surplus = r2(revTotal - proj.total - gen.total - shl.total - soc.total);
  cf.set(r, 2, { v: 'العجز/الفائض', s: S.bGrayLabel }, 24); cf.set(r, 3, { s: S.bGrayLabel }); cf.merges.push(`B${r}:C${r}`);
  cf.set(r, 4, { f: `D10-D6-D7-D8-D9`, v: surplus, s: S.bGreenMoney });

  // تفصيل دور الإيواء: كل دار وبنودها
  const det = newSheet('تفصيل دور الإيواء', [2, 34, 4, 18]);
  det.set(2, 2, { v: `تفصيل مصروفات دور الإيواء التقديرية للعام المالي ${year}م`, s: S.bTitle }, 40);
  det.set(2, 3, { s: S.bTitle }); det.set(2, 4, { s: S.bTitle }); det.merges.push('B2:D2');
  twoColHead(det, 3);
  r = 6;
  const subs = [];
  for (const d of f.shelterDetail) {
    det.set(r, 2, { v: d.name, s: S.bGroup }, 22); det.set(r, 3, { s: S.bGroup }); det.set(r, 4, { s: S.bGroup }); det.merges.push(`B${r}:D${r}`);
    const first = ++r;
    for (const x of d.rows) {
      det.set(r, 2, { v: x.name, s: S.bItem }, 18); det.set(r, 3, { s: S.bItem }); det.merges.push(`B${r}:C${r}`);
      det.set(r, 4, { v: x.amount, s: S.bMoney });
      r++;
    }
    det.set(r, 2, { v: `إجمالي ${d.name}`, s: S.bTotal }, 20); det.set(r, 3, { s: S.bTotal }); det.merges.push(`B${r}:C${r}`);
    det.set(r, 4, { f: `SUM(D${first}:D${r - 1})`, v: d.total, s: S.bTotalMoney });
    subs.push(`D${r}`);
    r += 2;
  }
  det.set(r, 2, { v: 'إجمالي دور الإيواء', s: S.bGrayLabel }, 24); det.set(r, 3, { s: S.bGrayLabel }); det.merges.push(`B${r}:C${r}`);
  det.set(r, 4, { f: subs.length ? subs.join('+') : '0', v: shl.total, s: S.bGreenMoney });

  const sheets = [proj.sh, gen.sh, soc.sh, shl.sh, cf, rev];
  if (f.shelterDetail.length) sheets.push(det);
  return buildXlsx([...sheets, ...extraSheets]);
}
