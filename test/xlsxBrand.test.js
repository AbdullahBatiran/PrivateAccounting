// قالب الجمعية في الملفات المصدّرة: الشعار الملوّن والشريط وسطر التواصل في Excel، والشعار والاسم الصحيح في Word
import { test } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { shiftRefs, brandXlsx } from '../src/xlsxBrand.js';
import { RichBook } from '../src/xlsxRich.js';
import { newSheet, buildXlsx, S } from '../src/xlsxWriter.js';
import { brandDocx, fixAssociationName } from '../src/docxBrand.js';

delete process.env.XLSX_BRAND;
const CFB = XLSX.CFB;
const part = (buf, p) => { const e = CFB.find(CFB.read(buf, { type: 'buffer' }), '/' + p); return e ? Buffer.from(e.content).toString('utf8') : null; };

test('إزاحة المراجع: الصيغ تبقى صحيحة ولا تُمس النصوص ولا أسماء الدوال', () => {
  assert.equal(shiftRefs('SUM(F5:F9)+$B$2', 5), 'SUM(F10:F14)+$B$7');
  assert.equal(shiftRefs("'الجمعية '!D7*15%", 5), "'الجمعية '!D12*15%");
  assert.equal(shiftRefs('IF(A1="B2",LOG10(C3),0)', 5), 'IF(A6="B2",LOG10(C8),0)');
  assert.equal(shiftRefs('ROUND(E7/30*F7,2)', 5), 'ROUND(E12/30*F12,2)');
});

test('Excel (الكاتب البسيط): شعار وشريط وسطر تواصل، والمحتوى والمعادلات والدمج تنزل معاً', () => {
  const sh = newSheet('جرد', [4, 20, 14]);
  sh.set(2, 1, { v: 'جرد الأصول', s: S.title }); sh.merges.push('B2:C2');
  sh.set(5, 1, 'كرسي'); sh.set(5, 2, 100); sh.set(6, 1, 'مكتب'); sh.set(6, 2, 250);
  sh.set(7, 2, { f: 'SUM(C5:C6)', v: 350 });
  const buf = buildXlsx([sh]);
  const ws = XLSX.read(buf, { type: 'buffer', cellFormula: true }).Sheets['جرد'];
  assert.equal(ws.B7.v, 'جرد الأصول');
  assert.equal(ws.C12.f, 'SUM(C10:C11)');
  assert.ok(ws['!merges'].map((m) => XLSX.utils.encode_range(m)).includes('B7:C7'));
  assert.match(ws.A14.v, /جمعية حماية الأسرة الخيرية\s+—\s+ص\.ب 42585/);
  assert.ok(part(buf, 'xl/media/brand-logo.png'));
  assert.match(part(buf, 'xl/worksheets/sheet1.xml'), /<drawing r:id="rIdBrand"\/>/);
  assert.match(part(buf, 'xl/drawings/_rels/brandDrawing1.xml.rels'), /media\/brand-logo\.png/);
  // لا يُطبق مرتين
  assert.equal(brandXlsx(buf).length > 0, true);
  assert.equal((part(brandXlsx(buf), 'xl/worksheets/sheet1.xml').match(/rIdBrand/g) || []).length, 1);
});

test('Excel (الكاتب الغني): التجميد والفلتر ونطاق الطباعة والتعليقات تنزل مع المحتوى', () => {
  const wb = new RichBook();
  const s = wb.sheet('البيان', { freeze: 'B7', autoFilter: 'B6:C9', printArea: 'B2:C9', cols: [2, 20, 12] });
  s.merge('B2:C2', 'بيان جمعية حماية الأسرة الأهلية', { font: { b: true } });
  s.cell('B6', 'الاسم'); s.cell('C6', 'المبلغ');
  s.cell('B7', 'منى'); s.cell('C7', 100); s.cell('C9', { f: 'SUM(C7:C8)', v: 100 });
  s.comment('C7', 'ملاحظة');
  const buf = wb.build();
  const x = part(buf, 'xl/worksheets/sheet1.xml');
  assert.match(x, /<pane[^>]*ySplit="11"[^>]*topLeftCell="B12"/);
  assert.match(x, /<autoFilter ref="B11:C14"\/>/);
  assert.match(x, /<f>SUM\(C12:C13\)<\/f>/);
  assert.match(x, /<drawing r:id="rIdBrand"\/><legacyDrawing/); // الترتيب الصحيح قبل التعليقات
  assert.match(part(buf, 'xl/comments1.xml'), /ref="C12"/);
  assert.match(part(buf, 'xl/drawings/vmlDrawing1.vml'), /<x:Row>11<\/x:Row>/);
  assert.match(part(buf, 'xl/workbook.xml'), /_xlnm\.Print_Area[^>]*>'البيان'!\$B\$1:\$C\$16</); // يشمل الترويسة وسطر التواصل
  const ws = XLSX.read(buf, { type: 'buffer' }).Sheets['البيان'];
  assert.equal(ws.B7.v, 'بيان جمعية حماية الأسرة الخيرية'); // الاسم الصحيح
});

test('Word: «الخيرية» بدل «الأهلية» والشعار في رأس الصفحة', () => {
  assert.equal(fixAssociationName('<w:t>جمعية حماية الأسرة الأهلية</w:t><w:t xml:space="preserve">الاهلية </w:t>'), '<w:t>جمعية حماية الأسرة الخيرية</w:t><w:t xml:space="preserve">الخيرية </w:t>');
  const cfb = CFB.utils.cfb_new();
  const add = (p, s) => CFB.utils.cfb_add(cfb, p, Buffer.from(s, 'utf8'));
  add('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  add('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  add('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>المشغل: جمعية حماية الأسرة الأهلية</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>');
  add('word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>');
  const out = brandDocx(Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip' })));
  assert.match(part(out, 'word/document.xml'), /جمعية حماية الأسرة الخيرية/);
  assert.match(part(out, 'word/document.xml'), /<w:headerReference w:type="default" r:id="rIdBrandHdr"\/>/);
  assert.match(part(out, 'word/headerBrand.xml'), /r:embed="rIdBrandLogo"/);
  assert.ok(part(out, 'word/media/brand-logo.png'));
  assert.match(part(out, '[Content_Types].xml'), /Extension="png"/);
});
