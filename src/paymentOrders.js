// أوامر الصرف: يكتبها المشرف في النظام بنفس شكل نموذج الوورد «اعتماد أمر صرف»، ويُرفق التواقيع،
// ويُحفظ الأمر كملف Word (docx) ويُرفع تلقائياً إلى «أوامر الصرف» فيظهر في التقرير المالي.
// التواقيع: صور يرفعها المشرف، تُحفظ خارج مجلد الرفعات، ولا يراها أو يستخدمها إلا من رفعها.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ZipArchive } from 'archiver';
import { q, db } from './db.js';
import { config } from './config.js';

db.exec(`
CREATE TABLE IF NOT EXISTS signatures (
  id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  label TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER, height INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_signatures_owner ON signatures(owner_id) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS payment_orders (
  id INTEGER PRIMARY KEY,
  addressee_gender TEXT NOT NULL DEFAULT 'f',
  addressee_name TEXT,
  addressee_title TEXT,
  payee TEXT NOT NULL,
  sections TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL,
  amount REAL NOT NULL,
  method TEXT,
  date TEXT NOT NULL,
  signers TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  submission_id INTEGER REFERENCES submissions(id),
  file_id INTEGER REFERENCES files(id),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT,
  deleted_at TEXT, deleted_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_payment_orders_sub ON payment_orders(submission_id);
`);

export const SECTIONS = ['الإدارة', 'الأنشطة والبرامج', 'الخدمة والمساعدات الاجتماعية', 'دار الايواء', 'الأوقاف'];
export const METHODS = ['حوالة', 'شيك', 'نقداً'];
export const DEFAULT_SIGNER_TITLES = ['مديرة الجمعية', 'رئيسة مجلس الإدارة', 'عضو مجلس الإدارة'];
export const DEFAULT_ADDRESSEE_TITLE = 'المدير المالي لجمعية حماية الأسرة';
export const REQUEST_LINE = 'برجاء التكرم لمن يلزم بصرف المبلغ من حساب الجمعية بعد اعتمادنا لما ورد أدناه:';
export const greeting = (g) => (g === 'm' ? ['الأستاذ/', 'الموقر'] : ['الأستاذة/', 'الموقرة']);

// ---------------------------- التواقيع (خاصة بمن رفعها) ----------------------------
export const signatureDir = () => path.join(config.dataDir, 'signatures');

/** أبعاد صورة PNG أو JPEG من بياناتها (null إن لم تكن منهما) */
export function imageInfo(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { mime: 'image/png', ext: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
        return { mime: 'image/jpeg', ext: 'jpeg', width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

/** يحفظ صورة توقيع للمستخدم. يرمي Error برسالة عربية عند الخطأ */
export function addSignature(ownerId, label, buf) {
  const info = imageInfo(buf);
  if (!info || !info.width || !info.height) throw new Error('صورة التوقيع يجب أن تكون PNG أو JPG');
  if (buf.length > 2 * 1024 * 1024) throw new Error('صورة التوقيع أكبر من 2 م.ب');
  fs.mkdirSync(signatureDir(), { recursive: true });
  const stored = `${crypto.randomUUID()}.${info.ext}`;
  fs.writeFileSync(path.join(signatureDir(), stored), buf);
  const r = q.run('INSERT INTO signatures (owner_id, label, stored_name, mime, size, width, height) VALUES (?,?,?,?,?,?,?)',
    ownerId, label, stored, info.mime, buf.length, info.width, info.height);
  return Number(r.lastInsertRowid);
}

/** توقيع يملكه المستخدم (أو null) — لا يوجد أي طريق لقراءة توقيع شخص آخر */
export function ownSignature(ownerId, id) {
  return q.get('SELECT * FROM signatures WHERE id = ? AND owner_id = ? AND deleted_at IS NULL', id, ownerId) || null;
}
export const ownSignatures = (ownerId) => q.all('SELECT id, label, width, height, created_at FROM signatures WHERE owner_id = ? AND deleted_at IS NULL ORDER BY label, id', ownerId);
export function signatureFile(sig) {
  const p = path.resolve(signatureDir(), sig.stored_name);
  if (!p.startsWith(path.resolve(signatureDir()) + path.sep)) throw new Error('bad path');
  return p;
}
/** حذف التوقيع: يُحذف ملفه من الخادم (أوامر الصرف الصادرة قبل ذلك تبقى كما هي) */
export function removeSignature(ownerId, id) {
  const s = ownSignature(ownerId, id);
  if (!s) return null;
  q.run("UPDATE signatures SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", id);
  try { fs.rmSync(signatureFile(s), { force: true }); } catch { /* ignore */ }
  return s;
}

// ---------------------------- أمر الصرف ----------------------------
export function getOrder(id) {
  const o = q.get(`SELECT p.*, u.full_name AS creator FROM payment_orders p LEFT JOIN users u ON u.id = p.created_by WHERE p.id = ? AND p.deleted_at IS NULL`, id);
  return o ? parseOrder(o) : null;
}
export function parseOrder(o) {
  const arr = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
  return { ...o, sections: arr(o.sections), signers: arr(o.signers) };
}

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
export const arDigits = (s) => String(s).replace(/[0-9]/g, (d) => AR_DIGITS[d]);
/** «٥٠٠٠ ريال» كما في النموذج (فاصل الآلاف للمبالغ الكبيرة فقط، والهللات إن وُجدت) */
export function amountText(n) {
  const cents = Math.round(n * 100);
  const int = Math.floor(cents / 100);
  const frac = cents % 100;
  const intStr = int >= 10000 ? int.toLocaleString('en-US').replace(/,/g, '٬') : String(int);
  return `${arDigits(intStr)}${frac ? '٫' + arDigits(String(frac).padStart(2, '0')) : ''} ريال`;
}
export const dateText = (iso) => arDigits(String(iso || '').replace(/-/g, '/'));
/** في الوورد يُكتب اليوم/الشهر/السنة فيظهر «٢٠٢٦/١١/٢٦» كما في النموذج (الوورد يعرض الأرقام بين الشرطات من اليمين) */
const wordDateText = (iso) => arDigits(String(iso || '').split('-').reverse().join('/'));

/** اسم ملف أمر الصرف كما تُسمّى الأوامر المرفوعة: «الجهة 26 نوفمبر.docx» */
const MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
export function orderFileName(o) {
  const [, m, d] = String(o.date).split('-').map(Number);
  const safe = String(o.payee).replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `أمر صرف ${safe} ${d} ${MONTHS[m - 1] || ''}.docx`.replace(/\s+/g, ' ');
}

// ---------------------------- ملف الوورد (docx) ----------------------------
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
const EMU_PER_CM = 360000;

/** نص عربي: فقرة من اليمين لليسار */
function run(text, { b = false, u = false, sz = 28 } = {}) {
  const rpr = `<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>${b ? '<w:b/><w:bCs/>' : ''}${u ? '<w:u w:val="single"/>' : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/><w:rtl/></w:rPr>`;
  return `<w:r>${rpr}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}
function para(runs, { jc = null, after = 120, before = 0, bidi = true, numId = null } = {}) {
  const ppr = `<w:pPr>${numId ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>` : ''}${bidi ? '<w:bidi/>' : '<w:bidi w:val="0"/>'}<w:spacing w:before="${before}" w:after="${after}"/>${jc ? `<w:jc w:val="${jc}"/>` : ''}</w:pPr>`;
  return `<w:p>${ppr}${Array.isArray(runs) ? runs.join('') : runs}</w:p>`;
}
function picture(rid, id, name, wCm, hCm) {
  const cx = Math.round(wCm * EMU_PER_CM); const cy = Math.round(hCm * EMU_PER_CM);
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${esc(name)}"/>`
    + '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>'
    + `<pic:nvPicPr><pic:cNvPr id="${id}" name="${esc(name)}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`
    + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
}
/** يصغّر الصورة لتدخل في الصندوق مع الحفاظ على النسبة */
function fit(w, h, maxW, maxH) {
  const k = Math.min(maxW / w, maxH / h);
  return [w * k, h * k];
}
const cellBorders = (color) => `<w:tcBorders>${['top', 'left', 'bottom', 'right'].map((s) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="${color}"/>`).join('')}</w:tcBorders>`;

/**
 * يبني ملف الوورد لأمر الصرف.
 * @param o أمر الصرف (بعد parseOrder)
 * @param sigs خريطة رقم التوقيع ← { buf, ext, width, height } للتواقيع المختارة (من صاحبها فقط)
 */
export async function buildDocx(o, sigs = new Map()) {
  const media = []; // [name, buf]
  const rels = [];
  const addImage = (buf, ext) => {
    const n = media.length + 1;
    const name = `image${n}.${ext}`;
    media.push([`word/media/${name}`, buf]);
    const rid = `rIdImg${n}`;
    rels.push(`<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`);
    return rid;
  };
  let picId = 1;
  const [pre, post] = greeting(o.addressee_gender);

  // الشعار أعلى اليمين
  const logoBuf = fs.readFileSync(path.join(config.root, 'public', 'img', 'po-logo.png'));
  const li = imageInfo(logoBuf);
  const [lw, lh] = fit(li.width, li.height, 7.5, 3.75);
  const body = [];
  body.push(para(picture(addImage(logoBuf, 'png'), picId++, 'logo', lw, lh), { jc: 'right', bidi: false, after: 200 }));
  body.push(para(run('اعتماد أمر صرف', { b: true, u: true, sz: 36 }), { jc: 'center', after: 360, before: 120 }));
  body.push(para([run(`${pre} ${o.addressee_name || ''}`), run(' '.repeat(18)), run(post)], { after: 200 }));
  body.push(para(run(o.addressee_title || DEFAULT_ADDRESSEE_TITLE), { after: 200 }));
  body.push(para(run(REQUEST_LINE), { after: 360 }));

  // جدول البيانات: العنوان يميناً والقيمة يساراً، وتظليل خفيف بالتناوب كما في النموذج
  const rows = [
    ['اسم الجهة', [para(run(o.payee), { after: 0 })]],
    ['قسم الصرف', o.sections.length ? o.sections.map((s) => para(run(s), { after: 0, numId: 1 })) : [para(run(''), { after: 0 })]],
    ['سبب الصرف', [para(run(o.reason), { after: 0 })]],
    ['المبلغ', [para(run(amountText(o.amount)), { after: 0 })]],
    ['طريقة الدفع', [para(run(o.method || ''), { after: 0 })]],
    ['تاريخ العملية', [para(run(wordDateText(o.date)), { after: 0 })]],
  ];
  const tc = (w, content, shade) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${cellBorders('BFBFBF')}${shade ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : ''}<w:tcMar><w:top w:w="60" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/></w:tcMar></w:tcPr>${content}</w:tc>`;
  body.push(`<w:tbl><w:tblPr><w:bidiVisual/><w:tblW w:w="9200" w:type="dxa"/><w:jc w:val="center"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="6200"/></w:tblGrid>${
    rows.map(([label, content], i) => `<w:tr>${tc(3000, para(run(label), { after: 0 }), i % 2 === 1)}${tc(6200, content.join(''), i % 2 === 1)}</w:tr>`).join('')
  }</w:tbl>`);
  body.push(para(run(''), { after: 600 }));

  // التواقيع: صف للمسمى، وصف للاسم، وصف لصورة التوقيع (الأول يميناً)
  const signers = o.signers.filter((s) => s.title || s.name);
  if (signers.length) {
    const w = Math.floor(9200 / signers.length);
    const noBorder = '<w:tcBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/><w:right w:val="nil"/></w:tcBorders>';
    const cell = (content) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${noBorder}</w:tcPr>${content}</w:tc>`;
    const sigCell = (s) => {
      const img = s.signature_id ? sigs.get(Number(s.signature_id)) : null;
      if (!img) return para(run(''), { jc: 'center', after: 0 });
      const [sw, sh] = fit(img.width, img.height, 4, 2.4);
      return para(picture(addImage(img.buf, img.ext), picId++, 'signature', sw, sh), { jc: 'center', after: 0, bidi: false });
    };
    body.push(`<w:tbl><w:tblPr><w:bidiVisual/><w:tblW w:w="9200" w:type="dxa"/><w:jc w:val="center"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${signers.map(() => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`
      + `<w:tr>${signers.map((s) => cell(para(run(s.title || ''), { jc: 'center', after: 160 }))).join('')}</w:tr>`
      + `<w:tr>${signers.map((s) => cell(para(run(s.name || ''), { jc: 'center', after: 160 }))).join('')}</w:tr>`
      + `<w:tr>${signers.map((s) => cell(sigCell(s))).join('')}</w:tr></w:tbl>`);
  }

  // التذييل: بيانات التواصل كما في النموذج
  const footBuf = fs.readFileSync(path.join(config.root, 'public', 'img', 'po-footer.jpg'));
  const fi = imageInfo(footBuf);
  const [fw, fh] = fit(fi.width, fi.height, 10.3, 1.7);
  const footer = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${NS}>${para(picture('rIdFoot', 900, 'footer', fw, fh), { jc: 'left', bidi: false, after: 0 })}</w:ftr>`;

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${body.join('')}`
    + '<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="567" w:right="1418" w:bottom="1134" w:left="1418" w:header="454" w:footer="340" w:gutter="0"/><w:bidi/></w:sectPr>'
    + '</w:body></w:document>';
  const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${NS}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="●"/><w:lvlJc w:val="left"/><w:pPr><w:bidi/><w:ind w:left="720" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="16"/></w:rPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial" w:eastAsia="Arial"/><w:sz w:val="28"/><w:szCs w:val="28"/><w:lang w:val="ar-SA" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:bidi/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`;
  const docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '<Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>'
    + '<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>'
    + `${rels.join('')}</Relationships>`;
  const footRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdFoot" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/footer.jpeg"/></Relationships>';
  const types = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + '<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    + '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
    + '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    + '</Types>';
  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>';
  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(`اعتماد أمر صرف — ${o.payee}`)}</dc:title><dc:creator>${esc(config.appName || '')}</dc:creator></cp:coreProperties>`;

  return zipBuffer([
    ['[Content_Types].xml', types], ['_rels/.rels', rootRels], ['docProps/core.xml', core],
    ['word/document.xml', document], ['word/styles.xml', styles], ['word/numbering.xml', numbering],
    ['word/footer1.xml', footer], ['word/_rels/document.xml.rels', docRels], ['word/_rels/footer1.xml.rels', footRels],
    ['word/media/footer.jpeg', footBuf], ...media,
  ]);
}

async function zipBuffer(entries) {
  const zip = new ZipArchive({ zlib: { level: 6 } });
  const chunks = [];
  const done = new Promise((resolve, reject) => { zip.on('data', (c) => chunks.push(c)); zip.on('end', resolve); zip.on('error', reject); });
  for (const [name, data] of entries) zip.append(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'), { name });
  await zip.finalize();
  await done;
  return Buffer.concat(chunks);
}

/** يجهّز صور التواقيع المختارة — من تواقيع صاحب الأمر فقط */
export function signatureImages(ownerId, signers) {
  const out = new Map();
  for (const s of signers) {
    const sig = s.signature_id ? ownSignature(ownerId, Number(s.signature_id)) : null;
    if (!sig) continue;
    try {
      const buf = fs.readFileSync(signatureFile(sig));
      const info = imageInfo(buf);
      if (info) out.set(sig.id, { buf, ext: info.ext, width: info.width, height: info.height });
    } catch { /* الملف غير موجود */ }
  }
  return out;
}
