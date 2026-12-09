// كاتب Excel غني بالتنسيق (بدون مكتبات خارجية): خطوط وألوان وحدود ودمج واتجاه يمين لليسار وفلتر وتجميد وتعليقات وإعداد طباعة
// الاستخدام:
//   const wb = new RichBook();
//   const sh = wb.sheet('البيان', { rtl: true, gridlines: false, cols: [2, 5, 17], freeze: 'B7', autoFilter: 'B6:J20',
//                                    landscape: true, fitWidth: true, footer: 'صفحة &P من &N', printArea: 'B2:J40', defaultFont: { name: 'Arial', sz: 11 } });
//   sh.cell('B2', 'عنوان', { font: { b: true, sz: 14, color: '1F3864' }, fill: 'DDEBF7', border: 'thin', align: { h: 'center' } });
//   sh.cell('F7', { f: 'D7*15%' }, { numFmt: '#,##0.00' });
//   sh.merge('B2:J2'); sh.height(2, 24); sh.comment('D9', 'نص التعليق');
//   const buf = wb.build();
// النمط: { font: { name, sz, b, i, u, color }, fill: 'RRGGBB', border: 'thin'|'medium'|'thick'|'double'|{ top, bottom, left, right, color },
//          numFmt: '#,##0.00', align: { h: 'center'|'right'|'left', v: 'center'|'top', wrap: true, rtl: true } }
import XLSX from 'xlsx';
import { selfReferencing } from './xlsxWriter.js';
import { brandXlsx } from './xlsxBrand.js';

const CFB = XLSX.CFB;
export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (c) => XLSX.utils.encode_col(c);
export const addr = (r, c) => `${colName(c)}${r}`; // r من 1، c من 0
export const decode = (ref) => { const d = XLSX.utils.decode_cell(ref); return { r: d.r + 1, c: d.c }; };
const argb = (c) => (c ? (String(c).length === 6 ? `FF${c}` : String(c)).toUpperCase() : null);
const BUILTIN_FMT = { General: 0, '0': 1, '0.00': 2, '#,##0': 3, '#,##0.00': 4, '0%': 9, '0.00%': 10 };

class Styles {
  constructor(defaultFont) {
    this.fonts = [this.fontXml(defaultFont || { name: 'Arial', sz: 11 })];
    this.fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
    this.borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
    this.numFmts = []; // [{ id, code }]
    this.xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
    this.cache = new Map();
    this.defaultFont = defaultFont || { name: 'Arial', sz: 11 };
  }
  fontXml(f) {
    return `<font>${f.b ? '<b/>' : ''}${f.i ? '<i/>' : ''}${f.u ? '<u/>' : ''}<sz val="${f.sz || 11}"/>${f.color ? `<color rgb="${argb(f.color)}"/>` : ''}<name val="${esc(f.name || 'Arial')}"/><family val="2"/>${f.scheme ? '' : ''}</font>`;
  }
  idx(list, xml) { let i = list.indexOf(xml); if (i < 0) { list.push(xml); i = list.length - 1; } return i; }
  borderXml(b) {
    if (!b) return this.borders[0];
    const o = typeof b === 'string' ? { top: b, bottom: b, left: b, right: b } : b;
    const side = (n) => (o[n] ? `<${n} style="${o[n]}"><color rgb="${argb(o.color || '000000')}"/></${n}>` : `<${n}/>`);
    return `<border>${side('left')}${side('right')}${side('top')}${side('bottom')}<diagonal/></border>`;
  }
  numFmtId(code) {
    if (code == null) return 0;
    if (BUILTIN_FMT[code] != null) return BUILTIN_FMT[code];
    let f = this.numFmts.find((x) => x.code === code);
    if (!f) { f = { id: 164 + this.numFmts.length, code }; this.numFmts.push(f); }
    return f.id;
  }
  /** رقم النمط في cellXfs */
  xf(st) {
    if (!st) return 0;
    const key = JSON.stringify(st);
    if (this.cache.has(key)) return this.cache.get(key);
    const fontId = st.font ? this.idx(this.fonts, this.fontXml({ ...this.defaultFont, ...st.font })) : 0;
    const fillId = st.fill ? this.idx(this.fills, `<fill><patternFill patternType="solid"><fgColor rgb="${argb(st.fill)}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
    const borderId = st.border ? this.idx(this.borders, this.borderXml(st.border)) : 0;
    const numFmtId = this.numFmtId(st.numFmt);
    const a = st.align || {};
    const align = (a.h || a.v || a.wrap || a.rtl || a.indent) ? `<alignment${a.h ? ` horizontal="${a.h}"` : ''}${a.v ? ` vertical="${a.v}"` : ''}${a.wrap ? ' wrapText="1"' : ''}${a.rtl ? ' readingOrder="2"' : ''}${a.indent ? ` indent="${a.indent}"` : ''}/>` : '';
    const xml = `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${numFmtId ? ' applyNumberFormat="1"' : ''}${fontId ? ' applyFont="1"' : ''}${fillId ? ' applyFill="1"' : ''}${borderId ? ' applyBorder="1"' : ''}${align ? ' applyAlignment="1"' : ''}>${align}</xf>`;
    this.xfs.push(xml);
    const i = this.xfs.length - 1;
    this.cache.set(key, i);
    return i;
  }
  xml() {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
${this.numFmts.length ? `<numFmts count="${this.numFmts.length}">${this.numFmts.map((f) => `<numFmt numFmtId="${f.id}" formatCode="${esc(f.code)}"/>`).join('')}</numFmts>` : ''}
<fonts count="${this.fonts.length}">${this.fonts.join('')}</fonts>
<fills count="${this.fills.length}">${this.fills.join('')}</fills>
<borders count="${this.borders.length}">${this.borders.join('')}</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${this.xfs.length}">${this.xfs.join('')}</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
  }
}

class RichSheet {
  constructor(book, name, opt = {}) {
    this.book = book; this.name = name; this.opt = opt;
    this.rows = new Map(); this.merges = []; this.comments = []; this.heights = new Map();
  }
  /** خلية: value نص/رقم/null، أو { f: 'معادلة بدون =', v: قيمة محسوبة اختيارية }. ref مثل 'B2' أو [r, c] */
  cell(ref, value, style) {
    const { r, c } = Array.isArray(ref) ? { r: ref[0], c: ref[1] } : decode(ref);
    if (!this.rows.has(r)) this.rows.set(r, new Map());
    this.rows.get(r).set(c, { value, s: this.book.styles.xf(style) });
    return this;
  }
  /** يكتب نفس النمط على نطاق (مفيد لحدود الخلايا المدموجة) */
  style(range, style) {
    const [a, b] = range.split(':'); const p = decode(a); const q = decode(b || a);
    for (let r = p.r; r <= q.r; r++) for (let c = p.c; c <= q.c; c++) {
      const ex = this.rows.get(r)?.get(c);
      this.cell([r, c], ex ? ex.value : null, style);
    }
    return this;
  }
  merge(range, value, style) {
    this.merges.push(range);
    if (style) this.style(range, style);
    if (value !== undefined) this.cell(range.split(':')[0], value, style);
    return this;
  }
  height(r, h) { this.heights.set(r, h); return this; }
  comment(ref, text, author = 'النظام') { this.comments.push({ ref, text, author }); return this; }
  lastRow() { return Math.max(0, ...this.rows.keys()); }

  xml(sheetIndex) {
    const o = this.opt;
    const rows = [...new Set([...this.rows.keys(), ...this.heights.keys()])].sort((a, b) => a - b).map((r) => {
      const cells = [...(this.rows.get(r) || new Map()).entries()].sort((a, b) => a[0] - b[0]).map(([c, x]) => {
        const ref = addr(r, c); const s = x.s ? ` s="${x.s}"` : ''; let v = x.value;
        if (v && typeof v === 'object' && v.f != null && selfReferencing(ref, String(v.f).replace(/^=/, ''))) v = { ...v, f: null, v: Number(v.v) || 0 };
        if (v && typeof v === 'object' && v.f != null) return `<c r="${ref}"${s}${typeof v.v === 'string' ? ' t="str"' : ''}><f>${esc(String(v.f).replace(/^=/, ''))}</f>${v.v != null ? `<v>${esc(v.v)}</v>` : ''}</c>`;
        if (v == null || v === '') return `<c r="${ref}"${s}/>`;
        if (typeof v === 'number') return Number.isFinite(v) ? `<c r="${ref}"${s}><v>${v}</v></c>` : `<c r="${ref}"${s}/>`;
        return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
      }).join('');
      const h = this.heights.get(r);
      return `<row r="${r}"${h ? ` ht="${h}" customHeight="1"` : ''}>${cells}</row>`;
    }).join('');
    const cols = (o.cols || []).map((w, i) => (w ? `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>` : '')).join('');
    let pane = '';
    if (o.freeze) {
      const f = decode(o.freeze);
      const ySplit = f.r - 1; const xSplit = f.c;
      pane = `<pane${xSplit ? ` xSplit="${xSplit}"` : ''}${ySplit ? ` ySplit="${ySplit}"` : ''} topLeftCell="${o.freeze}" activePane="${xSplit && ySplit ? 'bottomRight' : ySplit ? 'bottomLeft' : 'topRight'}" state="frozen"/>`;
    }
    const view = `<sheetViews><sheetView${o.rtl !== false ? ' rightToLeft="1"' : ''}${o.gridlines === false ? ' showGridLines="0"' : ''}${sheetIndex === 0 ? ' tabSelected="1"' : ''} workbookViewId="0">${pane}</sheetView></sheetViews>`;
    const fit = o.fitWidth ? '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' : '';
    const setup = `<pageSetup paperSize="9" orientation="${o.landscape ? 'landscape' : 'portrait'}"${o.fitWidth ? ' fitToWidth="1" fitToHeight="0"' : ''}/>`;
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
${fit}${view}<sheetFormatPr defaultRowHeight="15"/>${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${rows}</sheetData>
${o.autoFilter ? `<autoFilter ref="${o.autoFilter}"/>` : ''}${this.merges.length ? `<mergeCells count="${this.merges.length}">${this.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : ''}
<printOptions horizontalCentered="${o.center ? 1 : 0}"/><pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>${setup}${o.footer ? `<headerFooter><oddFooter>${esc(`&C${o.footer}`)}</oddFooter></headerFooter>` : ''}${this.comments.length ? `<legacyDrawing r:id="rIdVml"/>` : ''}
</worksheet>`;
  }
  commentsXml() {
    const authors = [...new Set(this.comments.map((c) => c.author))];
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors>${authors.map((a) => `<author>${esc(a)}</author>`).join('')}</authors><commentList>${
  this.comments.map((c) => `<comment ref="${c.ref}" authorId="${authors.indexOf(c.author)}"><text><r><rPr><sz val="9"/><rFont val="Tahoma"/></rPr><t xml:space="preserve">${esc(c.text)}</t></r></text></comment>`).join('')}</commentList></comments>`;
  }
  vmlXml() {
    const shapes = this.comments.map((c, i) => {
      const { r, c: col } = decode(c.ref);
      return `<v:shape id="_x0000_s${1025 + i}" type="#_x0000_t202" style="position:absolute;margin-left:59.25pt;margin-top:1.5pt;width:180pt;height:60pt;z-index:${i + 1};visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto"><v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path o:connecttype="none"/><v:textbox style="mso-direction-alt:auto"><div style="text-align:right"></div></v:textbox><x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:AutoFill>False</x:AutoFill><x:Row>${r - 1}</x:Row><x:Column>${col}</x:Column></x:ClientData></v:shape>`;
    }).join('');
    return `<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="1"/></o:shapelayout><v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>${shapes}</xml>`;
  }
}

export class RichBook {
  constructor({ defaultFont } = {}) { this.styles = new Styles(defaultFont); this.sheets = []; }
  sheet(name, opt) { const s = new RichSheet(this, name, opt); this.sheets.push(s); return s; }
  build({ brand = true } = {}) {
    const cfb = CFB.utils.cfb_new();
    const add = (p, s) => CFB.utils.cfb_add(cfb, p, Buffer.from(s, 'utf8'));
    const safeName = (n, i) => (String(n).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || `ورقة ${i + 1}`);
    const sh = this.sheets;
    const hasComments = sh.some((s) => s.comments.length);
    add('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${hasComments ? '<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>' : ''}<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${
  sh.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>${s.comments.length ? `<Override PartName="/xl/comments${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>` : ''}`).join('')}</Types>`);
    add('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    const defined = [];
    sh.forEach((s, i) => {
      if (s.opt.printArea) defined.push(`<definedName name="_xlnm.Print_Area" localSheetId="${i}">'${esc(safeName(s.name, i))}'!${s.opt.printArea.replace(/([A-Z]+)(\d+)/g, '$$$1$$$2')}</definedName>`);
      if (s.opt.autoFilter) defined.push(`<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${esc(safeName(s.name, i))}'!${s.opt.autoFilter.replace(/([A-Z]+)(\d+)/g, '$$$1$$$2')}</definedName>`);
    });
    add('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView rightToLeft="1"/></bookViews><sheets>${
  sh.map((s, i) => `<sheet name="${esc(safeName(s.name, i))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>${defined.length ? `<definedNames>${defined.join('')}</definedNames>` : ''}<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`);
    add('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sh.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sh.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
    sh.forEach((s, i) => {
      add(`xl/worksheets/sheet${i + 1}.xml`, s.xml(i));
      if (s.comments.length) {
        add(`xl/comments${i + 1}.xml`, s.commentsXml());
        add(`xl/drawings/vmlDrawing${i + 1}.vml`, s.vmlXml());
        add(`xl/worksheets/_rels/sheet${i + 1}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdVml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" Target="../drawings/vmlDrawing${i + 1}.vml"/><Relationship Id="rIdCm" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments${i + 1}.xml"/></Relationships>`);
      }
    });
    add('xl/styles.xml', this.styles.xml());
    const out = Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true }));
    return brand ? brandXlsx(out) : out; // قالب الجمعية
  }
}
