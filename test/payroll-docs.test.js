// ملفات Word وPDF في الرواتب: قراءة الجداول كقيم، وملاحظات بيان الحضور والغياب (بيانات مخترعة)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-docs-test-'));
const XLSX = (await import('xlsx')).default;
const { cellValue, readTables, tableFileKind } = await import('../src/statements/docTables.js');
const { parseAttendance, attendanceNote, parseBank } = await import('../src/statements/payroll/importer.js');

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
/** مستند Word بسيط: فقرة عنوان ثم جدول (صفوف خلايا؛ { v, span } للخلية المدمجة) */
function docx(blocks) {
  let body = '';
  for (const b of blocks) {
    if (typeof b === 'string') { body += `<w:p><w:r><w:t>${esc(b)}</w:t></w:r></w:p>`; continue; }
    body += '<w:tbl>' + b.map((row) => `<w:tr>${row.map((c) => {
      const v = c && typeof c === 'object' ? c : { v: c };
      return `<w:tc>${v.span ? `<w:tcPr><w:gridSpan w:val="${v.span}"/></w:tcPr>` : ''}<w:p><w:r><w:t xml:space="preserve">${esc(v.v)}</w:t></w:r></w:p></w:tc>`;
    }).join('')}</w:tr>`).join('') + '</w:tbl>';
  }
  const cfb = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(cfb, '[Content_Types].xml', Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'));
  XLSX.CFB.utils.cfb_add(cfb, 'word/document.xml', Buffer.from(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`));
  return Buffer.from(XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip' }));
}

test('قيم الخلايا: أرقام بفواصل وأرقام عربية وسالب بين قوسين، والنصوص والآيبان تبقى نصاً', () => {
  assert.equal(cellValue('12,016.75'), 12016.75);
  assert.equal(cellValue('٤٩٥٠'), 4950);
  assert.equal(cellValue('(1,000)'), -1000);
  assert.equal(cellValue('500-'), -500);
  assert.equal(cellValue('0123'), '0123');
  assert.equal(cellValue('SA1015000000000000000099'), 'SA1015000000000000000099');
  assert.equal(cellValue('  '), null);
});

test('Word: الجداول تُقرأ كورقة، والعنوان المطابق يبدأ ورقة جديدة، والخلية المدمجة تحفظ مواضع الأعمدة', async () => {
  const buf = docx([
    'مسير رواتب الجمعية', [['م', { v: 'الاسم', span: 2 }, 'الأساسي'], [1, 'سلمى', '', '10,000']],
    'مسير رواتب الدور', [['م', 'الاسم', '', 'الأساسي'], [1, 'ريم', '', 4000]],
  ]);
  assert.equal(tableFileKind(buf), 'word');
  const wb = await readTables(buf, { splitBy: /الجمعية|الدور/ });
  assert.deepEqual(wb.SheetNames, ['الجمعية', 'الدور']);
  const rows = XLSX.utils.sheet_to_json(wb.Sheets['الجمعية'], { header: 1, defval: null });
  assert.deepEqual(rows[1], ['م', 'الاسم', null, 'الأساسي']);
  assert.deepEqual(rows[2], [1, 'سلمى', null, 10000]);
  assert.equal(wb.valuesOnly, true);
});

test('Word: ملف البنك يُقرأ بنفس قارئ Excel', async () => {
  const wb = await readTables(docx([[[4801, 'SA1015000000000000000006', 'Reem Alharbi', 'ALBI', 'salary', 4000, 600, 650, 449, 1000000006]]]));
  const bank = parseBank(wb);
  assert.equal(bank.length, 1);
  assert.equal(bank[0].iban, 'SA1015000000000000000006'); assert.equal(bank[0].A, 4801); assert.equal(bank[0].nid, '1000000006');
});

test('ملاحظات بيان الحضور: خصم لمرة، تكليف، إيقاف صرف، انتهاء عقد بتاريخه', () => {
  assert.equal(attendanceNote('خصم 35 ريال خطاب مصدق من غرفة جدة').deduct, 35);
  assert.equal(attendanceNote('2000 تكليف').assign, 2000);
  assert.equal(attendanceNote('لا يتم صرف راتب لها بسبب تجاوز الحد للإجازات المرضية').stop, true);
  const e = attendanceNote('تم انهاء العقد بتاريخ 22/11/2026 تمت تصفية المستحقات');
  assert.equal(e.ended, true); assert.equal(e.endDate, '2026-11-22');
  const n = attendanceNote('ترحيل ساعتين و46 دقيقة');
  assert.deepEqual([n.deduct, n.assign, n.stop, n.ended], [0, 0, false, false]);
});

test('بيان الحضور: طبيعة العمل = طبيعة + خطر + تكليف، والمجموعة المستقلة تُعلَّم', async () => {
  const head = ['الرقم', 'الاسم', 'تاريخ المباشرة', 'الراتب الأساسي', 'بدل مواصلات', 'بدل طبيعة عمل', 'بدل خطر', 'بدل سكن', 'التأخير', 'السنوية', 'تقرير طبي', 'بدل تكليف', 'الطارئة', 'بدون عذر', 'ملاحظات'];
  const wb = await readTables(docx([[
    head,
    [1, 'منال إبراهيم', '06/06/2022', 4410, 650, 200, 300, 662, '', 2, '', '', '', '', ''],
    [2, 'غدي طارق', '01/11/2022', 5142, 650, '', '', 771, '', '', '', '', '', '', '2000 تكليف'],
    ['موظفات كفاءات المعرفة', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
    [3, 'أفنان', '', 3000, 650, '', '', 1000, '', 4, '', '', '', '', '1000ريال من الجمعية'],
  ]]));
  const rows = parseAttendance(wb);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].nature, 500); assert.equal(rows[0].start, '2022-06-06'); assert.equal(rows[0].leave.annual, 2);
  assert.equal(rows[1].nature, 2000); assert.equal(rows[1].assignFromNote, true);
  assert.equal(rows[2].group, 'موظفات كفاءات المعرفة'); assert.equal(rows[0].group, '');
});
