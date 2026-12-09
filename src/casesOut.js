// ملفات تقارير الحالات: تقرير Excel لكل دار، وفاتورة جميع المدن، ومستخلصات Word من نماذج المناطق
import XLSX from 'xlsx';
import { serialFromDay, fmtDay, monthBounds, DARS } from './cases.js';
import { S, buildXlsx, newSheet, esc } from './xlsxWriter.js';
import { brandDocx } from './docxBrand.js';

const CFB = XLSX.CFB;

/**
 * ورقة دار بنفس شكل "تقرير بيان حالات": العنوان، ثم الرقم/الاسم/الدخول/الخروج/البلاغ/الأيام/الفئة،
 * ثم الإجمالي وأيام البالغين والأطفال (معادلات يحسبها Excel). الحالة بلا عمر تُظلل بالأصفر.
 */
export function darSheet(d, period, sheetName = d.dar) {
  const { name: month, y, end } = monthBounds(period);
  const sh = newSheet(sheetName, [2, 6, 30, 14, 14, 20, 10, 10]);
  const [B, C, D, E, F, G, H] = [1, 2, 3, 4, 5, 6, 7];
  sh.set(2, B, { v: `تقرير شهر ${month} (دار ${d.dar}) عام ${y} م`, s: S.title }, 22);
  for (let c = C; c <= H; c++) sh.set(2, c, { s: S.title });
  sh.merges.push('B2:H3');
  ['الرقم', 'الاسم', 'تاريخ الدخول', 'تاريخ الخروج', 'ارقام البلاغات', 'عدد الايام', 'الفئة']
    .forEach((t, i) => sh.set(5, B + i, { v: t, s: S.head }, 25));
  let r = 6;
  d.lines.forEach((l, i) => {
    const y8 = l.yellow;
    sh.set(r, B, { v: i + 1, s: y8 ? S.cellY : S.cell }, 25);
    sh.set(r, C, { v: l.name, s: y8 ? S.nameY : S.name });
    sh.set(r, D, { v: serialFromDay(l.in), s: y8 ? S.dateY : S.date });
    sh.set(r, E, l.out != null ? { v: serialFromDay(l.out), s: y8 ? S.dateY : S.date } : { v: '-', s: y8 ? S.cellY : S.cell });
    sh.set(r, F, { v: l.reportNo, s: y8 ? S.cellY : S.cell });
    sh.set(r, G, { f: `IF(E${r}="-",EOMONTH(D${r},0)-D${r}+1,E${r}-D${r}+1)`, v: l.days, s: y8 ? S.cellY : S.cell });
    sh.set(r, H, { v: l.child ? 'طفل' : 'بالغ', s: y8 ? S.cellY : S.cell });
    r++;
  });
  if (!d.lines.length) {
    for (let c = B; c <= H; c++) sh.set(r, c, { s: S.cell }, 25);
    sh.set(r, C, { v: `لا توجد ولا حالة في شهر ${month}`, s: S.cell });
    r++;
  }
  const last = r - 1;
  sh.set(r, B, { v: 'الإجمالي', s: S.total }, 25);
  for (let c = C; c <= H; c++) sh.set(r, c, { s: S.total });
  sh.merges.push(`B${r}:F${r}`);
  sh.set(r, G, { f: `SUM(G6:G${last})`, v: d.adult + d.child, s: S.total });
  r += 3;
  sh.set(r, C, { v: 'عدد أيام البالغين:', s: S.label }, 22);
  sh.set(r, D, { f: `SUMIF(H6:H${last},"بالغ",G6:G${last})`, v: d.adult, s: S.value });
  sh.set(r + 1, C, { v: 'عدد أيام الأطفال:', s: S.label }, 22);
  sh.set(r + 1, D, { f: `SUMIF(H6:H${last},"طفل",G6:G${last})`, v: d.child, s: S.value });
  if (d.yellow) sh.set(r + 3, C, { v: `المظلل بالأصفر: حالات بدون عمر في الشيت، حُددت فئتها من الحالة الاجتماعية. راجعيها.`, s: S.note });
  void end;
  return sh;
}

/** تقرير بيان حالات دار واحدة (ملف مستقل) */
export const darReportXlsx = (d, period) => buildXlsx([darSheet(d, period)]);

/** فاتورة جميع المدن: ورقة لكل دار ثم ورقة الإجماليات */
export function invoiceXlsx(report) {
  const { name: month, y } = monthBounds(report.period);
  const sheets = report.dars.map((d) => darSheet(d, report.period));
  const sh = newSheet('الإجماليات', [2, 16, 14, 14, 14]);
  sh.set(2, 1, { v: `إجماليات شهر ${month} ${y}`, s: S.title }, 22);
  for (let c = 2; c <= 4; c++) sh.set(2, c, { s: S.title });
  sh.merges.push('B2:E3');
  ['الدار', 'أيام البالغين', 'أيام الأطفال', 'الإجمالي'].forEach((t, i) => sh.set(5, 1 + i, { v: t, s: S.head }, 25));
  let r = 6;
  report.dars.forEach((d, i) => {
    const sheet = `'${sheets[i].name.replace(/'/g, "''")}'`;
    const lastLine = 5 + Math.max(d.lines.length, 1);
    sh.set(r, 1, { v: d.dar, s: S.name }, 22);
    sh.set(r, 2, { f: `SUMIF(${sheet}!H6:H${lastLine},"بالغ",${sheet}!G6:G${lastLine})`, v: d.adult, s: S.cell });
    sh.set(r, 3, { f: `SUMIF(${sheet}!H6:H${lastLine},"طفل",${sheet}!G6:G${lastLine})`, v: d.child, s: S.cell });
    sh.set(r, 4, { f: `B${r}+C${r}`, v: d.adult + d.child, s: S.cell });
    r++;
  });
  const ad = report.dars.reduce((s, d) => s + d.adult, 0); const ch = report.dars.reduce((s, d) => s + d.child, 0);
  sh.set(r, 1, { v: 'الإجمالي', s: S.total }, 25);
  sh.set(r, 2, { f: `SUM(B6:B${r - 1})`, v: ad, s: S.total });
  sh.set(r, 3, { f: `SUM(C6:C${r - 1})`, v: ch, s: S.total });
  sh.set(r, 4, { f: `SUM(D6:D${r - 1})`, v: ad + ch, s: S.total });
  return buildXlsx([...sheets, sh]);
}
void DARS;

// ======================= مستخلصات Word من النماذج =======================
const tText = (x) => [...x.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join('')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim();
const TC_RE = /<w:tc(?:\s[^>]*)?>[\s\S]*?<\/w:tc>/g;
const TR_RE = /<w:tr(?:\s[^>]*)?>[\s\S]*?<\/w:tr>/g;

/** يضع نصاً في خلية جدول مع الإبقاء على تنسيق أول نص فيها */
function setCellText(tc, value) {
  const v = esc(value);
  let first = true;
  // كل الفقرات: أول نص يأخذ القيمة، وبقية النصوص تُفرغ
  let out = tc.replace(/<w:r(?:\s[^>]*)?>(?:(?!<\/w:r>)[\s\S])*?<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g, (run) => {
    if (!first) return '';
    first = false;
    let done = false;
    return run.replace(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/g, () => {
      if (done) return '';
      done = true;
      return `<w:t xml:space="preserve">${v}</w:t>`;
    });
  });
  if (first) {
    // خلية بدون نص: يضاف نص بتنسيق علامة الفقرة
    const rPr = (out.match(/<w:pPr>[\s\S]*?(<w:rPr>[\s\S]*?<\/w:rPr>)[\s\S]*?<\/w:pPr>/) || [])[1] || '';
    out = out.replace(/<\/w:p>/, `<w:r>${rPr}<w:t xml:space="preserve">${v}</w:t></w:r></w:p>`);
  }
  return out;
}

const LABELS = ['رقم التقرير', 'تاريخ التقرير', 'من', 'الى', 'إلى', 'التاريخ', 'التوقيع', 'المنطقة', 'المشغل', 'المشروع', 'الفترة'];

/** يملأ صفوف الجدول: قيمة الخلية التي تلي العنوان (أول خلية غير فارغة بعده، أو التي بعده مباشرة) */
function fillRows(xml, rules) {
  const hits = new Set();
  const outXml = xml.replace(TR_RE, (tr) => {
    if (/<w:tbl[ >]/.test(tr)) return tr; // جدول داخل صف: يُترك كما هو
    const tcs = tr.match(TC_RE) || [];
    const texts = tcs.map(tText);
    const edits = new Map();
    for (const rule of rules) {
      if (rule.row && !texts.some((t) => rule.row.test(t))) continue;
      if (rule.lastCell) { edits.set(tcs.length - 1, rule.value); hits.add(rule.id); continue; }
      const i = texts.findIndex((t) => (rule.afterRe ? rule.afterRe.test(t) : t === rule.after));
      if (i < 0) continue;
      let j = i + 1;
      for (let k = i + 1; k < texts.length; k++) {
        if (texts[k]) { if (!LABELS.includes(texts[k])) j = k; break; }
      }
      if (j < tcs.length) { edits.set(j, rule.value); hits.add(rule.id); }
    }
    if (!edits.size) return tr;
    let n = -1;
    return tr.replace(TC_RE, (tc) => { n++; return edits.has(n) ? setCellText(tc, edits.get(n)) : tc; });
  });
  return { xml: outXml, hits };
}

/** يقرأ من نموذج المستخلص: رقم التقرير والفترة (شهر "من") */
export function readExtractTemplate(buf) {
  const cfb = CFB.read(buf, { type: 'buffer' });
  const doc = CFB.find(cfb, '/word/document.xml');
  if (!doc) throw new Error('الملف ليس مستند Word (docx)');
  const xml = Buffer.from(doc.content).toString('utf8');
  let reportNo = null; let from = null; let region = '';
  for (const tr of xml.match(TR_RE) || []) {
    const texts = (tr.match(TC_RE) || []).map(tText);
    const after = (label) => { const i = texts.indexOf(label); return i < 0 ? null : texts.slice(i + 1).find(Boolean) || null; };
    if (texts.includes('رقم التقرير')) reportNo = Number(after('رقم التقرير')) || null;
    if (texts.includes('الفترة') && texts.includes('من')) from = after('من');
    if (texts.includes('المنطقة') && !region) region = after('المنطقة') || '';
  }
  const m = from && from.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return { reportNo, period: m ? `${m[3]}-${String(m[2]).padStart(2, '0')}` : null, region };
}

/** يملأ مستخلص منطقة: رقم التقرير وتاريخه، والفترة، وأيام البالغين والأطفال، وتاريخ الاعتمادات */
/**
 * يملأ مستخلص منطقة. reportDate (YYYY-MM-DD) اختياري: الافتراضي أول الشهر التالي.
 * ind1/ind2: خانتا المؤشرات (بقاء الحالات أكثر من أسبوعين، تأخر المتعاقد)، و note: ملاحظات تُطبع آخر المستخلص.
 */
/** صف الاعتمادات (مدير المشروع / رئيس الفريق): تُزال صور التوقيع المنقولة من النموذج، فيخرج المستخلص غير موقّع */
const SIGN_ROW = /^(مدير المشروع|رئيس الفريق)/;
function stripSignatures(xml) {
  return xml.replace(TR_RE, (tr) => {
    if (/<w:tbl[ >]/.test(tr) || !(tr.match(TC_RE) || []).map(tText).some((t) => SIGN_ROW.test(t))) return tr;
    return tr
      .replace(/<mc:AlternateContent>[\s\S]*?<\/mc:AlternateContent>/g, (m) => (/<w:drawing|<w:pict|<v:/.test(m) ? '' : m))
      .replace(/<w:drawing>[\s\S]*?<\/w:drawing>/g, '')
      .replace(/<w:pict(?:\s[^>]*)?>[\s\S]*?<\/w:pict>/g, '')
      .replace(/<w:object(?:\s[^>]*)?>[\s\S]*?<\/w:object>/g, '');
  });
}

/** قيم مستخلص Word (موقّع): أيام البالغين والأطفال والمؤشرين. القيمة الفارغة null */
export function readExtractValues(buf) {
  const doc = CFB.find(CFB.read(buf, { type: 'buffer' }), '/word/document.xml');
  if (!doc) throw new Error('الملف ليس مستند Word (docx)');
  const xml = Buffer.from(doc.content).toString('utf8');
  const out = { adult: null, child: null, ind1: null, ind2: null };
  const val = (t) => { const s = String(t).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[,٬\s]/g, ''); return /^\d+(\.\d+)?$/.test(s) ? Number(s) : null; };
  for (const tr of xml.match(TR_RE) || []) {
    if (/<w:tbl[ >]/.test(tr)) continue;
    const texts = (tr.match(TC_RE) || []).map(tText);
    const last = texts.at(-1);
    if (texts.some((t) => /للبالغين/.test(t))) out.adult = val(last);
    else if (texts.some((t) => /للأطفال|للاطفال/.test(t))) out.child = val(last);
    else if (texts.some((t) => /بقاء الحالات/.test(t))) out.ind1 = val(last);
    else if (texts.some((t) => /تأخر المتعاقد/.test(t))) out.ind2 = val(last);
  }
  return out;
}

/** اسم رئيس الفريق المشرف كما هو في النموذج */
export function templateSupervisor(buf) {
  const doc = CFB.find(CFB.read(buf, { type: 'buffer' }), '/word/document.xml');
  const xml = doc ? Buffer.from(doc.content).toString('utf8') : '';
  for (const tr of xml.match(TR_RE) || []) {
    const texts = (tr.match(TC_RE) || []).map(tText);
    const i = texts.findIndex((t) => /^رئيس الفريق/.test(t));
    if (i >= 0) return texts.slice(i + 1).find((t) => t && !LABELS.includes(t)) || '';
  }
  return '';
}

export function fillExtract(buf, { period, reportNo, adult, child, reportDate: rd = null, ind1 = '', ind2 = '', note = '', supervisor = '' }) {
  const { start, end, y, m } = monthBounds(period);
  const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(rd || '')
    ? `${Number(rd.slice(8, 10))}/${Number(rd.slice(5, 7))}/${rd.slice(0, 4)}`
    : `1/${m === 12 ? 1 : m + 1}/${m === 12 ? y + 1 : y}`;
  const cfb = CFB.read(buf, { type: 'buffer' });
  const entry = CFB.find(cfb, '/word/document.xml');
  if (!entry) throw new Error('الملف ليس مستند Word (docx)');
  const xml = Buffer.from(entry.content).toString('utf8');
  const { xml: out, hits } = fillRows(xml, [
    { id: 'no', after: 'رقم التقرير', value: String(reportNo) },
    { id: 'date', after: 'تاريخ التقرير', value: reportDate },
    { id: 'from', row: /^الفترة$/, after: 'من', value: fmtDay(start) },
    { id: 'to', row: /^الفترة$/, after: 'الى', value: fmtDay(end) },
    { id: 'to', row: /^الفترة$/, after: 'إلى', value: fmtDay(end) },
    { id: 'adult', row: /للبالغين/, lastCell: true, value: String(adult) },
    { id: 'child', row: /للأطفال|للاطفال/, lastCell: true, value: String(child) },
    { id: 'sign', row: /^(مدير المشروع|رئيس الفريق)/, after: 'التاريخ', value: reportDate },
    // المؤشرات: قيمة الشهر إن كُتبت، وإلا فارغة (لا يُنقل رقم النموذج)
    { id: 'ind1', row: /بقاء الحالات/, lastCell: true, value: String(ind1 ?? '') },
    { id: 'ind2', row: /تأخر المتعاقد/, lastCell: true, value: String(ind2 ?? '') },
    ...(supervisor ? [{ id: 'sup', row: /^رئيس الفريق/, afterRe: /^رئيس الفريق/, value: supervisor }] : []),
  ]);
  const missing = ['no', 'date', 'from', 'to', 'adult', 'child'].filter((k) => !hits.has(k));
  if (missing.length) throw new Error('نموذج المستخلص لا يحتوي الخانات المتوقعة (رقم التقرير، الفترة، أيام البالغين والأطفال)');
  const clean = stripSignatures(out);
  entry.content = Buffer.from(note ? addNote(clean, note) : clean, 'utf8');
  // قالب الجمعية: الشعار الملوّن في رأس الصفحة، و«الخيرية» بدل «الأهلية»
  return brandDocx(Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true })));
}

/** يضيف فقرة "ملاحظات:" في آخر المستخلص بنفس خط ملاحظات النموذج */
function addNote(xml, note) {
  const rPr = (xml.match(/<w:r(?:\s[^>]*)?>(<w:rPr>(?:(?!<\/w:rPr>)[\s\S])*<\/w:rPr>)<w:t(?:\s[^>]*)?>[^<]*إرفاق/) || [])[1] || '<w:rPr><w:rtl/></w:rPr>';
  const bold = rPr.replace('<w:rPr>', '<w:rPr><w:b/><w:bCs/>');
  const p = (inner) => `<w:p><w:pPr><w:bidi/><w:spacing w:before="120" w:after="0"/></w:pPr>${inner}</w:p>`;
  const run = (pr, t) => `<w:r>${pr}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>`;
  const lines = String(note).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const paras = p(run(bold, 'ملاحظات:')) + lines.map((l) => p(run(rPr, l))).join('');
  const i = xml.lastIndexOf('<w:sectPr');
  const at = i >= 0 && i > xml.lastIndexOf('</w:tbl>') ? i : xml.lastIndexOf('</w:body>');
  return xml.slice(0, at) + paras + xml.slice(at);
}
