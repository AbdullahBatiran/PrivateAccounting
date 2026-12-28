// صفحة "المحتوى المحلي": فرز مصروفات الجمعية في السنة على أوراق ملف "بيانات المحتوى المحلي" (داخلياً)
// المبلغ بدون الضريبة للفواتير الضريبية (من قراءة الفواتير وتقرير الضريبة)، وإلا المبلغ كاملاً
import { Router } from 'express';
import { requireLogin, requireAdmin, flash } from '../auth.js';
import { audit } from '../audit.js';
import { contentDisposition } from '../files.js';
import { toInt, str, fmtAmount, currentPeriod, parseAmount } from '../util.js';
import { localContent, setOverride, resetOverride, saveManual, deleteManual, rentMissing, SHEETS, OV_FIELDS } from '../localContent.js';
import { S, buildXlsx, newSheet } from '../xlsxWriter.js';

export const router = Router();
router.use('/admin/local-content', requireLogin, requireAdmin);

const pickYear = (v) => { const y = toInt(v); return y >= 2020 && y <= 2100 ? y : Number(currentPeriod().slice(0, 4)); };
const yearsList = (year) => { const cur = Number(currentPeriod().slice(0, 4)); const s = new Set([year]); for (let y = 2024; y <= cur; y++) s.add(y); return [...s].sort((a, b) => b - a); };
const serial = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 + 25569 : null; };
const digits = (s) => String(s || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
const KIND_AR = { Goods: 'سلعة', Service: 'خدمة' };

router.get('/admin/local-content', (req, res) => {
  const year = pickYear(req.query.year);
  res.render('admin/local-content', { title: 'المحتوى المحلي', year, years: yearsList(year), lc: localContent(year), SHEETS, KIND_AR, fmtAmount });
});

// تعديل أي خانة في سطر: الاسم، رقم الهوية، التاريخ، المبلغان، البيان، الملاحظات، سلعة/خدمة، محلي/أجنبي، والورقة
// القيمة المساوية للتلقائية لا تُحفظ تعديلاً (تبقى تتبع التقرير المالي)
const KEY_RE = /^(custody|expense|volunteer|manual):[\d:]+$/;
const FIELD_AR = { sheet: 'الورقة', supplier: 'الاسم', nationalId: 'رقم الهوية', date: 'التاريخ', gross: 'المبلغ الكامل', amount: 'بدون الضريبة', extra: 'البيان', notes: 'الملاحظات', kind: 'سلعة/خدمة', local: 'محلي/أجنبي' };
/** خانات بند يدوي من النموذج: { v, err } */
function readManual(body, year) {
  const t = (x, n = 300) => str(x, n).replace(/\s+/g, ' ').trim();
  const err = [];
  const money = (x, name) => { const n = parseAmount(t(x)); if (n === null || !Number.isFinite(n) || n < 0) { err.push(`${name}: اكتبي رقماً صحيحاً`); return 0; } return Math.round(n * 100) / 100; };
  const v = {
    sheet: t(body.sheet, 20), supplier: t(body.supplier), nationalId: digits(t(body.nationalId, 30)), date: t(body.date, 10), extra: t(body.extra), notes: t(body.notes),
    kind: body.kind === 'Service' ? 'Service' : 'Goods', local: body.local === 'Foreign' ? 'Foreign' : 'Local',
  };
  if (!SHEETS.some((s) => s.key === v.sheet)) err.push('الورقة غير معروفة');
  if (!v.supplier) err.push('الاسم مطلوب');
  if (v.sheet === 'rent' && v.supplier) { const miss = rentMissing(v); if (miss.length) err.push(`منصة الإيجار تحتاج ${miss.join(' و')}`); }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date) || Number.isNaN(Date.parse(v.date))) err.push('التاريخ غير صحيح');
  else if (!v.date.startsWith(`${year}-`)) err.push(`التاريخ يجب أن يكون في سنة ${year}`);
  v.gross = money(body.gross, FIELD_AR.gross);
  v.amount = t(body.amount) === '' ? v.gross : money(body.amount, FIELD_AR.amount); // الفارغ = بلا ضريبة
  if (!err.length && v.gross === 0) err.push('المبلغ مطلوب');
  if (!err.length && v.amount > v.gross) err.push('المبلغ بدون الضريبة أكبر من المبلغ الكامل');
  return { v, err };
}

// إضافة بند يدوي لأي ورقة
router.post('/admin/local-content/add', (req, res) => {
  const year = pickYear(req.body.year);
  const { v, err } = readManual(req.body, year);
  const hash = SHEETS.some((s) => s.key === v.sheet) ? v.sheet : '';
  if (err.length) flash(req, 'error', err.join('، '));
  else {
    const id = saveManual(v, req.user.id);
    audit(req, { action: 'local_content_add', entityType: 'local_content', entityId: id, summary: `إضافة بند يدوي في المحتوى المحلي ${year}: ${SHEETS.find((s) => s.key === v.sheet).name} (${fmtAmount(v.amount)})` });
    flash(req, 'success', 'تمت إضافة البند');
  }
  res.redirect(`/admin/local-content?year=${year}#${hash}`);
});

router.post('/admin/local-content/manual/:id/delete', (req, res) => {
  const year = pickYear(req.body.year);
  const id = toInt(req.params.id);
  const line = localContent(year).lines.find((l) => l.key === `manual:${id}`);
  if (!line) flash(req, 'error', 'البند غير موجود');
  else {
    deleteManual(id);
    audit(req, { action: 'local_content_delete', entityType: 'local_content', entityId: id, summary: `حذف بند يدوي من المحتوى المحلي ${year}: ${SHEETS.find((s) => s.key === line.sheet)?.name || ''} (${fmtAmount(line.amount)})` });
    flash(req, 'success', 'تم حذف البند');
  }
  res.redirect(`/admin/local-content?year=${year}#${line?.sheet || ''}`);
});

router.post('/admin/local-content/line', (req, res) => {
  const year = pickYear(req.body.year);
  const key = str(req.body.key, 80);
  const back = (hash) => res.redirect(`/admin/local-content?year=${year}#${hash || ''}`);
  const line = KEY_RE.test(key) && localContent(year).lines.find((l) => l.key === key);
  if (!line) { flash(req, 'error', 'السطر غير موجود'); return back(); }
  if (line.manual) { // البند اليدوي يُعدَّل في مكانه: لا قيمة تلقائية له
    const m = readManual({ ...Object.fromEntries(Object.keys(OV_FIELDS).map((f) => [f, String(line[f] ?? '')])), ...req.body }, year);
    if (m.err.length) { flash(req, 'error', m.err.join('، ')); return back(line.sheet); }
    const diff = Object.fromEntries(Object.keys(OV_FIELDS).filter((f) => String(line[f] ?? '') !== String(m.v[f])).map((f) => [FIELD_AR[f], [line[f] ?? '', m.v[f]]]));
    if (!Object.keys(diff).length) { flash(req, 'success', 'لا تغيير'); return back(line.sheet); }
    saveManual(m.v, req.user.id, line.source.manual);
    audit(req, { action: 'local_content_update', entityType: 'local_content', entityId: line.source.manual, summary: `تعديل بند يدوي في المحتوى المحلي ${year}`, details: diff });
    flash(req, 'success', 'تم حفظ التعديل');
    return back(m.v.sheet);
  }
  const v = {};
  const err = [];
  for (const f of Object.keys(OV_FIELDS)) {
    if (!(f in req.body) && !(f === 'nationalId' && 'national_id' in req.body)) { v[f] = line.editedFields[f] ? line[f] : null; continue; }
    let x = str(f === 'nationalId' ? req.body.national_id ?? req.body.nationalId : req.body[f], 300).replace(/\s+/g, ' ');
    if (f === 'nationalId') x = digits(x);
    if (f === 'gross' || f === 'amount') {
      if (x === '') { v[f] = null; continue; }
      const n = parseAmount(x);
      if (n === null || !Number.isFinite(n) || n < 0) { err.push(`${FIELD_AR[f]}: اكتب رقماً صحيحاً`); continue; }
      v[f] = Math.abs(n - Number(line.auto[f] || 0)) < 0.005 ? null : Math.round(n * 100) / 100;
      continue;
    }
    if (f === 'date' && x && (!/^\d{4}-\d{2}-\d{2}$/.test(x) || Number.isNaN(Date.parse(x)))) { err.push('التاريخ غير صحيح'); continue; }
    if (f === 'sheet' && x && !SHEETS.some((sh) => sh.key === x)) x = '';
    if (f === 'kind' && x && !['Goods', 'Service'].includes(x)) x = '';
    if (f === 'local' && x && !['Local', 'Foreign'].includes(x)) x = '';
    v[f] = !x || x === String(line.auto[f] ?? '') ? null : x;
  }
  const final = (f) => v[f] ?? line.auto[f];
  if (final('sheet') === 'rent') { const miss = rentMissing({ supplier: final('supplier'), nationalId: final('nationalId') }); if (miss.length) err.push(`منصة الإيجار تحتاج ${miss.join(' و')}`); }
  if (err.length) { flash(req, 'error', err.join('، ')); return back(line.sheet); }
  const changes = {};
  for (const f of Object.keys(OV_FIELDS)) {
    const after = v[f] ?? line.auto[f] ?? '';
    if (String(line[f] ?? '') !== String(after)) changes[FIELD_AR[f]] = [line[f] ?? '', after];
  }
  if (!Object.keys(changes).length) { flash(req, 'success', 'لا تغيير'); return back(line.sheet); }
  setOverride(key, v, req.user.id);
  audit(req, { action: 'local_content_update', entityType: 'local_content', summary: `تعديل سطر في المحتوى المحلي ${year}`, details: changes });
  flash(req, 'success', 'تم حفظ التعديل');
  back(v.sheet || line.auto.sheet);
});

// إرجاع السطر لقيمه التلقائية
router.post('/admin/local-content/reset', (req, res) => {
  const year = pickYear(req.body.year);
  const key = str(req.body.key, 80);
  if (KEY_RE.test(key) && !key.startsWith('manual:')) {
    resetOverride(key);
    audit(req, { action: 'local_content_update', entityType: 'local_content', summary: `إرجاع سطر في المحتوى المحلي ${year} لقيمه التلقائية` });
    flash(req, 'success', 'أُرجع السطر لقيمه التلقائية');
  }
  res.redirect(`/admin/local-content?year=${year}#${str(req.body.sheet, 20)}`);
});

// تنزيل Excel بنفس أوراق ملف الجمعية وعناوينها
const AMOUNT_H = 'اجمالي المصاريف بدون ضريبة القيمة المضافة';
const HEADS = {
  other: ['م.', 'اسم المورد', 'مورد محلي أم أجنبي\n(Local/Foreign)', 'سلعة أم خدمة\n(Goods/Service)', AMOUNT_H, 'التاريخ', 'يومية أم مساعدات', 'ملاحظات', 'مرفقات'],
  shelter: ['م.', 'اسم الموظف', 'رقم الهوية', 'الجنسية', 'المسمى الوظيفي', 'الراتب الشهري', 'عدد الأشهر', 'الإجمالي', 'ملاحظات'],
  custody: ['م.', 'اسم المورد', 'مورد محلي أم أجنبي\n(Local/Foreign)', 'سلعة أم خدمة\n(Goods/Service)', AMOUNT_H, 'التاريخ', 'المدينة', 'ملاحظات'],
  rent: ['م.', 'اسم المستفيد / المؤجر', 'رقم الهوية', 'مورد محلي أم أجنبي\n(Local/Foreign)', 'سلعة أم خدمة\n(Goods/Service)', AMOUNT_H, 'التاريخ', 'المدينة', 'ملاحظات'],
  cash_aid: ['م.', 'اسم الحالة', 'رقم الهوية', 'مورد محلي أم أجنبي\n(Local/Foreign)', 'سلعة أم خدمة\n(Goods/Service)', AMOUNT_H, 'التاريخ', 'ملاحظات'],
  kind_aid: ['م.', 'اسم المورد', 'مورد محلي أم أجنبي\n(Local/Foreign)', 'سلعة أم خدمة\n(Goods/Service)', AMOUNT_H, 'التاريخ', 'ملاحظات'],
  volunteer: ['م.', 'اسم المتطوع', 'رقم الهوية', 'مورد محلي أم أجنبي\n(Local/Foreign)', 'سلعة أم خدمة\n(Goods/Service)', AMOUNT_H, 'التاريخ', 'ملاحظات'],
  gov: ['م', 'اسم المصروف', 'القيمة', 'التاريخ', 'الملاحظات'],
};
const rowOf = (key, l, i) => {
  const d = { v: serial(l.date), s: S.date };
  const m = { v: l.amount, s: S.money };
  switch (key) {
    case 'other': return [i, l.supplier, l.local, l.kind, m, d, l.extra || '', l.notes || '', ''];
    case 'custody': return [i, l.supplier, l.local, l.kind, m, d, l.extra || '', l.notes || ''];
    case 'rent': return [i, l.supplier, l.nationalId || '', l.local, l.kind, m, d, l.extra || '', l.notes || ''];
    case 'cash_aid': case 'volunteer': return [i, l.supplier, l.nationalId || '', l.local, l.kind, m, d, l.notes || ''];
    case 'kind_aid': return [i, l.supplier, l.local, l.kind, m, d, l.notes || ''];
    case 'gov': return [i, l.supplier, m, d, l.notes || ''];
    // الملف بلا عمود تاريخ: البيان والتاريخ في الملاحظات، وبيانات الموظف الباقية تُعبأ يدوياً
    case 'shelter': return [i, l.supplier, l.nationalId || '', '', '', '', '', m, [l.extra, l.date, l.notes].filter(Boolean).join(' — ')];
    default: return [];
  }
};

router.get('/admin/local-content/excel', (req, res) => {
  const year = pickYear(req.query.year);
  const lc = localContent(year);
  const sheets = SHEETS.map((s) => {
    const heads = HEADS[s.key];
    const sh = newSheet(s.name, [2, 6, 34, ...heads.slice(2).map((h) => (h === AMOUNT_H ? 20 : /ملاحظات/.test(h) ? 32 : 16))]);
    const last = heads.length;
    sh.set(2, 1, { v: s.title.replace('{y}', year), s: S.title }, 26);
    for (let c = 2; c <= last; c++) sh.set(2, c, { s: S.title });
    sh.merges.push(`B2:${String.fromCharCode(65 + last)}2`);
    heads.forEach((h, i) => sh.set(4, 1 + i, { v: h, s: S.head }, 34));
    let r = 5;
    bySheetRows(lc, s.key).forEach((l, i) => {
      rowOf(s.key, l, i + 1).forEach((v, c) => sh.set(r, 1 + c, typeof v === 'object' && v !== null ? v : { v, s: c === 1 ? S.name : S.cell }, 20));
      r++;
    });
    const amtCol = heads.indexOf(heads.find((h) => h === AMOUNT_H || h === 'القيمة' || h === 'الإجمالي'));
    if (amtCol >= 0 && r > 5) {
      const L = String.fromCharCode(66 + amtCol);
      sh.set(r, 1 + amtCol - 1, { v: 'الإجمالي', s: S.total }, 22);
      sh.set(r, 1 + amtCol, { f: `SUM(${L}5:${L}${r - 1})`, v: lc.totals[s.key], s: S.moneyT });
    }
    return sh;
  });
  audit(req, { action: 'export_excel', summary: `تنزيل المحتوى المحلي ${year}` });
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': contentDisposition('attachment', `بيانات المحتوى المحلي لعام ${year}م.xlsx`) });
  res.send(buildXlsx(sheets));
});
const bySheetRows = (lc, key) => lc.bySheet[key] || [];
