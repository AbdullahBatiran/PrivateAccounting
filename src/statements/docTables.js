// جداول ملفات Word (docx) وPDF كمصنف Excel، لتُقرأ بنفس قارئات ملفات Excel (المسير، ملف البنك، بيان الرواتب).
// تُقرأ القيم فقط (بدون معادلات أو ألوان). الجداول المتتالية تُلحق بنفس الورقة، وتبدأ ورقة جديدة
// إذا سبق الجدول (أو أعلى صفحة PDF) عنوان يطابق splitBy، مثل «الجمعية» و«الدور» في المسير.
import XLSX from 'xlsx';

const CFB = XLSX.CFB;
const XLSX_OPTS = { type: 'buffer', cellFormula: true, cellStyles: true, cellDates: false };

let pdfjs = null;
async function loadPdfjs() {
  if (!pdfjs) pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs;
}

const ARABIC_LETTER = /[؀-ۿ]/;

/** نص خلية → رقم إن كان رقماً (بالأرقام العربية أو الهندية، بفواصل آلاف، أو سالباً بين قوسين)، وإلا نص */
export function cellValue(s) {
  const t = String(s ?? '')
    .normalize('NFKC')
    .replace(/[‎‏‪-‮⁦-⁩؜]/g, '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/٫/g, '.')
    .replace(/٬/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return null;
  let u = t; let neg = false;
  if (/^\(.+\)$/.test(u)) { neg = true; u = u.slice(1, -1).trim(); }
  if (/^\d[\d,]*(\.\d+)?-$/.test(u)) { neg = true; u = u.slice(0, -1); } // سالب مكتوب من اليمين: 500-
  if (/^-/.test(u)) { neg = !neg; u = u.slice(1).trim(); }
  if (/^(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(u) && !/^0\d/.test(u)) {
    const n = Number(u.replace(/,/g, ''));
    if (Number.isFinite(n)) return neg ? -n : n;
  }
  return t;
}

/** يبني المصنف من أوراق [{ name, rows }] (صفوف القيم) */
function toWorkbook(sheets) {
  const wb = XLSX.utils.book_new();
  const used = new Set();
  for (const s of sheets) {
    if (!s.rows.some((r) => r.some((v) => v != null && v !== ''))) continue;
    let name = String(s.name || 'ورقة1').replace(/[\\/?*[\]:]/g, ' ').slice(0, 28).trim() || 'ورقة1';
    for (let i = 2; used.has(name); i++) name = `${name.replace(/ \d+$/, '')} ${i}`;
    used.add(name);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.rows), name);
  }
  if (!wb.SheetNames.length) throw new Error('لم أجد جداول في الملف');
  wb.valuesOnly = true; // بدون معادلات: القارئ يستنتج ما كانت تحسبه (مثل بدلات العقد لمن عملت أياماً)
  return wb;
}

/** أوراق متتالية: ورقة جديدة كلما ظهر عنوان مختلف يطابق splitBy */
function sheetCollector(splitBy) {
  const sheets = [{ name: 'ورقة1', key: null, rows: [] }];
  const cur = () => sheets[sheets.length - 1];
  return {
    sheets,
    heading(text) {
      const m = splitBy && String(text || '').match(splitBy);
      if (!m || m[0] === cur().key) return;
      // أول عنوان يسمّي الورقة الأولى (ما قبله عناوين عامة تبقى فيها)، وكل عنوان مختلف بعده يبدأ ورقة
      if (cur().key === null) Object.assign(cur(), { name: m[0], key: m[0] });
      else sheets.push({ name: m[0], key: m[0], rows: [] });
    },
    push(row) { cur().rows.push(row); },
  };
}

// ---------- Word (docx) ----------
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');

/** نص فقرات جزء من المستند، فقرة في كل عنصر */
function paragraphs(xml) {
  const out = [];
  for (const m of xml.matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)) {
    const t = decode(m[0].replace(/<w:(tab|br|cr)\b[^>]*\/>/g, ' ').replace(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g, '\u0001$1\u0002').replace(/<[^>]+>/g, '').replace(/[^\u0001\u0002]*\u0001([^\u0002]*)\u0002/g, '$1').replace(/[\u0001\u0002]/g, ''));
    if (t.trim()) out.push(t.replace(/\s+/g, ' ').trim());
  }
  return out;
}

/** العناصر المباشرة (tr داخل جدول، أو tc داخل صف) دون الدخول في الجداول المتداخلة */
function children(xml, tag) {
  const out = []; let depth = 0; let start = -1;
  for (const m of xml.matchAll(/<(\/?)w:(tbl|tr|tc)(?=[\s>/])[^>]*?(\/?)>/g)) {
    const [whole, close, name, self] = m;
    if (name === 'tbl') { if (self) continue; depth += close ? -1 : 1; continue; }
    if (depth !== 0 || name !== tag) continue;
    if (!close && !self) start = m.index;
    else if (close && start >= 0) { out.push(xml.slice(start, m.index + whole.length)); start = -1; }
  }
  return out;
}

/** صفوف جدول Word: الخلايا المدمجة أفقياً (gridSpan) تأخذ خانات فارغة بعدها، مثل الخلايا المدمجة في Excel */
function tableRows(tblXml) {
  const inner = tblXml.replace(/^<w:tbl[^>]*>/, '').replace(/<\/w:tbl>$/, '');
  return children(inner, 'tr').map((tr) => {
    const row = [];
    const before = Number(tr.match(/<w:trPr>[\s\S]*?<w:gridBefore w:val="(\d+)"/)?.[1] || 0);
    for (let i = 0; i < before; i++) row.push(null);
    for (const tc of children(tr.replace(/^<w:tr[^>]*>/, ''), 'tc')) {
      const pr = tc.match(/^<w:tc[^>]*>\s*<w:tcPr>([\s\S]*?)<\/w:tcPr>/)?.[1] || '';
      const span = Number(pr.match(/<w:gridSpan w:val="(\d+)"/)?.[1] || 1);
      row.push(cellValue(paragraphs(tc).join(' ')));
      for (let i = 1; i < span; i++) row.push(null);
    }
    return row;
  });
}

export function docxToWorkbook(buf, { splitBy } = {}) {
  const entry = CFB.find(CFB.read(buf, { type: 'buffer' }), '/word/document.xml');
  if (!entry) throw new Error('الملف ليس مستند Word (docx)');
  const xml = Buffer.from(entry.content).toString('utf8');
  const body = xml.slice(xml.indexOf('<w:body'), xml.lastIndexOf('</w:body>'));
  const col = sheetCollector(splitBy);
  const tblRe = /<(\/?)w:tbl(?=[\s>])[^>]*>/g;
  let pos = 0; let depth = 0; let start = -1;
  for (const m of body.matchAll(tblRe)) {
    if (!m[1]) { if (depth++ === 0) start = m.index; continue; }
    if (--depth !== 0) continue;
    // الفقرات بين الجداول: عناوين، وتُكتب في العمود B (موضع العناوين في ملفات Excel)
    for (const p of paragraphs(body.slice(pos, start))) { col.heading(p); col.push([null, cellValue(p)]); }
    const end = m.index + m[0].length;
    const rows = tableRows(body.slice(start, end));
    col.heading(rows.slice(0, 3).flat().filter((v) => typeof v === 'string').join(' '));
    for (const r of rows) col.push(r);
    pos = end;
  }
  for (const p of paragraphs(body.slice(pos))) col.push([null, cellValue(p)]);
  return toWorkbook(col.sheets);
}

// ---------- PDF ----------
// بعض البرامج تكتب الحروف العربية بأشكال فارسية (ی ھ ک) أو حرفاً حرفاً
const arabicLetters = (s) => s.replace(/[ىی]/g, (c) => (c === 'ی' ? 'ي' : c)).replace(/ھ/g, 'ه').replace(/ک/g, 'ك').replace(/ۀ/g, 'ه');

/** نص قطع متجاورة على سطر واحد (مرتبة من اليسار): العربي من اليمين لليسار، والأرقام واللاتيني بترتيبها */
const MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«' };
function joinPieces(pieces, forceSpace = false) {
  const sepOf = (i) => (i && (forceSpace || pieces[i].x - pieces[i - 1].r > 0.2 * pieces[i].h) ? ' ' : '');
  if (!pieces.some((p) => ARABIC_LETTER.test(p.str))) return pieces.map((p, i) => sepOf(i) + p.str).join('').replace(/\s+/g, ' ').trim();
  // اتجاه كل قطعة: R عربي، L أرقام أو لاتيني، والمحايد (أقواس وفواصل) يأخذ L فقط بين قطعتين L
  const strong = pieces.map((p) => (ARABIC_LETTER.test(p.str) ? 'R' : /[A-Za-z0-9]/.test(p.str) ? 'L' : 'N'));
  const dir = strong.map((d, i) => {
    if (d !== 'N') return d;
    let a = i - 1; while (a >= 0 && strong[a] === 'N') a--;
    let b = i + 1; while (b < strong.length && strong[b] === 'N') b++;
    return a >= 0 && b < strong.length && strong[a] === 'L' && strong[b] === 'L' ? 'L' : 'R';
  });
  // من اليمين لليسار على مستوى الكلمات، مع إبقاء كل مقطع أرقام/لاتيني بترتيبه
  const runs = [];
  pieces.forEach((p, i) => {
    const last = runs[runs.length - 1];
    if (last && last.dir === dir[i]) last.items.push(i); else runs.push({ dir: dir[i], items: [i] });
  });
  let out = '';
  for (let k = runs.length - 1; k >= 0; k--) {
    const run = runs[k];
    const ids = run.dir === 'L' ? run.items : [...run.items].reverse();
    let s = '';
    ids.forEach((i, j) => {
      // قوس منفرد بترتيب العرض يُعكس؛ النص الأطول يصل من pdfjs بترتيبه المنطقي
      const str = run.dir === 'R' && pieces[i].str.length === 1 ? MIRROR[pieces[i].str] || pieces[i].str : pieces[i].str;
      s += j === 0 ? str : (run.dir === 'L' ? sepOf(i) : sepOf(ids[j - 1])) + str;
    });
    out += (out ? sepOf(run.items[run.items.length - 1] + 1 < pieces.length ? run.items[run.items.length - 1] + 1 : 0) || (forceSpace ? ' ' : '') : '') + s;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** يجمع قطع السطر المتقاربة (حروف كلمة، أو كلمات خلية) في قطعة واحدة؛ الفراغ بين الخلايا أوسع من 0.6 من ارتفاع الخط */
function chunks(items) {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  const groups = [];
  for (const it of sorted) {
    const g = groups[groups.length - 1];
    if (g && it.x - g.r <= 0.6 * Math.max(g.h, it.h)) { g.pieces.push(it); g.r = Math.max(g.r, it.r); g.h = Math.max(g.h, it.h); } else groups.push({ x: it.x, r: it.r, h: it.h, y: it.y, pieces: [it] });
  }
  return groups.map((g) => ({ str: arabicLetters(joinPieces(g.pieces)), x: g.x, r: g.r, y: g.y, h: g.h }));
}
/** نصوص صفحة PDF مجمعة في أسطر بحسب موضعها الرأسي */
async function pdfPages(buf) {
  const { getDocument } = await loadPdfjs();
  const doc = await getDocument({ data: new Uint8Array(buf), disableFontFace: true, useSystemFonts: false, isEvalSupported: false, verbosity: 0 }).promise;
  const pages = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const items = [];
      for (const it of content.items) {
        const str = String(it.str || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
        if (!str) continue;
        const h = Math.abs(it.height || Math.hypot(it.transform[2], it.transform[3])) || 8;
        const x = it.transform[4];
        items.push({ str, x, r: x + (it.width || 0), y: it.transform[5], h });
      }
      items.sort((a, b) => b.y - a.y);
      const lines = [];
      for (const it of items) {
        const line = lines.find((l) => Math.abs(l.y - it.y) <= Math.max(2, 0.35 * it.h));
        if (line) line.items.push(it); else lines.push({ y: it.y, items: [it] });
      }
      lines.sort((a, b) => b.y - a.y);
      for (const l of lines) l.items = chunks(l.items);
      pages.push(lines);
    }
  } finally {
    await doc.destroy();
  }
  return pages;
}

/** أعمدة الجدول: من الأسطر الكثيفة (صفوف البيانات) تتحد مدى النصوص المتداخلة، ثم تُضاف أعمدة لنصوص خارجها */
function columnBands(lines) {
  const max = Math.max(...lines.map((l) => l.items.length));
  const dense = lines.filter((l) => l.items.length >= Math.max(2, 0.6 * max));
  const bands = [];
  const addAll = (items, onlyNew) => {
    const iv = items.filter((i) => !onlyNew || !bands.some((b) => i.r > b.x && i.x < b.r)).map((i) => ({ x: i.x, r: i.r, tol: 0.25 * i.h })).sort((a, b) => a.x - b.x);
    const fresh = [];
    for (const i of iv) {
      const last = fresh[fresh.length - 1];
      if (last && i.x <= last.r + Math.max(last.tol, i.tol)) last.r = Math.max(last.r, i.r);
      else fresh.push({ ...i });
    }
    bands.push(...fresh);
  };
  addAll(dense.flatMap((l) => l.items), false);
  addAll(lines.filter((l) => !dense.includes(l)).flatMap((l) => l.items), true);
  return bands.sort((a, b) => a.x - b.x);
}

function bandOf(bands, it) {
  let best = -1; let score = -Infinity;
  bands.forEach((b, i) => {
    const overlap = Math.min(b.r, it.r) - Math.max(b.x, it.x);
    const s = overlap > 0 ? overlap : -Math.abs((b.x + b.r) / 2 - (it.x + it.r) / 2) - 1e6;
    if (s > score) { score = s; best = i; }
  });
  return best;
}

/** أسطر صفحات ورقة واحدة → صفوف قيم. الجداول العربية من اليمين لليسار (العمود A أقصى اليمين) */
function linesToRows(lines) {
  if (!lines.length) return [];
  const bands = columnBands(lines);
  const all = lines.flatMap((l) => l.items.map((i) => i.str)).join(' ');
  const arabic = (all.match(/[؀-ۿ]/g) || []).length;
  const latin = (all.match(/[A-Za-z]/g) || []).length;
  const rtl = arabic >= latin;
  const order = bands.map((_, i) => i);
  if (rtl) order.reverse();
  return lines.map((l) => {
    const cells = bands.map(() => []);
    for (const it of l.items) cells[bandOf(bands, it)].push(it);
    return order.map((bi) => {
      const parts = cells[bi];
      if (!parts.length) return null;
      return cellValue(joinPieces(parts.sort((a, b) => a.x - b.x), true));
    });
  });
}

export async function pdfToWorkbook(buf, { splitBy } = {}) {
  const pages = await pdfPages(buf);
  if (!pages.some((p) => p.length)) throw new Error('ملف PDF بدون نص قابل للقراءة (قد يكون صورة ممسوحة ضوئياً)');
  // الصفحات تُجمع في أوراق بحسب العنوان أعلى كل صفحة، ثم تُحدَّد أعمدة كل ورقة من كل صفحاتها
  const groups = [];
  for (const lines of pages) {
    const top = lines.slice(0, 4).flatMap((l) => l.items.map((i) => i.str)).join(' ');
    const m = splitBy && top.match(splitBy);
    const last = groups[groups.length - 1];
    if (!last || (m && m[0] !== last.key)) groups.push({ key: m ? m[0] : null, name: m ? m[0] : 'ورقة1', pages: [lines] });
    else last.pages.push(lines);
  }
  return toWorkbook(groups.map((g) => {
    // أعمدة موحدة لكل صفحات الورقة
    const offset = []; let y = 0;
    for (const lines of g.pages) { offset.push(y); y += 100000; }
    const all = g.pages.flatMap((lines, i) => lines.map((l) => ({ ...l, y: l.y - offset[i] })));
    return { name: g.name, rows: linesToRows(all) };
  }));
}

// ---------- كل الأنواع ----------
const isZip = (b) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const isOle = (b) => b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));

/** نوع الملف من محتواه: excel | word | pdf | doc */
export function tableFileKind(buf) {
  const head = buf.subarray(0, 1024).toString('latin1');
  if (head.includes('%PDF-')) return 'pdf';
  if (isZip(buf)) {
    try { if (CFB.find(CFB.read(buf, { type: 'buffer' }), '/word/document.xml')) return 'word'; } catch { /* ليس zip سليماً */ }
    return 'excel';
  }
  if (isOle(buf)) {
    try { if (CFB.find(CFB.read(buf, { type: 'buffer' }), 'WordDocument')) return 'doc'; } catch { /* يُقرأ كـ Excel */ }
  }
  return 'excel';
}

/** أي ملف جداول (Excel أو Word أو PDF) → مصنف XLSX */
export async function readTables(buf, { name = '', splitBy } = {}) {
  const kind = tableFileKind(buf);
  if (kind === 'doc') throw new Error(`«${name}» بصيغة Word القديمة (doc). افتحيه في Word واحفظيه بصيغة docx ثم ارفعيه`);
  if (kind === 'word') return docxToWorkbook(buf, { splitBy });
  if (kind === 'pdf') return pdfToWorkbook(buf, { splitBy });
  return XLSX.read(buf, XLSX_OPTS);
}
