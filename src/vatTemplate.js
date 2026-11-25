// تعبئة نموذج "تقرير استرداد الضريبة" الخاص بالجمعية (ملف Excel كما هو، بكل أوراقه وتنسيقه):
// تُكتب الفواتير الضريبية في ورقة "ضريبة المشتريات"، ويُحدّث عنوان الربع، وتبقى ورقتا المبيعات والإقرار كما هما.
import XLSX from 'xlsx';
import { QUARTER_NAMES } from './invoices.js';

const CFB = XLSX.CFB;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const EXCEL_EPOCH = 25569;
const serial = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000 + EXCEL_EPOCH : null);
const colNum = (ref) => XLSX.utils.decode_col(ref.replace(/\d+$/, ''));
const r2 = (n) => Math.round(n * 100) / 100;

const read = (cfb, p) => { const e = CFB.find(cfb, '/' + p); return e ? Buffer.from(e.content).toString('utf8') : null; };
const write = (cfb, p, s) => { const e = CFB.find(cfb, '/' + p); e.content = Buffer.from(s, 'utf8'); };

/** أسماء الأوراق ← مسار ملفها داخل الـxlsx */
function sheetPaths(cfb) {
  const wb = read(cfb, 'xl/workbook.xml');
  const rels = read(cfb, 'xl/_rels/workbook.xml.rels');
  const target = new Map([...rels.matchAll(/<Relationship [^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)].map((m) => [m[1], m[2]]));
  const out = [];
  for (const m of wb.matchAll(/<sheet [^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g)) {
    out.push({ name: m[1].replace(/&amp;/g, '&').trim(), path: 'xl/' + target.get(m[2]).replace(/^\/?xl\//, '') });
  }
  return out;
}

const sharedStrings = (cfb) => {
  const s = read(cfb, 'xl/sharedStrings.xml') || '';
  return [...s.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => [...m[1].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((x) => x[1]).join(''));
};
/** نص خانة (مشتركة أو مضمنة) */
function cellText(cellXml, ss) {
  if (/t="s"/.test(cellXml)) { const v = cellXml.match(/<v>(\d+)<\/v>/); return v ? ss[Number(v[1])] || '' : ''; }
  if (/t="str"/.test(cellXml)) { const v = cellXml.match(/<v>([^<]*)<\/v>/); return v ? v[1] : ''; }
  return [...cellXml.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((x) => x[1]).join('');
}

const CELL_RE = (ref) => new RegExp(`<c r="${ref}"(?:\\s[^>]*?)?(?:/>|>[\\s\\S]*?</c>)`);
/** يضع قيمة في خانة مع الإبقاء على تنسيقها (s) */
function setCell(rowXml, ref, value, { kind = 'auto', keepFormula = false } = {}) {
  const m = rowXml.match(CELL_RE(ref));
  const style = m ? (m[0].match(/\ss="(\d+)"/) || [])[0] || '' : '';
  let cell;
  if (value === '' || value == null) cell = `<c r="${ref}"${style}/>`;
  else if (kind === 'num' || (kind === 'auto' && typeof value === 'number')) cell = `<c r="${ref}"${style}><v>${value}</v></c>`;
  else cell = `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`;
  if (keepFormula && m) return rowXml;
  if (m) return rowXml.replace(m[0], cell);
  // خانة غير موجودة: تُضاف في مكانها حسب العمود
  const cells = [...rowXml.matchAll(/<c r="([A-Z]+)\d+"(?:\s[^>]*?)?(?:\/>|>[\s\S]*?<\/c>)/g)];
  const after = cells.filter((c) => colNum(c[1]) < colNum(ref)).pop();
  if (after) return rowXml.replace(after[0], after[0] + cell);
  return rowXml.replace(/(<row [^>]*>)/, `$1${cell}`);
}

/** يحدّث القيمة المحفوظة لمعادلة (حتى تظهر صحيحة قبل إعادة الحساب) */
const setCached = (rowXml, ref, v) => rowXml.replace(CELL_RE(ref), (c) => (c.includes('<f') ? c.replace(/<v>[^<]*<\/v>/, `<v>${v}</v>`) : c));

/**
 * rows: [{ invoice_no, description, supplier_name, supplier_vat, date, total, vat }]
 * يُرجع ملف xlsx جديداً. إن زادت الفواتير عن سطور النموذج تُضاف سطور قبل سطر المجموع وتُحدّث المعادلات.
 */
export function fillVatTemplate(buf, { year, quarter, rows }) {
  const cfb = CFB.read(buf, { type: 'buffer' });
  const ss = sharedStrings(cfb);
  const sheets = sheetPaths(cfb);
  const pur = sheets.find((s) => /المشتريات/.test(s.name));
  if (!pur) throw new Error('النموذج لا يحتوي ورقة "ضريبة المشتريات"');
  const qLabel = `(الربع ${QUARTER_NAMES[quarter - 1]}) عام ${year}م`;

  // ---------- ورقة المشتريات ----------
  let xml = read(cfb, pur.path);
  const rowRe = /<row r="(\d+)"[^>]*>[\s\S]*?<\/row>|<row r="(\d+)"[^>]*\/>/g;
  let rowList = [...xml.matchAll(rowRe)].map((m) => ({ n: Number(m[1] || m[2]), xml: m[0] }));
  const head = rowList.find((r) => /مرجع الفاتورة/.test(cellText(r.xml, ss)) || [...r.xml.matchAll(/<c [^>]*>[\s\S]*?<\/c>/g)].some((c) => /مرجع الفاتورة/.test(cellText(c[0], ss))));
  const total = rowList.find((r) => /<f>SUM\(/.test(r.xml));
  if (!head || !total) throw new Error('ما لقيت سطر العناوين أو سطر المجموع في ورقة المشتريات');
  const first = head.n + 1;
  const capacity = total.n - first;
  const extra = Math.max(0, rows.length - capacity);
  const lastData = total.n - 1;

  if (extra) {
    // سطور إضافية بنفس تنسيق آخر سطر بيانات، بمعادلات صريحة
    const tmpl = rowList.find((r) => r.n === lastData) || rowList.find((r) => r.n === first);
    const added = [];
    for (let i = 1; i <= extra; i++) {
      const n = lastData + i;
      let rx = tmpl.xml.replace(new RegExp(`r="${tmpl.n}"`, 'g'), `r="${n}"`).replace(new RegExp(`([A-Z])${tmpl.n}"`, 'g'), `$1${n}"`);
      rx = rx.replace(/<c r="I\d+"([^>]*)>[\s\S]*?<\/c>/, `<c r="I${n}"$1><f>G${n}-H${n}</f><v>0</v></c>`)
        .replace(/<c r="J\d+"([^>]*)>[\s\S]*?<\/c>/, `<c r="J${n}"$1><f>IF(I${n}&lt;0,"sales return","sales")</f><v>sales</v></c>`)
        .replace(/<c r="K\d+"([^>]*)>[\s\S]*?<\/c>/, `<c r="K${n}"$1><f>I${n}*0.15</f><v>0</v></c>`);
      added.push({ n, xml: rx });
    }
    // إزاحة سطر المجموع وما بعده
    rowList = rowList.map((r) => {
      if (r.n < total.n) return r;
      const n = r.n + extra;
      let rx = r.xml.replace(new RegExp(`r="${r.n}"`, 'g'), `r="${n}"`).replace(new RegExp(`([A-Z])${r.n}"`, 'g'), `$1${n}"`);
      if (r.n === total.n) rx = rx.replace(/SUM\(([A-Z])(\d+):([A-Z])\d+\)/g, (_, a, s, b) => `SUM(${a}${s}:${b}${lastData + extra})`).replace(/IF\(K\d+/g, `IF(K${n}`);
      return { n, xml: rx };
    });
    rowList.push(...added);
    rowList.sort((a, b) => a.n - b.n);
  }

  // تعبئة السطور (سطر غير موجود في النموذج يُنشأ فارغاً)
  for (let n = first; n < first + rows.length; n++) {
    if (!rowList.some((r) => r.n === n)) rowList.push({ n, xml: `<row r="${n}"></row>` });
  }
  rowList.sort((a, b) => a.n - b.n);
  const byN = new Map(rowList.map((r) => [r.n, r]));
  rows.forEach((x, i) => {
    const n = first + i;
    const r = byN.get(n);
    if (!r) return;
    let rx = r.xml;
    const d = serial(x.date);
    rx = setCell(rx, `B${n}`, x.invoice_no || '', { kind: 'str' });
    rx = setCell(rx, `C${n}`, x.description || '', { kind: 'str' });
    rx = setCell(rx, `D${n}`, x.supplier_name || '', { kind: 'str' });
    rx = setCell(rx, `E${n}`, x.supplier_vat || '', { kind: 'str' });
    rx = setCell(rx, `F${n}`, d ?? '', { kind: 'num' });
    rx = setCell(rx, `G${n}`, r2(x.total), { kind: 'num' });
    rx = setCell(rx, `H${n}`, r2(x.vat), { kind: 'num' });
    rx = setCached(rx, `I${n}`, r2(x.total - x.vat));
    rx = setCached(rx, `K${n}`, r2((x.total - x.vat) * 0.15));
    r.xml = rx;
  });
  // عنوان الربع
  const titleRow = rowList.find((r) => r.n === 2);
  if (titleRow) {
    const c2 = titleRow.xml.match(CELL_RE('C2'));
    const t = c2 ? cellText(c2[0], ss) : '';
    titleRow.xml = setCell(titleRow.xml, 'C2', t ? t.replace(/\(الربع[^)]*\)\s*(عام)?\s*\d*\s*م?/, qLabel) : `تقرير استرداد الضريبة لـ جمعية حماية الأسرة الأهلية ${qLabel}`, { kind: 'str' });
  }
  const totalRowNo = total.n + extra;
  const sheetData = `<sheetData>${rowList.map((r) => r.xml).join('')}</sheetData>`;
  xml = xml.replace(/<sheetData>[\s\S]*<\/sheetData>|<sheetData\/>/, sheetData);
  if (extra) xml = xml.replace(/<dimension ref="([A-Z]+\d+):([A-Z]+)(\d+)"/, (m, a, b, c) => `<dimension ref="${a}:${b}${Number(c) + extra}"`);
  write(cfb, pur.path, xml);

  // ---------- عنوان ورقة المبيعات، وتاريخ الإقرار، ومرجع سطر المجموع ----------
  for (const s of sheets) {
    if (s === pur) continue;
    let sx = read(cfb, s.path);
    sx = sx.replace(/<row r="2"[^>]*>[\s\S]*?<\/row>/, (row) => {
      const c2 = row.match(CELL_RE('C2'));
      if (!c2) return row;
      const t = cellText(c2[0], ss);
      return /\(الربع/.test(t) ? setCell(row, 'C2', t.replace(/\(الربع[^)]*\)\s*(عام)?\s*\d*\s*م?/, qLabel), { kind: 'str' }) : row;
    });
    sx = sx.replace(/<row r="2"[^>]*>[\s\S]*?<\/row>/, (row) => {
      const a2 = row.match(CELL_RE('A2'));
      if (!a2) return row;
      const t = cellText(a2[0], ss);
      return /إقرار/.test(t) ? setCell(row, 'A2', t.replace(/\d{2}-\d{4}\s*$/, `${String(quarter).padStart(2, '0')}-${year}`), { kind: 'str' }) : row;
    });
    if (extra) sx = sx.replace(new RegExp(`('?${pur.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'?!\\$?[A-Z]+\\$?)${total.n}\\b`, 'g'), `$1${totalRowNo}`);
    write(cfb, s.path, sx);
  }

  // ---------- المصنف: إعادة الحساب عند الفتح، وحذف سلسلة الحساب القديمة ----------
  let wb = read(cfb, 'xl/workbook.xml');
  wb = wb.replace(/<calcPr([^>]*?)\s*\/>/, (m, a) => `<calcPr${a.replace(/\sfullCalcOnLoad="[^"]*"/, '')} fullCalcOnLoad="1"/>`);
  if (extra) wb = wb.replace(new RegExp(`(\\$[A-Z]+\\$)${total.n}(</definedName>)`, 'g'), `$1${totalRowNo}$2`);
  write(cfb, 'xl/workbook.xml', wb);
  if (CFB.find(cfb, '/xl/calcChain.xml')) {
    CFB.utils.cfb_del(cfb, '/xl/calcChain.xml');
    write(cfb, 'xl/_rels/workbook.xml.rels', read(cfb, 'xl/_rels/workbook.xml.rels').replace(/<Relationship [^>]*calcChain[^>]*\/>/, ''));
    write(cfb, '[Content_Types].xml', read(cfb, '[Content_Types].xml').replace(/<Override [^>]*calcChain[^>]*\/>/, ''));
  }
  return Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true }));
}
