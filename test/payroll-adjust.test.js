// ملاحظات وتعديلات مسير الشهر من داخل النظام: التطبيق على الشهر فقط، والثابت للأشهر القادمة، والتراجع (بيانات مخترعة)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-adjust-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop');
const { db, q } = await import('../src/db.js');
const { upsertEmployee, employeeById } = await import('../src/statements/employees.js');
const S = await import('../src/statements/payroll/store.js');
const A = await import('../src/statements/payroll/adjust.js');
after(() => { try { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ويندوز */ } });

const NOV = '2026-11'; const DEC = '2026-12';
const emp = (nid, name, extra = {}) => upsertEmployee(nid, { name_ar: name, name_en: 'X', iban: 'SA1015000000000000000001', bank_code: 'ALBI', basic: 4000, housing: 600, transport: 650, nature: 0, part_deduct: 0, ins_rate: 0.09, payroll_sheet: 'الدور', section: 'shelter', city: 'جدة', active: 1, ...extra });
const line = (p, nid) => q.get('SELECT * FROM payroll_lines WHERE period = ? AND national_id = ?', p, nid);

test('تعديلات الشهر: خصم لمرة يُجمع، ودوام جزئي وطبيعة عمل ثابتة، وأيام صفر، ونوفمبر لا يتغير', () => {
  emp('1000000001', 'فاطمة'); emp('1000000002', 'حليمة', { nature: 100 }); emp('1000000003', 'مرام');
  S.createRun(NOV);
  S.putLine(NOV, '1000000003', { leaving: 1 }); // انتهى عقدها في نوفمبر
  S.createRun(DEC);
  assert.equal(line(DEC, '1000000003'), undefined);
  const nov = JSON.stringify(q.all('SELECT * FROM payroll_lines WHERE period = ?', NOV));

  A.applyAdjustment(DEC, { nid: '1000000001', kind: 'deduct', amount: 35, note: 'خطاب مصدق من غرفة جدة' });
  A.applyAdjustment(DEC, { nid: '1000000001', kind: 'deduct', amount: 10, note: 'خطاب مصدق من غرفة جدة' });
  assert.equal(line(DEC, '1000000001').extra_deduct, 45);
  assert.equal(line(DEC, '1000000001').note, 'خطاب مصدق من غرفة جدة');
  A.applyAdjustment(DEC, { nid: '1000000001', kind: 'deduct_set', amount: 0 });
  assert.equal(line(DEC, '1000000001').extra_deduct, 0);
  A.applyAdjustment(DEC, { nid: '1000000001', kind: 'part', amount: 12 });
  assert.equal(line(DEC, '1000000001').part_deduct, 12); assert.equal(employeeById('1000000001').part_deduct, 12);
  A.applyAdjustment(DEC, { nid: '1000000002', kind: 'nature', amount: 0, note: 'حذف بدل طبيعة العمل' });
  assert.equal(line(DEC, '1000000002').nature, 0); assert.equal(employeeById('1000000002').nature, 0);

  // مرام: منتهية في نوفمبر، تُعاد لديسمبر بصفر يوم
  assert.throws(() => A.applyAdjustment(DEC, { nid: '1000000003', kind: 'days', amount: 0 }), /ليست في مسير هذا الشهر/);
  A.applyAdjustment(DEC, { nid: '1000000003', kind: 'restore', note: 'تستمر' });
  A.applyAdjustment(DEC, { nid: '1000000003', kind: 'days', amount: 0, note: 'لم تداوم هذا الشهر' });
  const m = line(DEC, '1000000003');
  assert.equal(m.days, 0); assert.equal(m.prorate_ins, 1); assert.equal(employeeById('1000000003').active, 1);

  assert.throws(() => A.applyAdjustment(DEC, { nid: '1000000001', kind: 'days', amount: 31 }), /0 إلى 30/);
  assert.throws(() => A.applyAdjustment(DEC, { nid: '1000000001', kind: 'deduct', amount: '' }), /المبلغ/);
  assert.equal(JSON.stringify(q.all('SELECT * FROM payroll_lines WHERE period = ?', NOV)), nov); // نوفمبر كما هو
});

test('التراجع: يعيد السطر والسجل، وللأحدث أولاً لنفس الموظفة', () => {
  const list = () => A.adjustmentsOf(DEC);
  const [lastMaram, restore] = list().filter((a) => a.national_id === '1000000003');
  assert.equal(A.canUndo(restore, list()), false);
  assert.throws(() => A.undoAdjustment(DEC, restore.id), /الأحدث/);
  A.undoAdjustment(DEC, lastMaram.id, 'المشرفة');
  assert.equal(line(DEC, '1000000003').days, 30);
  A.undoAdjustment(DEC, restore.id, 'المشرفة');
  assert.equal(line(DEC, '1000000003'), undefined);
  assert.equal(list().find((a) => a.id === restore.id).undone_by, 'المشرفة');

  const nature = list().find((a) => a.kind === 'nature');
  A.undoAdjustment(DEC, nature.id);
  assert.equal(line(DEC, '1000000002').nature, 100); assert.equal(employeeById('1000000002').nature, 100);

  A.applyAdjustment(DEC, { nid: '1000000001', kind: 'remove' });
  assert.equal(line(DEC, '1000000001'), undefined);
  A.undoAdjustment(DEC, list()[0].id);
  assert.equal(line(DEC, '1000000001').part_deduct, 12);
});
