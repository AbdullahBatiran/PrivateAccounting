// قالب الجمعية في ملفات Excel التي يصدّرها النظام: الشعار الملوّن أعلى كل ورقة، وشريط بلوني الجمعية،
// وسطر بيانات التواصل أسفلها. يعمل على ملف xlsx جاهز: يُنزل محتوى كل ورقة صفوفاً ليترك مكاناً للشعار،
// ويحدّث كل المراجع (الصيغ، الدمج، التجميد، الفلتر، نطاق الطباعة، التعليقات) بنفس المقدار فتبقى صحيحة
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import XLSX from 'xlsx';

const CFB = XLSX.CFB;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BRAND = {
  name: 'جمعية حماية الأسرة الخيرية',
  purple: '8B2C94',
  green: '7AB648',
  contact: 'ص.ب 42585، جدة 21551  |  هاتف 920012136  |  info@himayah-jd.org  |  himayah-jd.org',
};
let logoBuf = null;
export const brandLogo = () => (logoBuf ||= fs.readFileSync(path.join(ROOT, 'public', 'img', 'po-logo.png')));

const ROWS = 5; // صفوف الترويسة: 4 للشعار + شريط ملوّن
const LOGO_W = 170; const LOGO_H = 85; // بالبكسل (نسبة الشعار 2:1)
const EMU = 9525;
const MARK = 'brand-logo.png';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** يزيد أرقام الصفوف في مراجع الخلايا داخل نص (صيغة أو نطاق) — ولا يلمس النصوص بين علامتي تنصيص */
export function shiftRefs(text, k) {
  return String(text).split(/("(?:[^"]|"")*")/).map((part, i) => (i % 2 ? part
    : part.replace(/(?<![A-Za-z0-9_.$])(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\d(A-Za-z_])/g, (m, d1, col, d2, row) => `${d1}${col}${d2}${Number(row) + k}`))).join('');
}
// نطاق صفوف كاملة مثل 1:3 (عناوين الطباعة)
const shiftRowRange = (s, k) => String(s).replace(/(?<![A-Z$\d])(\$?)(\d+):(\$?)(\d+)(?![\d])/g, (m, a, r1, b, r2) => `${a}${Number(r1) + k}:${b}${Number(r2) + k}`);

const attrShift = (xml, tag, attr, k) => xml.replace(new RegExp(`(<${tag}\\b[^>]*?\\s${attr}=")([^"]*)(")`, 'g'), (m, a, v, b) => a + shiftRefs(v, k) + b);
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function readPart(cfb, p) { const e = CFB.find(cfb, '/' + p.replace(/^\//, '')); return e ? Buffer.from(e.content).toString('utf8') : null; }
function writePart(cfb, p, s) {
  const e = CFB.find(cfb, '/' + p.replace(/^\//, ''));
  const buf = Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8');
  if (e) e.content = buf; else CFB.utils.cfb_add(cfb, p.replace(/^\//, ''), buf);
}
const resolve = (base, target) => (target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(base), target)));

/** أنماط الترويسة في styles.xml: شريط بنفسجي، وشريط أخضر، وسطر التواصل */
function addStyles(cfb) {
  let st = readPart(cfb, 'xl/styles.xml');
  /** يضيف عنصراً إلى قائمة (fonts/fills/cellXfs) ويعيد رقمه */
  const append = (tag, child, xml) => {
    const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`);
    const m = st.match(re);
    if (!m) throw new Error(`styles.xml بلا ${tag}`);
    const inner = m[2] || '';
    const n = (inner.match(new RegExp(`<${child}\\b`, 'g')) || []).length;
    const attrs = m[1].replace(/\s*count="\d+"/, '');
    st = st.replace(re, () => `<${tag}${attrs} count="${n + 1}">${inner}${xml}</${tag}>`);
    return n;
  };
  const fontId = append('fonts', 'font', '<font><sz val="9"/><color rgb="FF5B5B5B"/><name val="Arial"/><family val="2"/></font>');
  const purple = append('fills', 'fill', `<fill><patternFill patternType="solid"><fgColor rgb="FF${BRAND.purple}"/><bgColor indexed="64"/></patternFill></fill>`);
  const green = append('fills', 'fill', `<fill><patternFill patternType="solid"><fgColor rgb="FF${BRAND.green}"/><bgColor indexed="64"/></patternFill></fill>`);
  const xf = (x) => append('cellXfs', 'xf', x);
  const sPurple = xf(`<xf numFmtId="0" fontId="0" fillId="${purple}" borderId="0" xfId="0" applyFill="1"/>`);
  const sGreen = xf(`<xf numFmtId="0" fontId="0" fillId="${green}" borderId="0" xfId="0" applyFill="1"/>`);
  const sFoot = xf(`<xf numFmtId="0" fontId="${fontId}" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1" readingOrder="2"/></xf>`);
  writePart(cfb, 'xl/styles.xml', st);
  return { sPurple, sGreen, sFoot };
}

/** يضيف قالب الجمعية إلى ملف xlsx ويعيد الملف الجديد */
export function brandXlsx(input) {
  if (process.env.XLSX_BRAND === '0') return Buffer.from(input); // الاختبارات التي تفحص أماكن الخلايا
  const cfb = CFB.read(Buffer.from(input), { type: 'buffer' });
  if (readPart(cfb, `xl/media/${MARK}`)) return Buffer.from(input); // سبق تطبيق القالب
  const wbXml = readPart(cfb, 'xl/workbook.xml');
  const wbRels = readPart(cfb, 'xl/_rels/workbook.xml.rels') || '';
  const relTarget = (rels, id) => (rels.match(new RegExp(`<Relationship\\b[^>]*Id="${id}"[^>]*>`)) || [''])[0].match(/Target="([^"]+)"/)?.[1];
  const sheets = [...wbXml.matchAll(/<sheet\b[^>]*?r:id="([^"]+)"[^>]*>/g)].map((m) => resolve('xl/workbook.xml', relTarget(wbRels, m[1])));
  if (!sheets.length) return Buffer.from(input);
  const st = addStyles(cfb);
  const K = ROWS;
  let types = readPart(cfb, '[Content_Types].xml');
  if (!/Extension="png"/i.test(types)) types = types.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>');
  writePart(cfb, `xl/media/${MARK}`, brandLogo());
  const lastRows = [];

  sheets.forEach((sp, i) => {
    let x = readPart(cfb, sp);
    // ١) إنزال المحتوى K صفاً وتحديث كل المراجع
    x = x.replace(/<row\b([^>]*?)\sr="(\d+)"/g, (m, a, r) => `<row${a} r="${Number(r) + K}"`);
    x = x.replace(/<row\b[^>]*\sspans="[^"]*"/g, (m) => m.replace(/\sspans="[^"]*"/, ''));
    x = x.replace(/<c\b([^>]*?)\sr="([A-Z]+)(\d+)"/g, (m, a, c, r) => `<c${a} r="${c}${Number(r) + K}"`);
    x = x.replace(/(<f\b[^>]*?(?<!\/)>)([\s\S]*?)(<\/f>)/g, (m, a, f, b) => a + esc(shiftRefs(unesc(f), K)).replace(/&quot;/g, '"') + b);
    for (const [tag, attr] of [['f', 'ref'], ['mergeCell', 'ref'], ['dimension', 'ref'], ['pane', 'topLeftCell'], ['selection', 'activeCell'], ['selection', 'sqref'],
      ['autoFilter', 'ref'], ['conditionalFormatting', 'sqref'], ['dataValidation', 'sqref'], ['hyperlink', 'ref'], ['sheetView', 'topLeftCell'], ['protectedRange', 'sqref']]) x = attrShift(x, tag, attr, K);
    x = x.replace(/(<pane\b[^>]*\sySplit=")(\d+(?:\.\d+)?)(")/, (m, a, v, b) => a + (Number(v) + K) + b);
    // آخر صف مستخدم (بعد الإزاحة) وعدد الأعمدة
    const rowNums = [...x.matchAll(/<row\b[^>]*\sr="(\d+)"/g)].map((m) => Number(m[1]));
    const last = rowNums.length ? Math.max(...rowNums) : K;
    const colsUsed = [...x.matchAll(/<c\b[^>]*\sr="([A-Z]+)\d+"/g)].map((m) => XLSX.utils.decode_col(m[1]));
    const merged = [...x.matchAll(/<mergeCell\b[^>]*ref="[A-Z]+\d+:([A-Z]+)\d+"/g)].map((m) => XLSX.utils.decode_col(m[1]));
    const maxCol = Math.max(5, ...colsUsed, ...merged);
    const L = XLSX.utils.encode_col(maxCol);
    // ٢) صفوف الترويسة: مساحة الشعار ثم شريط بنفسجي وأخضر
    const head = [1, 2, 3, 4].map((r) => `<row r="${r}" ht="17" customHeight="1"/>`).join('')
      + `<row r="${K}" ht="5" customHeight="1">${Array.from({ length: maxCol + 1 }, (_, c) => `<c r="${XLSX.utils.encode_col(c)}${K}" s="${c <= maxCol * 0.7 ? st.sPurple : st.sGreen}"/>`).join('')}</row>`;
    // ٣) سطر التواصل أسفل الورقة
    const fr = last + 2;
    const foot = `<row r="${fr - 1}" ht="5" customHeight="1">${Array.from({ length: maxCol + 1 }, (_, c) => `<c r="${XLSX.utils.encode_col(c)}${fr - 1}" s="${c <= maxCol * 0.7 ? st.sPurple : st.sGreen}"/>`).join('')}</row>`
      + `<row r="${fr}" ht="30" customHeight="1"><c r="A${fr}" s="${st.sFoot}" t="inlineStr"><is><t xml:space="preserve">${esc(`${BRAND.name}  —  ${BRAND.contact}`)}</t></is></c></row>`;
    lastRows.push({ sp, fr, L });
    if (/<sheetData\s*\/>/.test(x)) x = x.replace(/<sheetData\s*\/>/, `<sheetData>${head}${foot}</sheetData>`);
    else x = x.replace(/<sheetData>/, `<sheetData>${head}`).replace('</sheetData>', `${foot}</sheetData>`);
    // دمج سطر التواصل على عرض الجدول
    const mc = `<mergeCell ref="A${fr}:${L}${fr}"/>`;
    if (/<mergeCells\b/.test(x)) x = x.replace(/<mergeCells\b[^>]*count="(\d+)"[^>]*>/, (m, n) => m.replace(`count="${n}"`, `count="${Number(n) + 1}"`)).replace('</mergeCells>', `${mc}</mergeCells>`);
    else {
      // mergeCells تأتي قبل هذه العناصر حسب ترتيب ملف Excel
      const after = x.match(/<(phoneticPr|conditionalFormatting|dataValidations|hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|legacyDrawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/);
      x = after ? x.replace(after[0], `<mergeCells count="1">${mc}</mergeCells>${after[0]}`) : x.replace('</worksheet>', `<mergeCells count="1">${mc}</mergeCells></worksheet>`);
    }
    x = x.replace(/<dimension\b[^>]*\/>/, `<dimension ref="A1:${L}${fr}"/>`);
    // ٤) الشعار: رسم مثبت أعلى الورقة (العمود A يظهر يميناً في الأوراق العربية)
    const n = i + 1;
    const drawing = `xl/drawings/brandDrawing${n}.xml`;
    writePart(cfb, drawing, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>${4 * EMU}</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>${2 * EMU}</xdr:rowOff></xdr:from><xdr:ext cx="${LOGO_W * EMU}" cy="${LOGO_H * EMU}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${1000 + n}" name="${esc(BRAND.name)}" descr="${esc(BRAND.name)}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdLogo"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${LOGO_W * EMU}" cy="${LOGO_H * EMU}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>`);
    writePart(cfb, `xl/drawings/_rels/brandDrawing${n}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${MARK}"/></Relationships>`);
    types = types.replace('</Types>', `<Override PartName="/${drawing}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>`);
    const relsPath = `${path.posix.dirname(sp)}/_rels/${path.posix.basename(sp)}.rels`;
    const rel = `<Relationship Id="rIdBrand" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/brandDrawing${n}.xml"/>`;
    const rels = readPart(cfb, relsPath);
    writePart(cfb, relsPath, rels ? rels.replace('</Relationships>', `${rel}</Relationships>`) : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel}</Relationships>`);
    if (!/xmlns:r=/.test(x.slice(0, 600))) x = x.replace(/<worksheet\b/, '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"');
    if (/<drawing\b/.test(x)) { /* ورقة فيها رسم سابق: نكتفي بالترويسة الملونة */ } else {
      const before = x.match(/<(legacyDrawing|legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/);
      x = before ? x.replace(before[0], `<drawing r:id="rIdBrand"/>${before[0]}`) : x.replace('</worksheet>', '<drawing r:id="rIdBrand"/></worksheet>');
    }
    // ٥) التعليقات تُزاح مع خلاياها
    const cm = (rels || '').match(/Target="([^"]*comments[^"]*)"/); if (cm) { const p = resolve(sp, cm[1]); const c = readPart(cfb, p); if (c) writePart(cfb, p, attrShift(c, 'comment', 'ref', K)); }
    const vm = (rels || '').match(/Target="([^"]*vmlDrawing[^"]*)"/); if (vm) { const p = resolve(sp, vm[1]); const v = readPart(cfb, p); if (v) writePart(cfb, p, v.replace(/<x:Row>(\d+)<\/x:Row>/g, (m, r) => `<x:Row>${Number(r) + K}</x:Row>`)); }
    writePart(cfb, sp, x);
  });

  // اسم الجمعية الصحيح في النصوص: «الخيرية» بدل «الأهلية»
  const fixName = (s) => s.replace(/حماية ال[أا]سرة ال[أا]هلي[ةه]/g, 'حماية الأسرة الخيرية');
  for (const p of ['xl/sharedStrings.xml', ...sheets]) { const s = readPart(cfb, p); if (s && /ال[أا]هلي/.test(s)) writePart(cfb, p, fixName(s)); }

  // ٦) الأسماء المعرّفة (نطاق الطباعة وعناوين الطباعة): تُزاح، ونطاق الطباعة يشمل الترويسة وسطر التواصل
  let wb = wbXml.replace(/(<definedName\b[^>]*>)([\s\S]*?)(<\/definedName>)/g, (m, a, v, b) => {
    const val = unesc(v);
    const isArea = /_xlnm\.Print_Area/.test(a);
    const isTitles = /_xlnm\.Print_Titles/.test(a);
    let out = isTitles ? shiftRowRange(shiftRefs(val, K), K) : shiftRefs(val, K);
    if (isArea) {
      const idx = Number((a.match(/localSheetId="(\d+)"/) || [])[1]);
      const lr = lastRows[idx];
      if (lr) out = out.replace(/!\$?([A-Z]+)\$?\d+:\$?([A-Z]+)\$?\d+/, (mm, c1, c2) => `!$${c1}$1:$${c2}$${lr.fr}`); // نفس الأعمدة
    }
    return a + esc(out).replace(/&quot;/g, '"') + b;
  });
  writePart(cfb, 'xl/workbook.xml', wb);
  writePart(cfb, '[Content_Types].xml', types);
  return Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true }));
}
