// مسير الرواتب بنفس تنسيق ملف الشهر السابق: يُفتح ملف المسير السابق (xlsx) ويُعاد ملء صفوف ورقتي الجمعية والدور
// ببيانات الشهر، مع إبقاء كل شيء آخر كما هو: الخطوط والحدود والألوان وارتفاع الصفوف وعرض الأعمدة والترويسة
// وصف الإجمالي والأوراق الأخرى (مثل Payslips). نمط كل عمود يُؤخذ من أكثر نمط تكرر فيه بين صفوف الموظفات.
import XLSX from 'xlsx';
import { monthName, yearOf } from '../common.js';
import { SHEET_JAM, housingIs15, msirOrder } from './calc.js';

const CFB = XLSX.CFB;
const FIRST = 7; // أول صف موظفات في الورقتين
const TITLE_RE = /لشهر\s+[^\s<]+\s+عام\s+\d{4}/g; // «لشهر نوفمبر عام 2026» في الترويسة
export const rd = (cfb, p) => { const e = CFB.find(cfb, '/' + p); return e ? Buffer.from(e.content).toString('utf8') : null; };
export const wr = (cfb, p, s) => { CFB.find(cfb, '/' + p).content = Buffer.from(s, 'utf8'); };
export const del = (cfb, p) => { if (CFB.find(cfb, '/' + p)) CFB.utils.cfb_del(cfb, '/' + p); };
export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const pct = (r) => `${Number((Number(r) * 100).toFixed(4))}%`;
export const colNum = (c) => [...c].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
export const majority = (arr) => { const m = new Map(); for (const x of arr) m.set(x, (m.get(x) || 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]; };

export function parseRows(sheetData) {
  const rows = [];
  for (const m of sheetData.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const r = Number(/\br="(\d+)"/.exec(m[1])[1]);
    const cells = [...(m[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => {
      const ref = /\br="([A-Z]+)\d+"/.exec(c[1])[1];
      return { col: ref, s: /\bs="(\d+)"/.exec(c[1])?.[1], attrs: c[1], inner: c[2] || '' };
    });
    rows.push({ r, attrs: m[1], cells });
  }
  return rows;
}
const isNumCell = (c) => c && !/\bt="/.test(c.attrs) && /<v>-?[\d.]+<\/v>/.test(c.inner) && !/<f/.test(c.inner);
const rowAttrs = (attrs) => attrs.replace(/\s(r|spans|s|customFormat)="[^"]*"/g, '');

/** نمط بتعبئة صفراء (للمنتهية هذا الشهر) مبني على نمط موجود */
function yellowStyles(styles) {
  let xml = styles;
  const fills = /<fills count="(\d+)">([\s\S]*?)<\/fills>/.exec(xml);
  const list = [...fills[2].matchAll(/<fill>[\s\S]*?<\/fill>|<fill\/>/g)].map((m) => m[0]);
  let fid = list.findIndex((f) => /rgb="(FF)?FFFF00"/.test(f) && /solid/.test(f));
  if (fid < 0) {
    fid = list.length;
    xml = xml.replace(fills[0], `<fills count="${fid + 1}">${fills[2]}<fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/><bgColor indexed="64"/></patternFill></fill></fills>`);
  }
  const cache = new Map();
  const get = (s) => {
    if (cache.has(s)) return cache.get(s);
    const cx = /<cellXfs count="(\d+)">([\s\S]*?)<\/cellXfs>/.exec(xml);
    const xfs = [...cx[2].matchAll(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g)].map((m) => m[0]);
    const base = xfs[Number(s) || 0];
    let clone = base.replace(/\sfillId="\d+"/, ` fillId="${fid}"`);
    clone = /\sapplyFill="/.test(clone) ? clone.replace(/\sapplyFill="\d"/, ' applyFill="1"') : clone.replace(/^<xf\b/, '<xf applyFill="1"');
    xml = xml.replace(cx[0], `<cellXfs count="${xfs.length + 1}">${cx[2]}${clone}</cellXfs>`);
    cache.set(s, String(xfs.length));
    return String(xfs.length);
  };
  return { get, xml: () => xml };
}

// خلايا صف موظفة في كل ورقة: { عمود: {v} | {f, v} | {t} | null }
function jamCells(l, r) {
  const c = l.calc; const full = c.days >= 30; const nz = (v) => (v ? { v } : null);
  const ins = (mode, val, rate) => (mode === 'prorated' ? { f: `(G${r}+H${r})*${pct(rate)}`, v: val } : mode === 'formula' && full ? { f: `(E${r}+H${r})*${pct(rate)}`, v: val } : { v: val });
  return {
    C: { t: l.name_ar }, D: { t: l.job || '' }, E: { v: l.basic }, F: { v: c.days },
    G: { f: `E${r}/30*F${r}`, v: c.basicE },
    H: full ? { v: l.housing || 0 } : { f: `${l.housing || 0}/30*F${r}`, v: c.housingE },
    I: l.transport ? { f: `${l.transport}/30*F${r}`, v: c.transportE } : null,
    J: nz(c.nature), K: nz(c.ot), L: { f: `SUM(G${r}:K${r})`, v: c.total }, M: nz(c.part),
    N: ins(c.insMode, c.ins, c.rate), O: ins(c.sanedMode, c.saned, c.sanedRate),
    P: { f: `SUM(M${r}:O${r})`, v: c.ded }, Q: { f: `L${r}-P${r}`, v: c.net }, R: l.note ? { t: l.note } : null,
  };
}
function dorCells(l, r) {
  const c = l.calc; const full = c.days >= 30; const nz = (v) => (v ? { v } : null);
  const ins = (mode, val, rate) => (mode === 'prorated' ? { f: `(H${r}+I${r})*${pct(rate)}`, v: val } : { v: val });
  return {
    C: { t: l.name_ar }, D: { t: l.job || '' }, F: { v: l.basic }, G: { v: c.days },
    H: { f: `F${r}/30*G${r}`, v: c.basicE },
    I: { f: housingIs15(l.basic, l.housing) ? (full ? `F${r}*15%` : `H${r}*15%`) : `AL${r}/30*G${r}`, v: c.housingE },
    J: { f: `AM${r}/30*G${r}`, v: c.transportE }, K: nz(c.nature), L: nz(c.ot), M: { f: `SUM(H${r}:L${r})`, v: c.total }, N: nz(c.part),
    O: ins(c.insMode, c.ins, c.rate), P: ins(c.sanedMode, c.saned, c.sanedRate),
    Q: { f: `N${r}+O${r}+P${r}`, v: c.ded }, R: { f: `M${r}-Q${r}`, v: c.net }, S: l.note ? { t: l.note } : null,
    AL: { v: Math.floor((Number(l.housing) || 0) + 0.5 + 1e-9) }, AM: { v: l.transport || 0 },
  };
}
const TOTAL_KEYS = { E: (l) => l.basic, F: null, G: (l) => l.calc.basicE, H: (l) => l.calc.housingE, I: (l) => l.calc.transportE, J: (l) => l.calc.nature, K: (l) => l.calc.ot,
  L: (l) => l.calc.total, M: (l) => l.calc.part, N: (l) => l.calc.ins, O: (l) => l.calc.saned, P: (l) => l.calc.ded, Q: (l) => l.calc.net };

const cellXml = (ref, s, spec) => {
  const sa = s != null ? ` s="${s}"` : '';
  if (!spec) return `<c r="${ref}"${sa}/>`;
  if (spec.t != null) return `<c r="${ref}"${sa} t="inlineStr"><is><t xml:space="preserve">${esc(spec.t)}</t></is></c>`;
  const v = Number.isFinite(Number(spec.v)) ? `<v>${Number(spec.v)}</v>` : '';
  return spec.f ? `<c r="${ref}"${sa}><f>${esc(spec.f)}</f>${v}</c>` : `<c r="${ref}"${sa}>${v}</c>`;
};

/** يعيد ملء ورقة. يُرجع { xml, lastOld, delta } لتعديل المراجع خارجها */
function fillSheet(xml, ls, jam, yellow, title) {
  const sd = /<sheetData>([\s\S]*?)<\/sheetData>|<sheetData\/>/.exec(xml);
  const rows = parseRows(sd[1] || '');
  const data = []; for (const row of rows) { if (row.r < FIRST) continue; if (isNumCell(row.cells.find((c) => c.col === 'B'))) data.push(row); else if (data.length) break; }
  if (!data.length) throw new Error('لم أجد صفوف الموظفات في ملف الشهر السابق');
  const lastOld = data[data.length - 1].r; const n = ls.length; const lastNew = FIRST + n - 1; const delta = lastNew - lastOld;
  // نمط كل عمود وخصائص الصف: الأكثر تكراراً بين صفوف الموظفات
  const cols = [...new Set(data.flatMap((row) => row.cells.map((c) => c.col)))].sort((a, b) => colNum(a) - colNum(b));
  const noteCol = jam ? 'R' : 'S';
  if (!cols.includes(noteCol)) cols.push(noteCol);
  const style = Object.fromEntries(cols.map((col) => [col, majority(data.map((row) => row.cells.find((c) => c.col === col)?.s).filter((s) => s != null))]));
  const rAttrs = majority(data.map((row) => rowAttrs(row.attrs)));
  // أعمدة المسير كلها تُكتب، وأعمدة القالب الأخرى تبقى بتنسيقها إن كان لها تنسيق
  const specCols = Object.keys({ B: 1, ...(jam ? jamCells(ls[0] || { calc: {} }, FIRST) : dorCells(ls[0] || { calc: {} }, FIRST)) });
  const useCols = [...new Set([...cols.filter((col) => style[col] != null), ...specCols])].sort((a, b) => colNum(a) - colNum(b));
  const head = rows.filter((row) => row.r < FIRST).map((row) => `<row${row.attrs}>${row.cells.map((c) => `<c${c.attrs}${c.inner ? `>${c.inner}</c>` : '/>'}`).join('')}</row>`.replace(TITLE_RE, title));
  const body = ls.map((l, i) => {
    const r = FIRST + i; const spec = { B: { v: i + 1 }, ...(jam ? jamCells(l, r) : dorCells(l, r)) };
    const cells = useCols.map((col) => cellXml(`${col}${r}`, l.leaving && style[col] != null && col !== noteCol ? yellow(style[col]) : style[col], spec[col] ?? null));
    return `<row r="${r}"${rAttrs}>${cells.join('')}</row>`;
  });
  const tail = rows.filter((row) => row.r > lastOld).map((row) => {
    const r = row.r + delta;
    const isTotal = row.r === lastOld + 1 && row.cells.some((c) => /<f>\s*SUM\(/i.test(c.inner) || /<f\b/.test(c.inner));
    const cells = row.cells.map((c) => {
      const ref = `${c.col}${r}`; const sa = c.s != null ? ` s="${c.s}"` : '';
      if (isTotal && jam && TOTAL_KEYS[c.col]) {
        const fn = TOTAL_KEYS[c.col];
        return `<c r="${ref}"${sa}><f>SUM(${c.col}${FIRST}:${c.col}${lastNew})</f><v>${ls.reduce((t, l) => t + (Number(fn(l)) || 0), 0)}</v></c>`;
      }
      if (/<f/.test(c.inner)) return `<c r="${ref}"${sa}/>`; // صيغ أخرى بعد الجدول تخص الشهر السابق
      return `<c${c.attrs.replace(/\br="[A-Z]+\d+"/, `r="${ref}"`)}${c.inner ? `>${c.inner}</c>` : '/>'}`;
    });
    return `<row r="${r}"${rowAttrs(row.attrs)}>${cells.join('')}</row>`;
  });
  let out2 = xml.replace(sd[0], `<sheetData>${head.join('')}${body.join('')}${tail.join('')}</sheetData>`);
  // الدمج: صفوف الموظفات تُعاد بنفس دمجها المعتاد (مثل الوظيفة D:E)، وما بعد الجدول يُزاح
  const adj = (ref) => ref.replace(/(\$?[A-Z]{1,3}\$?)(\d+)/g, (m, c, rr) => `${c}${Number(rr) > lastOld ? Number(rr) + delta : rr}`);
  const mc = /<mergeCells count="\d+">([\s\S]*?)<\/mergeCells>/.exec(out2);
  if (mc) {
    const merges = [...mc[1].matchAll(/<mergeCell ref="([^"]+)"\/>/g)].map((m) => m[1]);
    const inData = (ref) => { const rs = [...ref.matchAll(/\d+/g)].map(Number); return rs[0] >= FIRST && rs[0] <= lastOld; };
    const pattern = majority(merges.filter(inData).map((ref) => ref.replace(/\d+/g, '#')).filter((p) => /^[A-Z]+#:[A-Z]+#$/.test(p)));
    const keep = merges.filter((ref) => !inData(ref)).map(adj);
    if (pattern && merges.filter(inData).length >= data.length / 2) for (let r = FIRST; r <= lastNew; r += 1) keep.push(pattern.replace(/#/g, r));
    out2 = out2.replace(mc[0], `<mergeCells count="${keep.length}">${keep.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`);
  }
  out2 = out2.replace(/(<dimension ref=")([^"]+)(")/, (m, a, v, b) => a + adj(v) + b)
    .replace(/(<autoFilter ref=")([^"]+)(")/, (m, a, v, b) => a + adj(v) + b)
    .replace(/<legacyDrawing [^>]*\/>/, ''); // تعليقات الشهر السابق لا تخص هذا الشهر
  return { xml: out2, adj };
}

/**
 * tpl: ملف مسير الشهر السابق (xlsx). يُرجع ملف المسير الجديد بنفس تنسيقه.
 */
export function fillMsirTemplate(tpl, period, lines) {
  const cfb = CFB.read(Buffer.from(tpl), { type: 'buffer' });
  const wbXml = rd(cfb, 'xl/workbook.xml'); const rels = rd(cfb, 'xl/_rels/workbook.xml.rels');
  if (!wbXml || !rels) throw new Error('ملف المسير السابق ليس ملف Excel (xlsx)');
  const sheets = [...wbXml.matchAll(/<sheet\b[^>]*?name="([^"]*)"[^>]*?r:id="([^"]+)"[^>]*\/>/g)].map((m, i) => {
    const target = new RegExp(`Id="${m[2]}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${m[2]}"`).exec(rels);
    return { name: unesc(m[1]).trim(), index: i, path: 'xl/' + (target[1] || target[2]).replace(/^\/?xl\//, '') };
  });
  const jamS = sheets.find((s) => s.name === SHEET_JAM.trim()); const dorS = sheets.find((s) => s.name !== SHEET_JAM.trim() && /الدور/.test(s.name));
  if (!jamS || !dorS) throw new Error('ملف المسير السابق لا يحتوي ورقتي الجمعية والدور');
  let styles = rd(cfb, 'xl/styles.xml'); const yellow = yellowStyles(styles);
  let wbOut = wbXml; let ct = rd(cfb, '[Content_Types].xml'); let wrels = rels;
  const title = `لشهر ${monthName(period)} عام ${yearOf(period)}`;
  for (const [sheet, jam] of [[jamS, true], [dorS, false]]) {
    const ls = lines.filter((l) => (l.sheet === SHEET_JAM) === jam).sort(msirOrder);
    const { xml, adj } = fillSheet(rd(cfb, sheet.path), ls, jam, yellow.get, title);
    wr(cfb, sheet.path, xml);
    // نطاقات الورقة في المصنف (الفلتر، منطقة الطباعة) تُزاح مع الصفوف
    wbOut = wbOut.replace(new RegExp(`(<definedName\\b[^>]*localSheetId="${sheet.index}"[^>]*>)([^<]*)(</definedName>)`, 'g'), (m, a, v, b) => a + adj(v) + b);
    // حذف تعليقات الشهر السابق من الورقة
    const relPath = sheet.path.replace(/worksheets\//, 'worksheets/_rels/') + '.rels';
    const sr = rd(cfb, relPath);
    if (sr) {
      const drop = [...sr.matchAll(/<Relationship\b[^>]*Target="([^"]*(?:comments|vmlDrawing)[^"]*)"[^>]*\/>/g)];
      let srOut = sr;
      for (const m of drop) {
        srOut = srOut.replace(m[0], '');
        const part = 'xl/' + m[1].replace(/^(\.\.\/)+/, '').replace(/^\/?xl\//, '');
        del(cfb, part); ct = ct.replace(new RegExp(`<Override PartName="/${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*/>`), '');
      }
      wr(cfb, relPath, srOut);
    }
  }
  styles = yellow.xml(); wr(cfb, 'xl/styles.xml', styles);
  // عنوان الشهر في الترويسة (وفي أي نص مشابه)
  const ss = rd(cfb, 'xl/sharedStrings.xml');
  if (ss) wr(cfb, 'xl/sharedStrings.xml', ss.replace(TITLE_RE, title));
  // يعيد Excel حساب كل الصيغ عند الفتح (ومنها ورقة Payslips)
  if (CFB.find(cfb, '/xl/calcChain.xml')) {
    del(cfb, 'xl/calcChain.xml');
    wrels = wrels.replace(/<Relationship\b[^>]*Target="[^"]*calcChain\.xml"[^>]*\/>/, '');
    ct = ct.replace(/<Override PartName="\/xl\/calcChain\.xml"[^>]*\/>/, '');
  }
  wbOut = /<calcPr\b/.test(wbOut) ? wbOut.replace(/<calcPr\b([^>]*?)\/?>/, (m, a) => `<calcPr${a.replace(/\sfullCalcOnLoad="\d"/, '')} fullCalcOnLoad="1"/>`) : wbOut.replace('</workbook>', '<calcPr fullCalcOnLoad="1"/></workbook>');
  wr(cfb, 'xl/workbook.xml', wbOut); wr(cfb, 'xl/_rels/workbook.xml.rels', wrels); wr(cfb, '[Content_Types].xml', ct);
  return Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true }));
}
