// قالب الجمعية في ملفات Word التي يصدّرها النظام (مثل المستخلصات):
// اسم الجمعية الصحيح «الخيرية» بدل «الأهلية»، والشعار الملوّن في رأس الصفحة (يساراً، مقابل شعار الوزارة يميناً)
import path from 'node:path';
import XLSX from 'xlsx';
import { BRAND, brandLogo } from './xlsxBrand.js';

const CFB = XLSX.CFB;
const MARK = 'brand-logo.png';
const W = 1554480; const H = 777240; // 1.7 × 0.85 بوصة (نسبة الشعار 2:1)

/** «الأهلية» ← «الخيرية» داخل نصوص المستند فقط */
export function fixAssociationName(xml) {
  return xml.replace(/(<w:t(?:\s[^>]*)?>)([^<]*)(<\/w:t>)/g, (m, a, t, b) => a + t.replace(/ال[أا]هلي(ة|ه)/g, 'الخيرية') + b);
}

const read = (cfb, p) => { const e = CFB.find(cfb, '/' + p); return e ? Buffer.from(e.content).toString('utf8') : null; };
const write = (cfb, p, s) => { const e = CFB.find(cfb, '/' + p); const b = Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'); if (e) e.content = b; else CFB.utils.cfb_add(cfb, p, b); };

const anchor = (rid, id) => `<w:r><w:rPr><w:noProof/></w:rPr><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="margin"><wp:align>left</wp:align></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>594360</wp:posOffset></wp:positionV><wp:extent cx="${W}" cy="${H}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${id}" name="${BRAND.name}" descr="${BRAND.name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="${MARK}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${W}" cy="${H}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;

const NS = {
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
};

/** يطبّق قالب الجمعية على ملف docx ويعيد الملف الجديد */
export function brandDocx(input) {
  const cfb = CFB.read(Buffer.from(input), { type: 'buffer' });
  // ١) الاسم في كل أجزاء المستند
  for (const e of cfb.FullPaths) {
    const p = e.replace(/^Root Entry\//, '').replace(/^\//, '');
    if (!/^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/.test(p)) continue;
    const x = read(cfb, p); if (x) write(cfb, p, fixAssociationName(x));
  }
  if (read(cfb, `word/media/${MARK}`)) return Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true }));
  // ٢) الشعار في رأس الصفحة الافتراضي (أو رأس جديد إن لم يوجد)
  const doc = read(cfb, 'word/document.xml');
  let docRels = read(cfb, 'word/_rels/document.xml.rels');
  let types = read(cfb, '[Content_Types].xml');
  if (!doc || !docRels || !types) return Buffer.from(input);
  write(cfb, `word/media/${MARK}`, brandLogo());
  if (!/Extension="png"/i.test(types)) types = types.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>');
  const sect = doc.match(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/g)?.pop() || '';
  const hid = (sect.match(/<w:headerReference\b[^>]*w:type="default"[^>]*r:id="([^"]+)"/) || sect.match(/<w:headerReference\b[^>]*r:id="([^"]+)"[^>]*w:type="default"/) || [])[1];
  let headerPath = hid && (docRels.match(new RegExp(`<Relationship\\b[^>]*Id="${hid}"[^>]*Target="([^"]+)"`)) || docRels.match(new RegExp(`<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="${hid}"`)) || [])[1];
  let newDoc = doc;
  if (headerPath) headerPath = path.posix.join('word', headerPath.replace(/^\/?word\//, ''));
  else {
    headerPath = 'word/headerBrand.xml';
    write(cfb, headerPath, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="${NS.w}" xmlns:r="${NS.r}" xmlns:wp="${NS.wp}"><w:p><w:pPr><w:bidi/></w:pPr></w:p></w:hdr>`);
    types = types.replace('</Types>', `<Override PartName="/${headerPath}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>`);
    docRels = docRels.replace('</Relationships>', '<Relationship Id="rIdBrandHdr" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="headerBrand.xml"/></Relationships>');
    // يُضاف مرجع الرأس لكل أقسام المستند
    newDoc = doc.replace(/<w:sectPr\b([^>]*)>/g, (m) => `${m}<w:headerReference w:type="default" r:id="rIdBrandHdr"/>`);
    if (!/xmlns:r=/.test(newDoc.slice(0, 2000))) newDoc = newDoc.replace(/<w:document\b/, `<w:document xmlns:r="${NS.r}"`);
  }
  let hdr = read(cfb, headerPath);
  const relsPath = `${path.posix.dirname(headerPath)}/_rels/${path.posix.basename(headerPath)}.rels`;
  const rels = read(cfb, relsPath);
  const rel = `<Relationship Id="rIdBrandLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${MARK}"/>`;
  write(cfb, relsPath, rels ? rels.replace('</Relationships>', `${rel}</Relationships>`) : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel}</Relationships>`);
  for (const [k, v] of Object.entries({ wp: NS.wp, r: NS.r })) if (!new RegExp(`xmlns:${k}=`).test(hdr.slice(0, 3000))) hdr = hdr.replace(/<w:hdr\b/, `<w:hdr xmlns:${k}="${v}"`);
  // أول فقرة في الرأس: يُضاف الشعار عائماً فيها
  const run = anchor('rIdBrandLogo', 9001);
  hdr = /<w:p\b[^>]*>[\s\S]*?<\/w:p>/.test(hdr)
    ? hdr.replace(/(<w:p\b[^>]*>)((?:<w:pPr>[\s\S]*?<\/w:pPr>)?)/, (m, a, pPr) => a + pPr + run)
    : hdr.replace('</w:hdr>', `<w:p>${run}</w:p></w:hdr>`);
  write(cfb, headerPath, hdr);
  write(cfb, 'word/document.xml', newDoc);
  write(cfb, 'word/_rels/document.xml.rels', docRels);
  write(cfb, '[Content_Types].xml', types);
  return Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true }));
}
