// صفحة "المحتوى المحلي": فرز مصروفات الجمعية في السنة على أوراق ملف "بيانات المحتوى المحلي" (داخلياً)
// المبلغ بدون الضريبة للفواتير الضريبية (من قراءة الفواتير وتقرير الضريبة)، وإلا المبلغ كاملاً
import { Router } from 'express';
import { requireLogin, requireAdmin, flash } from '../auth.js';
import { audit } from '../audit.js';
import { contentDisposition } from '../files.js';
import { toInt, str, fmtAmount, currentPeriod } from '../util.js';
import { localContent, setOverride, SHEETS } from '../localContent.js';
import { S, buildXlsx, newSheet } from '../xlsxWriter.js';

export const router = Router();
router.use('/admin/local-content', requireLogin, requireAdmin);

const pickYear = (v) => { const y = toInt(v); return y >= 2020 && y <= 2100 ? y : Number(currentPeriod().slice(0, 4)); };
const yearsList = (year) => { const cur = Number(currentPeriod().slice(0, 4)); const s = new Set([year]); for (let y = 2024; y <= cur; y++) s.add(y); return [...s].sort((a, b) => b - a); };
const serial = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 + 25569 : null; };
const KIND_AR = { Goods: 'سلعة', Service: 'خدمة' };

router.get('/admin/local-content', (req, res) => {
  const year = pickYear(req.query.year);
  res.render('admin/local-content', { title: 'المحتوى المحلي', year, years: yearsList(year), lc: localContent(year), SHEETS, KIND_AR, fmtAmount });
});

// تعديل تصنيف سطر: سلعة/خدمة، محلي/أجنبي
router.post('/admin/local-content/override', (req, res) => {
  const year = pickYear(req.body.year);
  const key = str(req.body.key, 80);
  const goodsService = ['Goods', 'Service'].includes(req.body.goods_service) ? req.body.goods_service : null;
  const localForeign = ['Local', 'Foreign'].includes(req.body.local_foreign) ? req.body.local_foreign : null;
  if (!/^(custody|expense|volunteer):[\d:]+$/.test(key)) { flash(req, 'error', 'سطر غير صحيح'); return res.redirect(`/admin/local-content?year=${year}`); }
  setOverride(key, { goodsService, localForeign }, req.user.id);
  audit(req, { action: 'local_content_update', entityType: 'local_content', summary: `تصنيف سطر في المحتوى المحلي ${year}: ${KIND_AR[goodsService] || ''} ${localForeign === 'Foreign' ? 'أجنبي' : 'محلي'}` });
  flash(req, 'success', 'تم حفظ التصنيف');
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
    const amtCol = heads.indexOf(heads.find((h) => h === AMOUNT_H || h === 'القيمة'));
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
