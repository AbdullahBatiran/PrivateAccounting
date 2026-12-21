// مسير الشهر بنفس تنسيق ملف الشهر السابق: تبقى الأنماط والترويسة، وتُعاد الصفوف والصيغ والإجمالي (بيانات مخترعة)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { RichBook } from '../src/xlsxRich.js';
import { fillMsirTemplate } from '../src/statements/payroll/msirTemplate.js';

const CFB = XLSX.CFB;
const part = (buf, p) => Buffer.from(CFB.find(CFB.read(buf, { type: 'buffer' }), '/' + p).content).toString('utf8');

// قالب صغير يشبه ملفها: ترويسة، صفوف موظفات بنمط، إجمالي في الجمعية، دمج الوظيفة في الدور
function template() {
  const wb = new RichBook();
  const bold = { font: { b: true }, border: 'double' };
  for (const [name, jam, n] of [['الجمعية ', true, 2], ['الدور ', false, 3]]) {
    const sh = wb.sheet(name, { rtl: true });
    sh.cell('B4', 'لشهر نوفمبر عام 2026', bold);
    for (let i = 0; i < n; i += 1) {
      const r = 7 + i;
      sh.cell(`B${r}`, i + 1, bold); sh.cell(`C${r}`, `موظفة ${i}`, bold);
      if (jam) { sh.cell(`D${r}`, 'وظيفة', bold); sh.cell(`E${r}`, 4000, bold); sh.cell(`F${r}`, 30, bold); sh.cell(`Q${r}`, { f: `L${r}-P${r}`, v: 1 }, bold); }
      else { sh.merge(`D${r}:E${r}`, 'وظيفة', bold); sh.cell(`F${r}`, 4000, bold); sh.cell(`G${r}`, 30, bold); sh.cell(`R${r}`, { f: `M${r}-Q${r}`, v: 1 }, bold); }
    }
    if (jam) { sh.merge(`B${7 + n}:D${7 + n}`, 'الإجمالي', bold); sh.cell(`Q${7 + n}`, { f: `SUM(Q7:Q${6 + n})`, v: 2 }, bold); }
  }
  return wb.build({ brand: false });
}
const calc = (o = {}) => ({ days: 30, basicE: 5000, housingE: 750, transportE: 650, nature: 0, ot: 0, total: 6400, part: 0, ins: 517.5, saned: 43.13, ded: 560.63, net: 5839.37, insMode: 'formula', sanedMode: 'formula', rate: 0.09, sanedRate: 0.0075, ...o });
const line = (sheet, i, o = {}) => ({ sheet, sort: i, bank_sort: i, name_ar: `${sheet} ${i}`, job: 'أخصائية', basic: 5000, housing: 750, transport: 650, national_id: `10${sheet === 'الجمعية' ? 1 : 2}${i}`, calc: calc(), ...o });

test('مسير بتنسيق الشهر السابق: عدد صفوف مختلف، إجمالي محدّث، دمج الوظيفة، عنوان الشهر، والأصفر للمنتهية', () => {
  const lines = [line('الجمعية', 1), line('الجمعية', 2), line('الجمعية', 3, { leaving: 1, note: 'آخر يوم 15' }), line('الدور', 1), line('الدور', 2)];
  const out = fillMsirTemplate(template(), '2026-12', lines);
  const wb = XLSX.read(out);
  const jam = wb.Sheets['الجمعية ']; const dor = wb.Sheets['الدور '];
  assert.equal(jam.C9.v, 'الجمعية 3'); assert.equal(jam.R9.v, 'آخر يوم 15');
  assert.equal(jam.B10.v, 'الإجمالي'); assert.equal(jam.Q10.f, 'SUM(Q7:Q9)');
  assert.equal(jam.G7.f, 'E7/30*F7'); assert.equal(dor.R8.f, 'M8-Q8'); assert.equal(dor.C9, undefined);
  const dx = part(out, 'xl/worksheets/sheet2.xml');
  assert.match(dx, /<mergeCell ref="D7:E7"\/>/); assert.match(dx, /<mergeCell ref="D8:E8"\/>/); assert.doesNotMatch(dx, /D9:E9/);
  assert.match(part(out, 'xl/worksheets/sheet1.xml'), /<mergeCell ref="B10:D10"\/>/);
  assert.equal(jam.B4.v, 'لشهر ديسمبر عام 2026'); assert.equal(dor.B4.v, 'لشهر ديسمبر عام 2026');
  assert.match(part(out, 'xl/workbook.xml'), /fullCalcOnLoad="1"/);
  // نمط صف المنتهية مثل غيرها لكن بتعبئة صفراء
  const s7 = /<c r="C7" s="(\d+)"/.exec(part(out, 'xl/worksheets/sheet1.xml'))[1]; const s9 = /<c r="C9" s="(\d+)"/.exec(part(out, 'xl/worksheets/sheet1.xml'))[1];
  assert.notEqual(s7, s9);
  const xfs = [...part(out, 'xl/styles.xml').match(/<cellXfs[\s\S]*?<\/cellXfs>/)[0].matchAll(/<xf\b[^>]*/g)].map((m) => m[0]);
  const fills = [...part(out, 'xl/styles.xml').match(/<fills[\s\S]*?<\/fills>/)[0].matchAll(/<fill>[\s\S]*?<\/fill>|<fill\/>/g)].map((m) => m[0]);
  assert.match(fills[Number(/fillId="(\d+)"/.exec(xfs[s9])[1])], /FFFF00/);
});

test('مسير بتنسيق الشهر السابق: ملف بلا ورقتي الجمعية والدور يُرفض', () => {
  const wb = new RichBook(); wb.sheet('Sheet1').cell('A1', 1);
  assert.throws(() => fillMsirTemplate(wb.build({ brand: false }), '2026-12', []), /الجمعية والدور/);
});
