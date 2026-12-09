process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// ملفات Excel: صف الإجمالي في قائمة فارغة لا يصبح مرجعاً دائرياً (تحذير Excel)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { selfReferencing, newSheet, buildXlsx, S } from '../src/xlsxWriter.js';

test('اكتشاف الصيغة التي تشير إلى خليتها', () => {
  assert.equal(selfReferencing('F5', 'SUM(F5:F4)'), true); // قائمة فارغة
  assert.equal(selfReferencing('F5', 'SUM(F5:F5)'), true);
  assert.equal(selfReferencing('F9', 'SUM(F5:F8)'), false);
  assert.equal(selfReferencing('D20', 'SUM(D6:D19)+SUM(E6:E19)'), false);
  assert.equal(selfReferencing('C30', "SUM('فواتير'!C6:C40)"), false); // ورقة أخرى
  assert.equal(selfReferencing('O7', 'SUM(D7:N7)'), false);
});

test('جرد أصول فارغ: الإجمالي رقم وليس صيغة دائرية', () => {
  const sh = newSheet('جرد', [10, 10]);
  let r = 5; // لا توجد أصول
  sh.set(r, 4, { v: 'الإجمالي', s: S.total }); sh.set(r, 5, { f: `SUM(F5:F${r - 1})`, v: 0, s: S.moneyT });
  sh.set(7, 5, { f: 'SUM(F1:F3)', v: 0 }); // صيغة سليمة تبقى
  const wb = XLSX.read(buildXlsx([sh]), { type: 'buffer', cellFormula: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  assert.equal(ws.F5.f, undefined);
  assert.equal(ws.F5.v, 0);
  assert.equal(ws.F7.f, 'SUM(F1:F3)');
});
