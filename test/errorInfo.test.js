process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// شرح أخطاء الخادم: كل خطأ يذكر المشكلة بالضبط والحل والمكان
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explainError, errorReport, placeOf } from '../src/errorInfo.js';

const fsErr = (code, p) => Object.assign(new Error(`${code}: x, open '${p}'`), { code, path: p });

test('أخطاء الملفات: اسم الملف ومجلده بالضبط', () => {
  let e = explainError(fsErr('EBUSY', 'C:\\Users\\x\\Desktop\\2026\\11نوفمبر\\فواتير نوفمبر\\فاتورة شهر نوفمبر- جميع المدن.xlsx'));
  assert.equal(e.title, 'الملف مفتوح');
  assert.match(e.problem, /«فاتورة شهر نوفمبر- جميع المدن\.xlsx» \(في مجلد «فواتير نوفمبر»\) مفتوح في Excel/);
  assert.match(e.fix, /أغلقي الملف/);
  assert.ok(e.userFixable);
  e = explainError(fsErr('ENOENT', 'C:\\Users\\x\\Desktop\\2026\\12ديسمبر\\بيان.xlsx'));
  assert.match(e.problem, /لم يُعثر على «بيان\.xlsx» في مجلد «12ديسمبر»/);
  assert.match(explainError(fsErr('EACCES', 'C:\\a\\b.xlsx')).problem, /لا يُسمح للنظام بالكتابة على «b\.xlsx»/);
  assert.match(explainError({ code: 'ENOSPC', message: 'no space' }).title, /القرص ممتلئ/);
  assert.match(explainError({ code: 'LIMIT_FILE_SIZE', message: 'File too large' }).title, /الملف كبير جداً/);
});

test('قاعدة البيانات والإنترنت والملفات التالفة', () => {
  assert.equal(explainError(new Error('database is locked')).title, 'قاعدة البيانات مشغولة');
  assert.equal(explainError(new Error('UNIQUE constraint failed: membership_vouchers.number')).title, 'بيانات مكررة');
  assert.equal(explainError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })).title, 'تعذّر الاتصال بخدمة خارجية');
  assert.equal(explainError(new Error('Corrupted zip : can\'t find end of central directory')).title, 'ملف Excel غير صالح');
});

test('خطأ داخل البرنامج: يُقال صراحة إنه ليس بسببها، ومعه مكانه في الكود ورمز', () => {
  let err;
  try { null.x; } catch (e) { err = e; }
  const r = errorReport(err, { method: 'POST', path: '/admin/cases/save-desktop' });
  assert.equal(r.userFixable, false);
  assert.equal(r.title, 'خطأ في البرنامج');
  assert.match(r.problem, /ليس بسببك/);
  assert.match(r.tech, /^TypeError: Cannot read properties of null/);
  assert.match(r.where, /^test\/errorInfo\.test\.js:\d+$/);
  assert.match(r.ref, /^[0-9A-F]{6}$/);
  assert.equal(r.place, 'صفحة «تقارير الحالات» — الحفظ في سطح المكتب');
  assert.equal(placeOf({ method: 'GET', path: '/admin/statements/bank' }), 'صفحة «التسويات البنكية» — فتح الصفحة');
  assert.equal(placeOf({ method: 'POST', path: '/inventory/upload' }), 'صفحة «جرد المخزون» — رفع ملف');
});
