// صفحة «إيرادات المشاريع» (التقارير والقوائم): أربع صفحات — متاجر، مؤسسات مانحة، منصة إحسان، أفراد
import { Router } from 'express';
import { requireLogin, csrfOk, flash } from '../auth.js';
import { audit } from '../audit.js';
import { upload, cleanupTemp, validateAndStore, storedPath, removeStored, contentDisposition, fixName } from '../files.js';
import { toInt, str, fmtAmount, currentPeriod, parseAmount } from '../util.js';
import { latinDigits } from '../orderReader.js';
import * as P from '../projectRevenue.js';
import { projectRevenueXlsx } from '../projectRevenueOut.js';
import { q } from '../db.js';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const router = Router();
// خارج /admin حتى يفتحها من خُوّل (حساب تنمية الموارد) دون باقي صفحات الإدارة
export const BASE = '/project-revenue';
const canUse = (req, res, next) => {
  if (!req.user?.canProjectRevenue) return res.status(403).render('error', { title: 'غير مسموح', message: 'صفحة إيرادات المشاريع للمشرفين ومن خوّلوه فقط.' });
  next();
};
// الرابط القديم (كان تحت /admin)
router.get(/^\/admin\/project-revenue(\/.*)?$/, (req, res) => res.redirect(301, req.originalUrl.replace('/admin/project-revenue', BASE)));
router.use(BASE, requireLogin, canUse);

const TABS = Object.keys(P.SECTIONS);
const pickTab = (v) => (TABS.includes(v) ? v : 'stores');
const pickYear = (v) => { const y = toInt(v); return y >= 2020 && y <= 2100 ? y : Number(currentPeriod().slice(0, 4)); };
const yearsList = (year) => { const cur = Number(currentPeriod().slice(0, 4)); const s = new Set([year]); for (let y = 2024; y <= cur + 1; y++) s.add(y); return [...s].sort((a, b) => b - a); };
const curQuarter = () => String(P.quarterOf(`${currentPeriod()}-01`));
/** الربع: 1-4 أو all (السنة كاملة). الافتراضي للمتاجر الربع الحالي، وللباقي السنة كاملة */
const pickQuarter = (v, tab) => (['1', '2', '3', '4', 'all'].includes(String(v)) ? String(v) : tab === 'stores' ? curQuarter() : 'all');

function ctxOf(src) {
  const tab = pickTab(src.tab);
  const year = pickYear(src.year);
  const quarter = pickQuarter(src.quarter, tab);
  // فلترة المؤسسات المانحة باسم مؤسسة واحدة
  const donor = tab === 'donors' && P.getDonor(src.donor) ? Number(src.donor) : 0;
  return { tab, year, quarter, donor };
}
const url = ({ tab, year, quarter, donor = 0 }, hash = '') => `${BASE}?tab=${tab}&year=${year}&quarter=${quarter}${donor ? `&donor=${donor}` : ''}${hash}`;

/** تاريخ YYYY-MM-DD (يقبل 15/03/2026 والأرقام العربية) */
export function normDate(v) {
  const s = latinDigits(str(v, 20));
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return '';
}
/** حقول السطر: { entry, error } */
function readEntry(b, section) {
  const project = str(b.project, 200);
  const amount = parseAmount(b.amount);
  const date = normDate(b.date);
  if (!project) return { error: 'اكتبي اسم المشروع' };
  if (amount == null || Number.isNaN(amount) || amount < 0) return { error: 'اكتبي المبلغ رقماً' };
  if (!date || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return { error: 'اكتبي التاريخ يوم/شهر/سنة (مثل 15/03/2026)' };
  return { entry: { project, amount, date, person: section === 'person' ? str(b.person, 200) : '' } };
}
const label = (e) => (e.section === 'store' ? P.storeOf(e.store)?.label : e.section === 'donor' ? P.getDonor(e.donor_id)?.name : e.section === 'person' ? `أفراد${e.person ? ` (${e.person})` : ''}` : 'منصة إحسان') || '';
const tabOfSection = (section) => TABS.find((t) => P.SECTIONS[t].key === section);

// ---------- الصفحة ----------
router.get(BASE, (req, res) => {
  const c = ctxOf(req.query);
  const period = P.range(c.year, c.quarter);
  const totals = P.totals(period);
  const view = {
    title: 'إيرادات المشاريع', ...c, base: BASE, editId: toInt(req.query.edit, 0), years: yearsList(c.year), period, totals,
    TABS, SECTIONS: P.SECTIONS, QUARTERS: P.QUARTERS, STORES: P.STORES, fmtAmount, url,
  };
  if (c.tab === 'stores') {
    const rows = P.entries('store', period);
    view.stores = P.STORES.map((s) => { const ls = rows.filter((r) => r.store === s.key); return { ...s, rows: ls, total: P.sum(ls) }; });
  } else if (c.tab === 'donors') {
    const rows = P.entries('donor', period);
    const all = P.donors().map((d) => { const ls = rows.filter((r) => r.donor_id === d.id); return { ...d, rows: ls, total: P.sum(ls) }; });
    view.donorList = all;
    view.donors = c.donor ? all.filter((d) => d.id === c.donor) : all;
  } else {
    view.rows = P.entries(P.SECTIONS[c.tab].key, period);
  }
  res.render('admin/project-revenue', view);
});

// ---------- تقرير Excel: ملخص إجماليات الصفحات، وورقة مرتبة لكل صفحة بإجمالي كل متجر/مؤسسة ----------
router.get(`${BASE}/excel`, (req, res) => {
  const c = ctxOf(req.query);
  const period = P.range(c.year, c.quarter);
  const periodLabel = `${c.quarter === 'all' ? 'السنة كاملة' : P.QUARTERS.find((x) => x.key === c.quarter).label} ${c.year}`;
  const data = {
    stores: P.entries('store', period),
    donors: P.entries('donor', period),
    ihsan: P.entries('ihsan', period),
    persons: P.entries('person', period),
    donorNames: new Map(q.all('SELECT id, name FROM project_donors').map((d) => [d.id, d.name])),
  };
  const buf = projectRevenueXlsx({ periodLabel, ...data });
  audit(req, { action: 'export_excel', summary: `تنزيل تقرير إيرادات المشاريع (${periodLabel})` });
  res.set({ 'Content-Type': XLSX_TYPE, 'Content-Disposition': contentDisposition('attachment', `إيرادات المشاريع — ${periodLabel}.xlsx`) });
  res.send(buf);
});

// ---------- السطور (مع فواتير مرفقة اختيارية لغير المتاجر) ----------
const isInvoiceFile = (f) => /\.(pdf|jpe?g|png|webp|heic|heif)$/i.test(fixName(f.originalname));
function storeFiles(req, entryId) {
  const saved = [];
  for (const f of req.files || []) {
    if (!isInvoiceFile(f)) throw new Error(`الفاتورة لازم تكون PDF أو صورة: ${fixName(f.originalname)}`);
  }
  for (const f of req.files || []) { const s = validateAndStore(f); P.addFile(entryId, s); saved.push(s.originalName); }
  return saved;
}
/** نموذج متعدد الأجزاء (للفواتير): فحص CSRF بعد multer وتنظيف الملفات المؤقتة */
function withFiles(handler) {
  return (req, res) => {
    upload.array('files', 20)(req, res, async (err) => {
      const tmp = req.files || [];
      try {
        const c = ctxOf(req.body || {});
        if (err) { flash(req, 'error', 'تعذّر استلام الملفات (قد تكون أكبر من الحد المسموح)'); return res.redirect(url(c)); }
        if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return res.redirect(url(c)); }
        await handler(req, res, c);
      } catch (e) {
        console.error('project revenue', e);
        flash(req, 'error', e.message || 'تعذّر الحفظ');
        res.redirect(url(ctxOf(req.body || {})));
      } finally { cleanupTemp(tmp); }
    });
  };
}

router.post(`${BASE}/entry`, withFiles(async (req, res, c) => {
  const tab = pickTab(req.body.tab);
  const section = P.SECTIONS[tab].key;
  const e = { section };
  let hash = '';
  if (section === 'store') {
    if (!P.storeOf(req.body.store)) { flash(req, 'error', 'اختاري المتجر'); return res.redirect(url(c)); }
    e.store = req.body.store; hash = `#store-${e.store}`;
  } else if (section === 'donor') {
    const d = P.getDonor(req.body.donor_id);
    if (!d) { flash(req, 'error', 'المؤسسة المانحة غير موجودة'); return res.redirect(url(c)); }
    e.donor_id = d.id; hash = `#donor-${d.id}`;
  }
  const { entry, error } = readEntry(req.body, section);
  if (error) { flash(req, 'error', error); return res.redirect(url(c, hash)); }
  if (!P.SECTIONS[tab].files && (req.files || []).length) { flash(req, 'error', 'المتاجر بدون فواتير مرفقة'); return res.redirect(url(c, hash)); }
  if ((req.files || []).some((f) => !isInvoiceFile(f))) { flash(req, 'error', 'الفواتير لازم تكون PDF أو صور'); return res.redirect(url(c, hash)); }
  const id = P.addEntry({ ...e, ...entry });
  let files;
  try { files = storeFiles(req, id); } catch (err) { P.deleteEntry(id).forEach(removeStored); throw err; } // ملف تالف: لا يُحفظ السطر ناقصاً
  const where = label({ ...e, ...entry });
  audit(req, { action: 'project_revenue', entityType: 'project_revenue', entityId: id, summary: `إضافة إيراد مشروع «${entry.project}» — ${where} — ${fmtAmount(entry.amount)} (${entry.date})${files.length ? `، ${files.length} فاتورة` : ''}` });
  flash(req, 'success', `أُضيف مشروع «${entry.project}»${files.length ? ` مع ${files.length} فاتورة` : ''}`);
  // إن كان التاريخ خارج الفترة المعروضة، اعرض الفترة التي فيها السطر حتى لا «يختفي»
  const y = Number(entry.date.slice(0, 4));
  const inView = y === c.year && (c.quarter === 'all' || P.quarterOf(entry.date) === Number(c.quarter));
  res.redirect(url(inView ? c : { ...c, year: y, quarter: c.quarter === 'all' ? 'all' : String(P.quarterOf(entry.date)) }, hash));
}));

function entryCtx(req, res) {
  const e = P.getEntry(req.params.id);
  const c = ctxOf({ ...req.body, tab: tabOfSection(e?.section) || req.body.tab });
  if (!e) { flash(req, 'error', 'السطر غير موجود'); res.redirect(url(c)); return null; }
  const hash = e.section === 'store' ? `#store-${e.store}` : e.section === 'donor' ? `#donor-${e.donor_id}` : '';
  return { e, c, go: () => res.redirect(url(c, hash)) };
}

router.post(`${BASE}/entry/:id`, (req, res) => {
  const x = entryCtx(req, res); if (!x) return;
  const { entry, error } = readEntry(req.body, x.e.section);
  if (error) { flash(req, 'error', error); return x.go(); }
  P.updateEntry(x.e.id, entry);
  const ch = [];
  if ((x.e.person || '') !== entry.person) ch.push(`المتبرع: ${x.e.person || '—'} ← ${entry.person || '—'}`);
  if (x.e.project !== entry.project) ch.push(`المشروع: ${x.e.project} ← ${entry.project}`);
  if (x.e.amount !== entry.amount) ch.push(`المبلغ: ${fmtAmount(x.e.amount)} ← ${fmtAmount(entry.amount)}`);
  if (x.e.date !== entry.date) ch.push(`التاريخ: ${x.e.date} ← ${entry.date}`);
  if (ch.length) audit(req, { action: 'project_revenue', entityType: 'project_revenue', entityId: x.e.id, summary: `تعديل إيراد مشروع — ${label(x.e)}: ${ch.join('، ')}` });
  flash(req, 'success', `حُفظ مشروع «${entry.project}»`);
  x.go();
});

router.post(`${BASE}/entry/:id/delete`, (req, res) => {
  const x = entryCtx(req, res); if (!x) return;
  const files = P.deleteEntry(x.e.id);
  files.forEach(removeStored);
  audit(req, { action: 'project_revenue', entityType: 'project_revenue', entityId: x.e.id, summary: `حذف إيراد مشروع «${x.e.project}» — ${label(x.e)} — ${fmtAmount(x.e.amount)} (${x.e.date})${files.length ? `، و${files.length} فاتورة مرفقة` : ''}` });
  flash(req, 'success', `حُذف مشروع «${x.e.project}»`);
  x.go();
});

router.post(`${BASE}/entry/:id/files`, withFiles(async (req, res) => {
  const x = entryCtx(req, res); if (!x) return;
  if (!P.SECTIONS[tabOfSection(x.e.section)].files) { flash(req, 'error', 'المتاجر بدون فواتير مرفقة'); return x.go(); }
  if (!(req.files || []).length) { flash(req, 'error', 'اختاري ملف الفاتورة'); return x.go(); }
  const files = storeFiles(req, x.e.id);
  audit(req, { action: 'project_revenue', entityType: 'project_revenue', entityId: x.e.id, summary: `إرفاق ${files.length} فاتورة لمشروع «${x.e.project}» — ${label(x.e)}` });
  flash(req, 'success', `أُرفقت ${files.length} فاتورة`);
  x.go();
}));

router.get(`${BASE}/file/:id`, (req, res) => {
  const f = P.getFile(req.params.id);
  if (!f) return res.status(404).render('error', { title: 'غير موجود', message: 'الملف غير موجود.' });
  res.set({ 'Content-Type': f.mime, 'Content-Disposition': contentDisposition('inline', f.name) });
  res.sendFile(storedPath(f.stored));
});

router.post(`${BASE}/file/:id/delete`, (req, res) => {
  const f = P.getFile(req.params.id);
  const e = f && P.getEntry(f.entry_id);
  req.params.id = e?.id;
  const x = entryCtx(req, res); if (!x) return;
  P.deleteFile(f.id);
  removeStored(f.stored);
  audit(req, { action: 'project_revenue', entityType: 'project_revenue', entityId: e.id, summary: `حذف فاتورة «${f.name}» من مشروع «${e.project}» — ${label(e)}` });
  flash(req, 'success', 'حُذفت الفاتورة');
  x.go();
});

// ---------- المؤسسات المانحة ----------
router.post(`${BASE}/donor`, (req, res) => {
  const c = ctxOf({ ...req.body, tab: 'donors' });
  const name = str(req.body.name, 200);
  if (!name) { flash(req, 'error', 'اكتبي اسم المؤسسة المانحة'); return res.redirect(url(c)); }
  if (P.donorByName(name)) { flash(req, 'error', `«${name}» موجودة في القائمة`); return res.redirect(url(c)); }
  const id = P.addDonor(name);
  audit(req, { action: 'project_revenue', entityType: 'project_donor', entityId: id, summary: `إضافة مؤسسة مانحة: ${name}` });
  flash(req, 'success', `أُضيفت «${name}» إلى المؤسسات المانحة`);
  res.redirect(url(c, `#donor-${id}`));
});

router.post(`${BASE}/donor/:id`, (req, res) => {
  const c = ctxOf({ ...req.body, tab: 'donors' });
  const d = P.getDonor(req.params.id);
  if (!d) { flash(req, 'error', 'المؤسسة غير موجودة'); return res.redirect(url(c)); }
  const name = str(req.body.name, 200);
  if (!name) { flash(req, 'error', 'اكتبي اسم المؤسسة'); return res.redirect(url(c, `#donor-${d.id}`)); }
  const dup = P.donorByName(name);
  if (dup && dup.id !== d.id) { flash(req, 'error', `«${name}» موجودة في القائمة`); return res.redirect(url(c, `#donor-${d.id}`)); }
  P.renameDonor(d.id, name);
  if (d.name !== name) audit(req, { action: 'project_revenue', entityType: 'project_donor', entityId: d.id, summary: `تعديل اسم مؤسسة مانحة: ${d.name} ← ${name}` });
  flash(req, 'success', 'حُفظ اسم المؤسسة');
  res.redirect(url(c, `#donor-${d.id}`));
});

router.post(`${BASE}/donor/:id/delete`, (req, res) => {
  const c = ctxOf({ ...req.body, tab: 'donors' });
  const d = P.getDonor(req.params.id);
  if (!d) { flash(req, 'error', 'المؤسسة غير موجودة'); return res.redirect(url(c)); }
  const n = P.donorEntryCount(d.id);
  if (n) { flash(req, 'error', `لا يمكن حذف «${d.name}»: لها ${n} مشروع مسجل (في كل السنوات). احذفي مشاريعها أولاً.`); return res.redirect(url(c, `#donor-${d.id}`)); }
  P.hideDonor(d.id);
  audit(req, { action: 'project_revenue', entityType: 'project_donor', entityId: d.id, summary: `حذف مؤسسة مانحة من القائمة: ${d.name}` });
  flash(req, 'success', `حُذفت «${d.name}» من القائمة`);
  res.redirect(url(c));
});
