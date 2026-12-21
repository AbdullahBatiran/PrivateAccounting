// بيان رواتب الموظفات بنفس تنسيق بيان الشهر السابق: يُبنى البيان من بيانات الشهر (الأقسام، الإجماليات، جدول المدن)
// بترتيب الموظفات في بيان الشهر السابق وبعنوانه، ثم يُكتب داخل ملف الشهر السابق بأنماطه: كل صف يأخذ تنسيق الصف
// المقابل له في الملف السابق (العنوان، رأس القسم، الموظفة، الإجمالي، جدول المدن)، وتبقى أعمدة الورقة وإعداداتها.
import XLSX from 'xlsx';
import { monthName, yearOf } from '../common.js';
import { bayanName } from './calc.js';
import { buildBayan } from './build.js';
import { rd, wr, del, esc, majority, parseRows, colNum } from './msirTemplate.js';

const CFB = XLSX.CFB;
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const texts = (x) => unesc([...x.matchAll(/<t\b[^>]*>([^<]*)<\/t>/g)].map((m) => m[1]).join(''));

/** قيمة الخلية للتصنيف: { text } أو { num } */
function cellVal(c, sst) {
  const t = /\bt="(\w+)"/.exec(c.attrs)?.[1]; const v = /<v>([^<]*)<\/v>/.exec(c.inner)?.[1];
  if (t === 's') return { text: sst[Number(v)] ?? '' };
  if (t === 'inlineStr') return { text: texts(c.inner) };
  if (t === 'str') return { text: unesc(v ?? '') };
  if (v != null && v !== '' && !Number.isNaN(Number(v))) return { num: Number(v), formula: /<f/.test(c.inner) };
  return null;
}

/** يصنّف صفوف البيان: title، sec:i، headM، data:i، tot:i، grand، cityTitle، headC، cdata، totC، blank */
function classify(rows, sst) {
  let phase = 'M'; let sec = -1;
  return rows.map((row) => {
    const B = row.cells.find((c) => c.col === 'B'); const b = B ? cellVal(B, sst) : null; const txt = b?.text?.trim();
    let kind = 'blank';
    if (txt && txt.startsWith('بيان بمبالغ')) kind = 'title';
    else if (txt === 'م') kind = phase === 'M' ? 'headM' : 'headC';
    else if (txt === 'الإجمالي') kind = phase === 'M' ? `tot:${sec}` : 'totC';
    else if (txt && txt.includes('حسب المدينة')) { phase = 'C'; kind = 'cityTitle'; }
    else if (txt && txt.startsWith('إجمالي الرواتب')) kind = 'grand';
    else if (b && b.num != null && !b.formula) kind = phase === 'M' ? `data:${sec}` : 'cdata';
    else if (txt) { sec += 1; kind = `sec:${sec}`; }
    const C = row.cells.find((c) => c.col === 'C');
    return { ...row, kind, name: kind.startsWith('data:') && C ? cellVal(C, sst)?.text : null };
  });
}

const rowAttrs = (attrs) => attrs.replace(/\s(r|spans|hidden)="[^"]*"/g, '');
const shiftRef = (ref, k) => ref.replace(/(\$?[A-Z]{1,3}\$?)(\d+)/g, (m, c, r) => `${c}${Number(r) + k}`);

function genCell(ref, s, c) {
  const sa = s != null ? ` s="${s}"` : '';
  if (!c) return `<c r="${ref}"${sa}/>`;
  const inner = c.inner.replace(/<f>([^<]*)<\/f>/, (m, f) => `<f>${f}</f>`);
  const t = /\bt="(\w+)"/.exec(c.attrs)?.[1];
  return `<c r="${ref}"${sa}${t ? ` t="${t}"` : ''}>${inner}</c>`;
}

/** tpl: ملف بيان الشهر السابق (xlsx). يُرجع { buf, model } */
export function fillBayanTemplate(tpl, period, lines) {
  const cfb = CFB.read(Buffer.from(tpl), { type: 'buffer' });
  const wbXml = rd(cfb, 'xl/workbook.xml'); const rels = rd(cfb, 'xl/_rels/workbook.xml.rels');
  if (!wbXml || !rels) throw new Error('ملف البيان السابق ليس ملف Excel (xlsx)');
  const first = /<sheet\b[^>]*?r:id="([^"]+)"[^>]*\/>/.exec(wbXml);
  const target = new RegExp(`Id="${first[1]}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${first[1]}"`).exec(rels);
  const sheetPath = 'xl/' + (target[1] || target[2]).replace(/^\/?xl\//, '');
  const ssXml = rd(cfb, 'xl/sharedStrings.xml') || '';
  const sst = [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]));
  const tXml = rd(cfb, sheetPath);
  const tRows = classify(parseRows(/<sheetData>([\s\S]*?)<\/sheetData>/.exec(tXml)?.[1] || ''), sst);
  if (!tRows.some((r) => r.kind.startsWith('data:'))) throw new Error('لم أجد صفوف الموظفات في بيان الشهر السابق');

  // ترتيب الشهر السابق وعنوانه
  const order = new Map(); tRows.filter((r) => r.name).forEach((r, i) => { const n = bayanName(r.name); if (!order.has(n)) order.set(n, i); });
  const tTitleRow = tRows.find((r) => r.kind === 'title');
  const tTitle = tTitleRow ? cellVal(tTitleRow.cells.find((c) => c.col === 'B'), sst)?.text : null;
  const title = tTitle && /عن شهر\s+\S+\s+\d{4}/.test(tTitle) ? tTitle.replace(/عن شهر\s+\S+\s+\d{4}/, `عن شهر ${monthName(period)} ${yearOf(period)}`) : undefined;

  const { buf: genBuf, model } = buildBayan(period, lines, { order, title, brand: false });
  const gcfb = CFB.read(genBuf, { type: 'buffer' });
  const gRows = classify(parseRows(/<sheetData>([\s\S]*?)<\/sheetData>/.exec(rd(gcfb, 'xl/worksheets/sheet1.xml'))[1]), []);
  const gMerges = [...rd(gcfb, 'xl/worksheets/sheet1.xml').matchAll(/<mergeCell ref="([^"]+)"\/>/g)].map((m) => m[1]);

  // مصدر التنسيق لكل نوع صف في الملف السابق
  const single = new Map(); const groups = new Map();
  for (const r of tRows) {
    if (r.kind.startsWith('data:') || r.kind === 'cdata') { if (!groups.has(r.kind)) groups.set(r.kind, []); groups.get(r.kind).push(r); }
    else if (r.kind !== 'blank' && !single.has(r.kind)) single.set(r.kind, r);
  }
  const fallbackKey = (k) => k.replace(/:\d+$/, ':');
  const findSingle = (k) => single.get(k) || [...single.entries()].find(([kk]) => fallbackKey(kk) === fallbackKey(k))?.[1];
  const findGroup = (k) => groups.get(k) || [...groups.entries()].find(([kk]) => fallbackKey(kk) === fallbackKey(k))?.[1] || [...groups.values()][0];
  const tMerges = [...tXml.matchAll(/<mergeCell ref="([^"]+)"\/>/g)].map((m) => m[1]);
  const topRow = (ref) => Number(/\d+/.exec(ref)[0]);

  const out = []; const merges = [];
  const firstSec = gRows.find((r) => r.kind.startsWith('sec:'))?.r ?? 5;
  // الترويسة (قبل أول قسم) كما في الملف السابق، بعنوان الشهر
  for (const r of tRows.filter((x) => x.r < firstSec)) {
    const cells = r.cells.map((c) => {
      if (r.kind === 'title' && c.col === 'B') return `<c r="B${r.r}"${c.s != null ? ` s="${c.s}"` : ''} t="inlineStr"><is><t xml:space="preserve">${esc(title || cellVal(c, sst)?.text || '')}</t></is></c>`;
      return `<c${c.attrs}${c.inner ? `>${c.inner}</c>` : '/>'}`;
    });
    out.push(`<row r="${r.r}"${rowAttrs(r.attrs)}>${cells.join('')}</row>`);
  }
  merges.push(...tMerges.filter((m) => topRow(m) < firstSec));

  for (const g of gRows.filter((x) => x.r >= firstSec)) {
    const gcell = (col) => g.cells.find((c) => c.col === col);
    let attrs = ''; let style = {};
    if (g.kind.startsWith('data:') || g.kind === 'cdata') {
      const grp = findGroup(g.kind);
      const cols = [...new Set(grp.flatMap((r) => r.cells.map((c) => c.col)))];
      style = Object.fromEntries(cols.map((col) => [col, majority(grp.map((r) => r.cells.find((c) => c.col === col)?.s).filter((s) => s != null))]));
      attrs = majority(grp.map((r) => rowAttrs(r.attrs))) || '';
    } else if (g.kind !== 'blank') {
      const src = findSingle(g.kind);
      if (src) {
        style = Object.fromEntries(src.cells.map((c) => [c.col, c.s]));
        attrs = rowAttrs(src.attrs);
        merges.push(...tMerges.filter((m) => topRow(m) === src.r).map((m) => shiftRef(m, g.r - src.r)));
      } else merges.push(...gMerges.filter((m) => topRow(m) === g.r));
    }
    const cols = [...new Set([...g.cells.map((c) => c.col), ...Object.keys(style).filter((k) => style[k] != null)])].sort((a, b) => colNum(a) - colNum(b));
    out.push(`<row r="${g.r}"${attrs}>${cols.map((col) => genCell(`${col}${g.r}`, style[col], gcell(col))).join('')}</row>`);
  }
  const lastRow = gRows[gRows.length - 1]?.r || firstSec;
  const uniq = [...new Set(merges)];
  let xml = tXml.replace(/<sheetData>[\s\S]*?<\/sheetData>|<sheetData\/>/, `<sheetData>${out.join('')}</sheetData>`)
    .replace(/<mergeCells count="\d+">[\s\S]*?<\/mergeCells>/, uniq.length ? `<mergeCells count="${uniq.length}">${uniq.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : '')
    .replace(/<autoFilter\b[\s\S]*?<\/autoFilter>|<autoFilter\b[^>]*\/>/, '') // فلتر الشهر السابق (كان يخفي صفوفاً)
    .replace(/\sfilterMode="1"/, '')
    .replace(/<selection [^>]*\/>/, '<selection activeCell="B2" sqref="B2"/>')
    .replace(/\stopLeftCell="[^"]*"/, '')
    .replace(/(<dimension ref=")([^"]+)(")/, (m, a, v, b) => `${a}${v.replace(/\d+$/, String(lastRow))}${b}`);
  wr(cfb, sheetPath, xml);
  let wbOut = wbXml.replace(/<definedName name="_xlnm\._FilterDatabase"[^>]*>[^<]*<\/definedName>/g, '').replace(/<definedNames>\s*<\/definedNames>/, '');
  let wrels = rels; let ct = rd(cfb, '[Content_Types].xml');
  if (CFB.find(cfb, '/xl/calcChain.xml')) {
    del(cfb, 'xl/calcChain.xml');
    wrels = wrels.replace(/<Relationship\b[^>]*Target="[^"]*calcChain\.xml"[^>]*\/>/, '');
    ct = ct.replace(/<Override PartName="\/xl\/calcChain\.xml"[^>]*\/>/, '');
  }
  wbOut = /<calcPr\b/.test(wbOut) ? wbOut.replace(/<calcPr\b([^>]*?)\/?>/, (m, a) => `<calcPr${a.replace(/\sfullCalcOnLoad="\d"/, '')} fullCalcOnLoad="1"/>`) : wbOut.replace('</workbook>', '<calcPr fullCalcOnLoad="1"/></workbook>');
  wr(cfb, 'xl/workbook.xml', wbOut); wr(cfb, 'xl/_rels/workbook.xml.rels', wrels); wr(cfb, '[Content_Types].xml', ct);
  return { buf: Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true })), model };
}
