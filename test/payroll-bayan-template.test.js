// بيان الرواتب بتنسيق بيان الشهر السابق: العنوان، ترتيب الموظفات السابق والجديدة في آخر قسمها، والإجماليات (بيانات مخترعة)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { buildBayan } from '../src/statements/payroll/build.js';
import { fillBayanTemplate } from '../src/statements/payroll/bayanTemplate.js';

const line = (name, amount, section, city, sort) => ({ sheet: 'الدور', sort, name_ar: name, national_id: `1${sort}`, placement: { section, city }, calc: { bank: { A: amount } } });
const names = (ws) => Object.keys(ws).filter((k) => /^C\d+$/.test(k) && typeof ws[`B${k.slice(1)}`]?.v === 'number').sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))).map((k) => ws[k].v);

test('بيان بتنسيق الشهر السابق: العنوان والترتيب السابق والجديدة في آخر قسمها', () => {
  const nov = [line('هند', 5000, 'shelter', 'جدة', 1), line('سلمى', 4000, 'shelter', 'الرياض', 2), line('ليلى', 3000, 'shelter', 'جدة', 3), line('منى', 6000, 'admin', '', 4)];
  // في الشهر السابق كان الترتيب يدوياً: ليلى قبل هند
  const tplBuf = buildBayan('2026-11', nov, { order: new Map([['منى', 0], ['ليلى', 1], ['هند', 2], ['سلمى', 3]]), title: 'بيان بمبالغ رواتب موظفات الجمعية الأهلية عن شهر نوفمبر 2026 م', brand: false }).buf;
  const dec = [line('هند', 5100, 'shelter', 'جدة', 1), line('سلمى', 4000, 'shelter', 'الرياض', 2), line('ليلى', 3000, 'shelter', 'جدة', 3), line('منى', 6000, 'admin', '', 4), line('أمل', 2500, 'shelter', 'جدة', 0)];
  const { buf, model } = fillBayanTemplate(tplBuf, '2026-12', dec);
  const ws = XLSX.read(buf).Sheets['ورقة1'];
  assert.equal(ws.B2.v, 'بيان بمبالغ رواتب موظفات الجمعية الأهلية عن شهر ديسمبر 2026 م');
  assert.deepEqual(names(ws).slice(0, 5), ['منى', 'ليلى', 'هند', 'سلمى', 'أمل']);
  assert.equal(model.grand, 20600); assert.equal(model.tableTotal, 20600);
  const grand = Object.keys(ws).find((k) => ws[k]?.v === 'إجمالي الرواتب');
  assert.equal(ws[`D${grand.slice(1)}`].v, 20600);
});
