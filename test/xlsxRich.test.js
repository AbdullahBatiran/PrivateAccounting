process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// كاتب Excel الغني: ملف صالح يُقرأ، بقيمه ومعادلاته ودمجه وتعليقاته
import { test } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { RichBook } from '../src/xlsxRich.js';

test('xlsxRich: قيم ومعادلات ودمج وتعليقات وفلتر وأنماط', () => {
  const wb = new RichBook({ defaultFont: { name: 'Arial', sz: 11 } });
  const sh = wb.sheet('البيان', { rtl: true, gridlines: false, cols: [2, 5, 17], freeze: 'B7', autoFilter: 'B6:D8', landscape: true, fitWidth: true, footer: 'صفحة &P من &N', printArea: 'B2:D9' });
  const head = { font: { b: true, color: '1F3864' }, fill: 'DDEBF7', border: 'thin', align: { h: 'center', v: 'center', wrap: true } };
  sh.merge('B2:D2', 'عنوان البيان', { font: { b: true, sz: 14, color: '1F3864' }, align: { h: 'center' } });
  ['م', 'المدينة', 'المبلغ'].forEach((t, i) => sh.cell([6, 1 + i], t, head));
  sh.cell('B7', 1).cell('C7', 'جدة').cell('D7', 100.5, { numFmt: '#,##0.00', border: 'double' });
  sh.cell('B8', 2).cell('C8', 'الرياض').cell('D8', 200, { numFmt: '#,##0.00', border: 'double' });
  sh.cell('D9', { f: 'SUBTOTAL(109,D7:D8)', v: 300.5 }, { numFmt: '#,##0.00', fill: '9BC2E6', border: 'thick' });
  sh.comment('D7', 'تعليق للاختبار');
  const two = wb.sheet('ورقة2', { rtl: false });
  two.cell('A1', 'salary');
  const buf = wb.build();
  const r = XLSX.read(buf, { type: 'buffer', cellFormula: true });
  assert.deepEqual(r.SheetNames, ['البيان', 'ورقة2']);
  const s = r.Sheets['البيان'];
  assert.equal(s.B2.v, 'عنوان البيان');
  assert.equal(s.D9.f, 'SUBTOTAL(109,D7:D8)');
  assert.equal(s.D7.v, 100.5);
  assert.deepEqual(s['!merges'].map((m) => XLSX.utils.encode_range(m)), ['B2:D2']);
  assert.equal(s.D7.c?.[0]?.t, 'تعليق للاختبار');
  assert.equal(r.Sheets['ورقة2'].A1.v, 'salary');
  // الأنماط: نفس النمط يُعاد استخدامه
  const styles = XLSX.CFB.find(XLSX.CFB.read(buf, { type: 'buffer' }), '/xl/styles.xml').content.toString();
  assert.match(styles, /FFDDEBF7/);
  assert.match(styles, /style="double"/);
});
