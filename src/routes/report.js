// التقرير المالي لجمعية حماية الأسرة: جدول بثلاث أوراق (المصروفات، الإيرادات، الخدمات التطوعية) يُحرَّر داخل البرنامج
import { Router } from 'express';
import fs from 'node:fs';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, flash, csrfOk } from '../auth.js';
import { audit } from '../audit.js';
import {
  upload, validateAndStore, cleanupTemp, storedPath, contentDisposition, UserError, BROWSER_IMAGES,
} from '../files.js';
import { toInt, str, systemYears, defaultYear, MONTHS_AR, buildUrl, parseAmount } from '../util.js';
import {
  reportRows, reportTotals, parseReportFilters, ordersCityId, ORDERS_NAME, ORDERS_SETTING, STATUS, attachmentsFor, monthName, EXPENSE_TYPES,
} from '../expenses.js';
import { isEnabled as qoyodEnabled, cachedAccounts, hasKey as qoyodKey, getMap as qoyodMap } from '../qoyod.js';
import { RichBook } from '../xlsxRich.js';
import { custodyOver } from '../notices.js';
import { autoOf, RESTORABLE } from '../statements/bank/revenueSync.js';

export const router = Router();
router.use('/admin/report', requireLogin, requireAdmin);

export const TABS = { expenses: 'المصروفات', revenues: 'الإيرادات', volunteers: 'الخدمات التطوعية' };
export const ROW_STATUSES = ['مكتمل', 'غير مكتمل', 'مقيّد'];

// الحقول القابلة للتحرير في كل ورقة: النوع (text | money | number | date)
const EDITABLE = {
  expense: {
    type: 'text', name: 'text', amount: 'money', date: 'date', month: 'text', city: 'text',
    bank: 'text', receipt: 'text', notes: 'text', posted_ref: 'text', posted: 'bool', is_asset: 'bool', no_invoice: 'bool',
  },
  revenue: { name: 'text', amount: 'money', date: 'date', bank: 'text', receipt: 'text', status: 'text', notes: 'text', posted_ref: 'text', posted: 'bool' },
  volunteer: {
    volunteer: 'text', national_id: 'text', financial_return: 'money', hours: 'number', date: 'date', department: 'text', status: 'text', notes: 'text',
  },
};
const TABLE = { revenue: 'revenues', volunteer: 'volunteer_services', expense: 'expense_entries' };
// أعمدة المصروفات التلقائية: ما يكتبه المشرف يُحفظ في عمود مستقل (m_*) ويحل محل القيمة التلقائية في التقرير
const EXPENSE_OVERRIDE = { type: 'm_type', name: 'm_name', amount: 'm_amount', date: 'm_date', month: 'm_month', city: 'm_city' };
const LABELS = {
  bank: 'البنك', receipt: 'إيصال', notes: 'ملاحظات', posted_ref: 'رقم القيد', posted: 'التقييد', is_asset: 'أصل', no_invoice: 'لا يحتاج فاتورة', name: 'الاسم', amount: 'المبلغ',
  date: 'التاريخ', status: 'الحالة', volunteer: 'المتطوع', national_id: 'رقم الهوية', financial_return: 'العائد المالي', hours: 'الساعات',
  department: 'قسم التطوع', type: 'النوع', month: 'الشهر', city: 'الدار',
};
export const FILE_FIELDS = {
  expense: { invoice: 'فاتورة', order: 'أمر صرف', receipt: 'إيصال', extra: 'مرفقات إضافية' },
  revenue: { receipt: 'إيصال', extra: 'مرفقات إضافية' },
  volunteer: { contract: 'العقد', pricing: 'محضر التسعير', extra: 'مرفقات إضافية' },
};
// أعمدة كل ورقة التي تقبل التنسيق (نفس data-col في رؤوس الجدول)
export const FORMAT_COLS = {
  expense: ['is_asset', 'type', 'name', 'amount', 'date', 'invoice', 'order', 'bank', 'receipt', 'posted', 'status', 'extra', 'month', 'city', 'notes'],
  revenue: ['name', 'amount', 'date', 'bank', 'receipt', 'posted', 'status', 'month', 'notes', 'extra'],
  volunteer: ['volunteer', 'national_id', 'financial_return', 'hours', 'date', 'department', 'contract', 'pricing', 'status', 'month', 'notes'],
};
const ENTITY_LABEL = { expense: 'مصروف', revenue: 'إيراد', volunteer: 'خدمة تطوعية' };

function filters(req) {
  const f = parseReportFilters(req.query, toInt, str);
  if (!systemYears().includes(f.year)) f.year = defaultYear();
  f.tab = Object.keys(TABS).includes(req.query.tab) ? req.query.tab : 'expenses';
  f.page = Math.max(1, toInt(req.query.page) || 1);
  f.row = toInt(req.query.row);
  return f;
}

/** عدد السطور في الصفحة: الورقة كاملة كانت آلاف السطور فتثقل المتصفح */
export const PAGE_SIZE = 200;

/** صفحة من السطور. row = رقم سطر يجب أن تحتويه الصفحة (بعد الإضافة أو الإرفاق) */
function paginate(rows, f) {
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  let page = Math.min(f.page, pages);
  if (f.row) {
    const i = rows.findIndex((r) => r.id === f.row);
    if (i >= 0) page = Math.floor(i / PAGE_SIZE) + 1;
  }
  const offset = (page - 1) * PAGE_SIZE;
  return { rows: rows.slice(offset, offset + PAGE_SIZE), page, pages, offset, total: rows.length };
}

/** رابط يعود لنفس الورقة ويفتح الصفحة التي فيها السطر */
function rowUrl(back, entity, id) {
  const u = new URL(back, 'http://x');
  u.searchParams.delete('page');
  u.searchParams.set('row', String(id));
  return `${u.pathname}${u.search}#${entity}-${id}`;
}

function filterLabel(f) {
  return [f.year, f.month ? MONTHS_AR[f.month - 1] : '', f.status ? STATUS[f.status] : ''].filter(Boolean).join(' - ');
}

/** إجمالي الإيرادات والعائد المالي من التطوع لسنة، بنفس حساب ورقتي التقرير (السطور بلا تاريخ تُحسب كما تظهر هناك) */
export function yearIncomeTotals(year) {
  const sum = (table, col) => q.get(`SELECT COALESCE(SUM(${col}), 0) AS n FROM ${table}
    WHERE deleted_at IS NULL AND (date IS NULL OR date = '' OR date LIKE ?)`, `${year}-%`).n;
  return { revenue: sum(TABLE.revenue, 'amount'), volunteer: sum(TABLE.volunteer, 'financial_return') };
}

/** سطور ورقة يدوية لسنة/شهر (السطور بلا تاريخ تظهر دائماً حتى يُكتب تاريخها) */
function manualRows(entity, f) {
  const rows = q.all(`SELECT * FROM ${TABLE[entity]} WHERE deleted_at IS NULL ORDER BY COALESCE(date, '9999'), id`);
  return rows
    .filter((r) => !r.date || r.date.startsWith(`${f.year}-`))
    .filter((r) => !f.month || !r.date || Number(r.date.slice(5, 7)) === f.month)
    .map((r) => ({ ...r, month: monthName(r.date), attachments: attachmentsFor(entity, r.id), bankSrc: entity === 'revenue' ? bankSource(r) : null }));
}
/** إيراد جاء من كشف البنك: مصدره، وقيم الكشف، وما عدّلته المشرفة */
function bankSource(r) {
  const auto = autoOf(r);
  if (!r.source_key || !auto) return null;
  return {
    auto, url: buildUrl('/admin/statements/bank', { period: r.bank_month, bank: r.bank_key === 'ahli' ? 'ahli' : '' }) + '#revenue',
    edited: Object.fromEntries(RESTORABLE.map((f) => [f, String(r[f] ?? '') !== String(auto[f] ?? '')])),
  };
}

// ---------- تنسيق الخلايا: غامق/مائل/تحته خط (b, i, u)، لون الخط (c)، التظليل (f)، المحاذاة (a) ----------
/** تنسيق سليم، أو null إن كان فارغاً */
function cleanFormat(raw) {
  const out = {};
  for (const k of ['b', 'i', 'u']) if (raw?.[k]) out[k] = 1;
  for (const k of ['c', 'f']) if (/^[0-9A-Fa-f]{6}$/.test(raw?.[k] ?? '')) out[k] = raw[k].toUpperCase();
  if (['right', 'center', 'left'].includes(raw?.a)) out.a = raw.a;
  return Object.keys(out).length ? out : null;
}
/** تنسيقات ورقة: { رقم السطر: { العمود: التنسيق } } */
function formatsFor(entity) {
  const out = {};
  for (const r of q.all('SELECT entity_id, col, fmt FROM report_formats WHERE entity = ?', entity)) (out[r.entity_id] ||= {})[r.col] = JSON.parse(r.fmt);
  return out;
}
/** نمط خلية Excel من تنسيق الشاشة */
const xlsxStyle = (x) => (x ? { font: { b: x.b, i: x.i, u: x.u, color: x.c }, fill: x.f, align: x.a ? { h: x.a } : undefined } : undefined);

/** حفظ تنسيق خلية أو أكثر: changes = JSON [{ id, cells: { العمود: التنسيق | null } }] */
router.post('/admin/report/:entity/format', (req, res) => {
  const { entity } = req.params;
  const bad = (error) => res.status(400).json({ ok: false, error });
  if (!Object.hasOwn(FORMAT_COLS, entity)) return bad('ورقة غير معروفة');
  let changes;
  try { changes = JSON.parse(String(req.body.changes || '')); } catch { return bad('طلب غير صحيح'); }
  if (!Array.isArray(changes) || !changes.length || changes.length > PAGE_SIZE) return bad('طلب غير صحيح');
  const list = [];
  for (const ch of changes) {
    const id = toInt(ch?.id);
    if (!id || !q.get(`SELECT 1 FROM ${TABLE[entity]} WHERE id = ? AND deleted_at IS NULL`, id)) return bad('السطر غير موجود، حدّثي الصفحة');
    for (const [col, fmt] of Object.entries(ch.cells || {})) {
      if (!FORMAT_COLS[entity].includes(col)) return bad('عمود غير معروف');
      list.push([id, col, cleanFormat(fmt)]);
    }
  }
  if (!list.length) return bad('لا توجد خلايا محددة');
  tx(() => {
    for (const [id, col, fmt] of list) {
      if (fmt) q.run('INSERT INTO report_formats (entity, entity_id, col, fmt) VALUES (?,?,?,?) ON CONFLICT(entity, entity_id, col) DO UPDATE SET fmt = excluded.fmt', entity, id, col, JSON.stringify(fmt));
      else q.run('DELETE FROM report_formats WHERE entity = ? AND entity_id = ? AND col = ?', entity, id, col);
    }
    audit(req, { action: 'report_format', entityType: entity, entityId: list[0][0], summary: `تنسيق ${list.length} خلية في ورقة ${TABS[`${entity}s`]} بالتقرير المالي` });
  });
  res.json({ ok: true });
});

// آخر فلاتر اختارتها المشرفة (السنة، الشهر، الدار، الحالة، البحث، الورقة، الصفحة) تبقى حتى تغيّرها
const LAST_Q = 'rq';
const lastQuery = (req) => String(req.cookies?.[LAST_Q] || '');
router.get('/admin/report', (req, res) => {
  const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?') + 1) : '';
  if (!qs) {
    const last = lastQuery(req);
    if (last && last.length < 600) return res.redirect(`/admin/report?${last}`);
  } else if (qs.length < 600) {
    res.append('Set-Cookie', `${LAST_Q}=${encodeURIComponent(qs)}; Path=/admin/report; Max-Age=31536000; HttpOnly; SameSite=Lax`);
  }
  const f = filters(req);
  const ordersId = ordersCityId();
  const expenses = reportRows(f);
  const revenues = manualRows('revenue', f);
  const volunteers = manualRows('volunteer', f);
  const current = { expenses, revenues, volunteers }[f.tab];
  const pg = paginate(current, f);
  const pageUrl = (p) => buildUrl('/admin/report', { tab: f.tab, year: f.year, month: f.month, city: f.city, status: f.status, q: f.q, page: p > 1 ? p : '' });
  res.render('report', {
    formats: formatsFor(f.tab.slice(0, -1)),
    pg, pageUrl, pageRows: f.tab === 'expenses' ? pg.rows.map((r) => ({ ...r, custodyOver: r.invoiceId ? custodyOver(r.invoiceId) : null })) : pg.rows,
    qoyodOn: f.tab === 'expenses' && qoyodEnabled(), qoyodAccounts: f.tab === 'expenses' && qoyodEnabled() ? cachedAccounts().list : [],
    qoyodInventories: cachedAccounts().inventories, qoyodProjects: cachedAccounts().projects,
    // تقسيم فاتورة على الدور في القيد: كل دار بمشروعها في قيود
    qoyodDars: f.tab === 'expenses' && qoyodEnabled() ? q.all("SELECT id, name FROM cities WHERE is_active = 1 AND name LIKE 'دار %' ORDER BY name").map((c) => ({ ...c, project: qoyodMap().projects[c.id] || '' })) : [],
    // قيود أُرسلت من النظام: يُفحص عند فتح الصفحة هل حُذف شيء منها في قيود
    qoyodSync: f.tab === 'expenses' && qoyodKey() && !!q.get('SELECT 1 FROM expense_entries WHERE qoyod_entry_id IS NOT NULL AND deleted_at IS NULL LIMIT 1'),
    typeOptions: EXPENSE_TYPES,
    title: 'التقرير المالي', f, years: systemYears(), STATUS, TABS, ROW_STATUSES, FILE_FIELDS,
    expenses, totals: reportTotals(expenses),
    revenues, revenueTotal: revenues.reduce((s, r) => s + (Number(r.amount) || 0), 0),
    volunteers, volunteerTotal: volunteers.reduce((s, r) => s + (Number(r.financial_return) || 0), 0),
    cities: q.all('SELECT id, name FROM cities WHERE is_active = 1 AND id IS NOT ? ORDER BY name', ordersId),
    ordersId, exportUrl: buildUrl('/admin/report/export.xlsx', { year: f.year, month: f.month, city: f.city, status: f.status, q: f.q }),
    back: pageUrl(pg.page),
  });
});

/** قيمة خلية بعد التحقق، أو يرمي رسالة */
function cleanValue(type, raw) {
  const v = str(raw, 1000);
  if (type === 'text') return v || null;
  if (type === 'bool') return v === '1' || v === 'true';
  if (type === 'date') {
    if (!v) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new UserError('التاريخ غير صحيح');
    return v;
  }
  const n = parseAmount(v);
  if (n === null) return null;
  if (!Number.isFinite(n) || n < 0) throw new UserError('اكتب رقماً صحيحاً');
  return n;
}

/** تحديث خلية واحدة (من الجدول مباشرة) */
router.post('/admin/report/:entity/:id/update', (req, res) => {
  const { entity } = req.params;
  const id = toInt(req.params.id);
  const field = str(req.body.field, 40);
  const type = EDITABLE[entity]?.[field];
  if (!type) return res.status(400).json({ ok: false, error: 'حقل غير معروف' });
  const row = q.get(`SELECT * FROM ${TABLE[entity]} WHERE id = ? AND deleted_at IS NULL`, id);
  if (!row) return res.status(404).json({ ok: false, error: 'السطر غير موجود' });
  let value;
  try { value = cleanValue(type, req.body.value); } catch (e) {
    if (e instanceof UserError) return res.status(400).json({ ok: false, error: e.message });
    throw e;
  }
  // إيراد من كشف البنك: مسح الاسم أو المبلغ أو التاريخ يُرجع قيمة الكشف
  if (entity === 'revenue' && value === null && row.source_key && RESTORABLE.includes(field)) value = autoOf(row)?.[field] ?? null;
  if (value === null && (field === 'name' || field === 'volunteer') && entity !== 'expense') value = ''; // عمود لا يقبل الفراغ
  const now = new Date().toISOString();
  // في المصروفات: الأعمدة التلقائية تُكتب في عمود مستقل؛ ترك الخانة فارغة يُرجع القيمة التلقائية
  const column = entity === 'expense' && EXPENSE_OVERRIDE[field] ? EXPENSE_OVERRIDE[field] : field;
  let before; let after;
  tx(() => {
    if (field === 'posted') {
      before = row.posted_at ? 'مقيّد' : 'غير مقيّد';
      after = value ? 'مقيّد' : 'غير مقيّد';
      if (before === after) return;
      q.run(`UPDATE ${TABLE[entity]} SET posted_at = ?, posted_by = ?, updated_at = ? WHERE id = ?`, value ? now : null, value ? req.user.id : null, now, id);
    } else if (field === 'is_asset') {
      before = row.is_asset ? 'أصل' : 'مصروف';
      after = value ? 'أصل' : 'مصروف';
      if (before === after) return;
      q.run('UPDATE expense_entries SET is_asset = ?, updated_at = ? WHERE id = ?', value ? 1 : 0, now, id);
    } else if (field === 'no_invoice') {
      // يُحفظ الاختيار صراحة (1 أو 0) حتى يغلب التلقائي ليوميات دعم الإيواء
      const was = reportRows({}).find((x) => x.id === id)?.noInvoice;
      before = was ? 'لا يحتاج فاتورة' : 'يحتاج فاتورة';
      after = value ? 'لا يحتاج فاتورة' : 'يحتاج فاتورة';
      if (row.no_invoice === (value ? 1 : 0)) return;
      q.run('UPDATE expense_entries SET no_invoice = ?, updated_at = ? WHERE id = ?', value ? 1 : 0, now, id);
    } else {
      before = row[column] ?? '';
      after = value ?? '';
      if (String(before) === String(after)) return;
      q.run(`UPDATE ${TABLE[entity]} SET ${column} = ?, updated_at = ? WHERE id = ?`, value, now, id);
    }
    audit(req, {
      action: field === 'posted' && entity === 'expense' ? (value ? 'expense_posted' : 'expense_unposted') : 'report_update',
      entityType: entity, entityId: id,
      summary: field === 'is_asset' ? `${value ? 'تعيين' : 'إلغاء تعيين'} عملية الصرف رقم ${id} أصلاً في التقرير المالي`
        : field === 'no_invoice' ? `عملية الصرف رقم ${id}: ${after} (التقرير المالي)` : field === 'posted'
        ? `${value ? 'تقييد' : 'إلغاء تقييد'} ${entity === 'revenue' ? 'الإيراد' : 'عملية الصرف'} رقم ${id} في التقرير المالي`
        : `تعديل ${LABELS[field]} في ${ENTITY_LABEL[entity]} رقم ${id} بالتقرير المالي`,
      details: { [LABELS[field]]: [before, after] },
    });
  });
  const fresh = q.get(`SELECT * FROM ${TABLE[entity]} WHERE id = ?`, id);
  if (entity === 'expense') {
    // القيمة المعروضة بعد التعديل (المكتوبة يدوياً أو التلقائية إن مُسحت الخانة)
    const r = reportRows({}).find((x) => x.id === id);
    const shown = field === 'posted' ? !!fresh.posted_at : field === 'is_asset' ? !!fresh.is_asset : field === 'no_invoice' ? !!r?.noInvoice : r ? r[field === 'posted_ref' ? 'postedRef' : field] : fresh[column];
    return res.json({
      ok: true, value: shown, month: r?.month || '', edited: r ? !!r.edited[field] : false,
      status: r ? { key: r.status, label: r.statusLabel } : null,
    });
  }
  const src = entity === 'revenue' ? bankSource(fresh) : null;
  res.json({ ok: true, value: field === 'posted' ? !!fresh.posted_at : fresh[field], month: monthName(fresh.date), status: null, edited: !!src?.edited[field] });
});

const ROW_ENTITIES = ['expense', 'revenue', 'volunteer'];

/** إضافة سطر جديد: مصروف يدوي، أو إيراد، أو خدمة تطوعية */
router.post('/admin/report/:entity/new', (req, res, next) => {
  const { entity } = req.params;
  if (!ROW_ENTITIES.includes(entity)) return next();
  const r = tx(() => {
    const ins = entity === 'expense'
      ? q.run('INSERT INTO expense_entries (manual, created_by) VALUES (1, ?)', req.user.id)
      : q.run(`INSERT INTO ${TABLE[entity]} (created_by) VALUES (?)`, req.user.id);
    const id = Number(ins.lastInsertRowid);
    audit(req, { action: 'report_row_create', entityType: entity, entityId: id, summary: `إضافة سطر ${ENTITY_LABEL[entity]} رقم ${id} في التقرير المالي` });
    return id;
  });
  res.redirect(rowUrl(str(req.body.back, 500).startsWith('/admin/report') ? str(req.body.back, 500) : '/admin/report', entity, r));
});

/** حذف سطر: ينتقل إلى سلة المحذوفات (يبقى محفوظاً ويمكن استرجاعه) ويُسجَّل */
router.post('/admin/report/:entity/:id/delete', (req, res, next) => {
  const { entity } = req.params;
  if (!ROW_ENTITIES.includes(entity)) return next();
  const id = toInt(req.params.id);
  const row = q.get(`SELECT * FROM ${TABLE[entity]} WHERE id = ? AND deleted_at IS NULL`, id);
  if (row) {
    tx(() => {
      if (entity === 'expense') q.run('UPDATE expense_entries SET deleted_at = ?, deleted_by = ? WHERE id = ?', new Date().toISOString(), req.user.id, id);
      else q.run(`UPDATE ${TABLE[entity]} SET deleted_at = ? WHERE id = ?`, new Date().toISOString(), id);
      const { id: _i, created_by: _c, created_at: _a, updated_at: _u, deleted_at: _d, ...data } = row;
      audit(req, { action: 'report_row_delete', entityType: entity, entityId: id, summary: `حذف سطر ${ENTITY_LABEL[entity]} رقم ${id} من التقرير المالي (في سلة المحذوفات)`, details: data });
    });
    flash(req, 'success', 'تم حذف السطر. يمكن استرجاعه من سلة المحذوفات.');
  }
  const back = str(req.body.back, 500);
  res.redirect(back.startsWith('/admin/report') ? back : '/admin/report');
});

/** استرجاع سطر محذوف (من سلة المحذوفات) */
router.post('/admin/report/:entity/:id/restore', (req, res, next) => {
  const { entity } = req.params;
  if (!ROW_ENTITIES.includes(entity)) return next();
  const id = toInt(req.params.id);
  const row = q.get(`SELECT id FROM ${TABLE[entity]} WHERE id = ? AND deleted_at IS NOT NULL`, id);
  if (row) {
    tx(() => {
      if (entity === 'expense') q.run('UPDATE expense_entries SET deleted_at = NULL, deleted_by = NULL WHERE id = ?', id);
      else q.run(`UPDATE ${TABLE[entity]} SET deleted_at = NULL WHERE id = ?`, id);
      audit(req, { action: 'report_row_restore', entityType: entity, entityId: id, summary: `استرجاع سطر ${ENTITY_LABEL[entity]} رقم ${id} إلى التقرير المالي` });
    });
    flash(req, 'success', 'تم استرجاع السطر إلى التقرير المالي');
  }
  res.redirect('/admin/trash');
});

router.post('/admin/report/files/:id/restore', (req, res) => {
  const file = q.get('SELECT * FROM report_files WHERE id = ? AND deleted_at IS NOT NULL', toInt(req.params.id));
  if (file) {
    tx(() => {
      q.run('UPDATE report_files SET deleted_at = NULL, deleted_by = NULL WHERE id = ?', file.id);
      audit(req, { action: 'report_file_restore', entityType: file.entity_type, entityId: file.entity_id, summary: `استرجاع المرفق "${file.original_name}" في ${ENTITY_LABEL[file.entity_type]} رقم ${file.entity_id}` });
    });
    flash(req, 'success', `تم استرجاع المرفق ${file.original_name}`);
  }
  res.redirect('/admin/trash');
});

// ---------- المرفقات ----------
router.post('/admin/report/files', (req, res) => {
  upload.single('file')(req, res, (err) => {
    const tmp = req.file ? [req.file] : [];
    const back = str(req.body?.back, 500).startsWith('/admin/report') ? str(req.body.back, 500) : '/admin/report';
    const fail = (m) => { cleanupTemp(tmp); flash(req, 'error', m); res.redirect(back); };
    if (err) return fail('تعذّر استلام الملف (قد يكون أكبر من الحد المسموح)');
    if (!csrfOk(req)) return fail('انتهت صلاحية النموذج، حدّث الصفحة');
    const entity = str(req.body.entity, 20);
    const field = str(req.body.field, 20);
    const id = toInt(req.body.id);
    if (!FILE_FIELDS[entity]?.[field]) return fail('نوع المرفق غير صحيح');
    if (!q.get(`SELECT id FROM ${TABLE[entity]} WHERE id = ?`, id)) return fail('السطر غير موجود');
    if (!req.file) return fail('اختر ملفاً');
    let s;
    try { s = validateAndStore(req.file); } catch (e) {
      if (e instanceof UserError) return fail(e.message);
      throw e;
    }
    tx(() => {
      const r = q.run(
        `INSERT INTO report_files (entity_type, entity_id, field, original_name, stored_name, kind, mime, size, sha256, uploaded_by) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        entity, id, field, s.originalName, s.storedName, s.kind, s.mime, s.size, s.sha256, req.user.id,
      );
      audit(req, { action: 'report_file_add', entityType: entity, entityId: id, summary: `إرفاق "${s.originalName}" (${FILE_FIELDS[entity][field]}) في ${ENTITY_LABEL[entity]} رقم ${id}`, details: { file_id: Number(r.lastInsertRowid) } });
    });
    flash(req, 'success', `تم إرفاق ${s.originalName}`);
    res.redirect(rowUrl(back, entity, id));
  });
});

router.get('/admin/report/files/:id', (req, res) => {
  const file = q.get('SELECT * FROM report_files WHERE id = ? AND deleted_at IS NULL', toInt(req.params.id));
  if (!file) return res.status(404).render('error', { title: 'غير موجود', message: 'المرفق غير موجود.' });
  let p;
  try { p = storedPath(file.stored_name); } catch { return res.status(404).end(); }
  if (!fs.existsSync(p)) return res.status(410).render('error', { title: 'الملف غير متوفر', message: 'الملف غير موجود على الخادم.' });
  const inline = file.kind === 'pdf' || BROWSER_IMAGES.has(file.mime);
  res.set({
    'Content-Type': file.mime,
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', file.original_name),
    'Content-Length': file.size,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=300',
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'",
  });
  fs.createReadStream(p).pipe(res);
});

router.post('/admin/report/files/:id/delete', (req, res) => {
  const file = q.get('SELECT * FROM report_files WHERE id = ? AND deleted_at IS NULL', toInt(req.params.id));
  const back = str(req.body.back, 500).startsWith('/admin/report') ? str(req.body.back, 500) : '/admin/report';
  if (file) {
    tx(() => {
      q.run('UPDATE report_files SET deleted_at = ?, deleted_by = ? WHERE id = ?', new Date().toISOString(), req.user.id, file.id);
      audit(req, { action: 'report_file_delete', entityType: file.entity_type, entityId: file.entity_id, summary: `إزالة المرفق "${file.original_name}" من ${ENTITY_LABEL[file.entity_type]} رقم ${file.entity_id}` });
    });
    flash(req, 'success', 'أُزيل المرفق (يبقى محفوظاً في السجل)');
  }
  res.redirect(back);
});

// ---------- التصدير ----------
const names = (list) => (list || []).map((x) => x.original_name).join('، ');

router.get('/admin/report/export.xlsx', (req, res) => {
  const f = filters(req);
  const exp = reportRows(f);
  const rev = manualRows('revenue', f);
  const vol = manualRows('volunteer', f);
  const wb = new RichBook({ defaultFont: { name: 'Calibri', sz: 12 } });

  const d1 = [['النوع', 'اسم الصرف', 'المبلغ', 'التاريخ', 'فاتورة', 'أمر صرف', 'البنك', 'إيصال', 'الحالة', 'مرفقات إضافية', 'الشهر', 'الدار', 'رقم القيد', 'ملاحظات']];
  for (const r of exp) {
    d1.push([
      r.type, r.name, Number(r.amount) || 0, r.date, [names(r.invoiceFiles), names(r.attachments.invoice)].filter(Boolean).join('، ') || (r.noInvoice ? 'لا يحتاج فاتورة' : '-'), [names(r.orderFiles), names(r.attachments.order)].filter(Boolean).join('، ') || '-',
      r.bank, [r.receipt, names(r.attachments.receipt)].filter(Boolean).join(' — '), r.statusLabel, names(r.attachments.extra), r.month, r.city, r.postedRef, r.notes,
    ]);
  }
  d1.push([], ['', 'الإجمالي', reportTotals(exp).amount]);
  const d2 = [['اسم الإيراد', 'المبلغ', 'التاريخ', 'البنك', 'إيصال', 'الحالة', 'الشهر', 'ملاحظات', 'مرفقات إضافية', 'التقييد', 'رقم القيد']];
  for (const r of rev) d2.push([r.name, r.amount ?? '', r.date || '', r.bank || '', [r.receipt, names(r.attachments.receipt)].filter(Boolean).join(' — '), r.status || '', r.month, r.notes || '', names(r.attachments.extra), r.posted_at ? 'مقيّد' : 'غير مقيّد', r.posted_ref || '']);
  d2.push([], ['الإجمالي', rev.reduce((s, r) => s + (Number(r.amount) || 0), 0)]);
  const d3 = [['المتطوع', 'رقم الهوية', 'العائد المالي', 'الساعات', 'التاريخ', 'قسم التطوع', 'العقد', 'محضر التسعير', 'الحالة', 'الشهر', 'ملاحظات']];
  for (const r of vol) d3.push([r.volunteer, r.national_id || '', r.financial_return ?? '', r.hours ?? '', r.date || '', r.department || '', names(r.attachments.contract), names(r.attachments.pricing), r.status || '', r.month, r.notes || '']);
  d3.push([], ['الإجمالي', '', vol.reduce((s, r) => s + (Number(r.financial_return) || 0), 0)]);

  // keys: عمود الشاشة المقابل لكل عمود في الملف، لينتقل تنسيق الخلايا معه
  for (const [data, entity, rows, keys, widths] of [
    [d1, 'expense', exp, ['type', 'name', 'amount', 'date', 'invoice', 'order', 'bank', 'receipt', 'status', 'extra', 'month', 'city', 'posted', 'notes'], [14, 50, 12, 12, 26, 26, 12, 22, 18, 22, 10, 16, 12, 30]],
    [d2, 'revenue', rev, ['name', 'amount', 'date', 'bank', 'receipt', 'status', 'month', 'notes', 'extra', 'posted', 'posted'], [40, 12, 12, 14, 22, 12, 10, 30, 22, 12, 12]],
    [d3, 'volunteer', vol, ['volunteer', 'national_id', 'financial_return', 'hours', 'date', 'department', 'contract', 'pricing', 'status', 'month', 'notes'], [24, 14, 14, 10, 12, 18, 22, 22, 12, 10, 30]],
  ]) {
    const formats = formatsFor(entity);
    const sh = wb.sheet(TABS[`${entity}s`], { rtl: true, cols: widths });
    data.forEach((line, i) => line.forEach((v, c) => {
      const fmt = formats[rows[i - 1]?.id]?.[keys[c]]; // السطر الأول عناوين
      if (fmt || (v != null && v !== '')) sh.cell([i + 1, c], v, xlsxStyle(fmt));
    }));
  }
  const buf = wb.build(); // بقالب الجمعية
  audit(req, { action: 'report_export', summary: `تصدير التقرير المالي إلى Excel (${filterLabel(f)})` });
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': contentDisposition('attachment', `التقرير المالي - ${filterLabel(f)}.xlsx`),
  });
  res.send(buf);
});

/** إنشاء مجلد "أوامر الصرف" مع المدن (مدينة + فرع بنفس الاسم) */
router.post('/admin/report/orders-folder', (req, res) => {
  if (ordersCityId()) {
    flash(req, 'success', 'مجلد أوامر الصرف موجود مسبقاً');
    return res.redirect('/admin/report');
  }
  tx(() => {
    let city = q.get('SELECT id FROM cities WHERE name = ?', ORDERS_NAME);
    if (!city) {
      const r = q.run('INSERT INTO cities (name) VALUES (?)', ORDERS_NAME);
      city = { id: Number(r.lastInsertRowid) };
      audit(req, { action: 'city_create', entityType: 'city', entityId: city.id, summary: `إضافة مدينة: ${ORDERS_NAME} (مجلد أوامر الصرف)` });
    }
    if (!q.get('SELECT id FROM branches WHERE city_id = ?', city.id)) {
      const r = q.run('INSERT INTO branches (city_id, name) VALUES (?, ?)', city.id, ORDERS_NAME);
      audit(req, { action: 'branch_create', entityType: 'branch', entityId: Number(r.lastInsertRowid), summary: `إضافة فرع: ${ORDERS_NAME} / ${ORDERS_NAME}` });
    }
    q.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ORDERS_SETTING, String(city.id));
  });
  flash(req, 'success', 'تم إنشاء مجلد أوامر الصرف. أي ملف PDF يرفعه المشرف فيه يُسجَّل أمر صرف في التقرير المالي.');
  res.redirect('/admin/report');
});

