// بيان ومسير الرواتب: سجل الموظفات، مسير كل شهر (ترحيل من الشهر السابق + الإضافي + الجديدات)، وإنشاء المسير وملف البنك وبيان الرواتب
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { q, tx } from '../../db.js';
import { flash, csrfOk } from '../../auth.js';
import { audit } from '../../audit.js';
import { upload, fixName, cleanupTemp, contentDisposition } from '../../files.js';
import { config } from '../../config.js';
import { currentPeriod, isValidPeriod, shiftPeriod, systemYears, str, fmtAmount, fmtPeriod, MONTHS_AR, parseAmount } from '../../util.js';
import { SECTIONS, CITY_ORDER, monthName, normCity, findInSalaryFolder, saveToSalaryFolder, stashOutput, getOutput, salaryFolder, roundHalfUp } from '../common.js';
import { employees, employeeById, upsertEmployee, placementFor, setPlacement } from '../employees.js';
import { SHEET_JAM, SHEET_DOR, bayanModel, daysInPeriod } from './calc.js';
import { parseMsir, parseBank, parseBayan, joinImport, parseOvertime, parseHires, parseAttendance, ibanOk, normIban, nameEnClean, bankFromIban } from './importer.js';
import { simAr, assign } from './match.js';
import { buildMsir, buildBank, buildBayan, bankProblems, fileNames } from './build.js';
import * as S from './store.js';
import { readTables } from '../docTables.js';
import * as ADJ from './adjust.js';
import { fillMsirTemplate } from './msirTemplate.js';
import { fillBayanTemplate } from './bayanTemplate.js';

export const router = Router();
const BASE = '/admin/statements/payroll';
const back = (period, hash = '') => `${BASE}?period=${period}${hash}`;

function pickPeriod(req) {
  const y = str(req.query?.year ?? req.body?.year, 4); const m = str(req.query?.month ?? req.body?.month, 2);
  if (/^\d{4}$/.test(y) && /^(0[1-9]|1[0-2])$/.test(m)) return `${y}-${m}`;
  const p = str(req.query?.period ?? req.body?.period, 7);
  return isValidPeriod(p) ? p : currentPeriod();
}
const numOrNull = (v) => { const s = str(v, 30); if (s === '') return null; const n = parseAmount(s); return Number.isFinite(n) ? n : null; };
const num0 = (v) => numOrNull(v) ?? 0;
const dateOrNull = (v) => { const s = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
const rateOf = (v, def = 0.09) => { const n = numOrNull(v); if (n == null) return def; return n > 1 ? n / 100 : n; };

/** موظفة جديدة ناقصة البيانات (تظهر صفراء حتى تكتمل) */
export function incomplete(e) {
  const miss = [];
  if (!nameEnClean(e.name_en)) miss.push('الاسم بالإنجليزي');
  if (!ibanOk(e.iban)) miss.push('الآيبان');
  if (!/^\d{10}$/.test(String(e.national_id || ''))) miss.push('الهوية');
  if (!e.bank_code) miss.push('البنك');
  if (!SECTIONS.some((s) => s.key === e.section)) miss.push('القسم');
  return miss;
}

// ---------- الصفحة الرئيسية ----------
router.get(BASE, (req, res) => {
  const period = pickPeriod(req);
  const run = S.runOf(period);
  const lines = run ? S.runView(period) : [];
  const model = run ? bayanModel(lines) : null;
  const sum = (fn) => lines.reduce((t, l) => t + fn(l), 0);
  const totals = run ? {
    count: lines.length, jam: lines.filter((l) => l.sheet === SHEET_JAM).length, dor: lines.filter((l) => l.sheet !== SHEET_JAM).length,
    total: sum((l) => l.calc.total), ded: sum((l) => l.calc.ded), net: sum((l) => l.calc.net), bank: sum((l) => l.calc.bank.A), ot: sum((l) => l.calc.ot),
    jamNet: sum((l) => (l.sheet === SHEET_JAM ? l.calc.net : 0)), dorNet: sum((l) => (l.sheet !== SHEET_JAM ? l.calc.net : 0)),
  } : null;
  const prev = S.prevRun(period);
  const srcPeriod = shiftPeriod(period, -1);
  const desktopOn = !!config.monthlyDir;
  const srcFiles = desktopOn ? {
    msir: findInSalaryFolder(srcPeriod, /^مسير الرواتب لشهر/), bank: findInSalaryFolder(srcPeriod, /^ملف البنك (?!للمنتهية)/), bayan: findInSalaryFolder(srcPeriod, /^بيان رواتب الموظفات/),
  } : {};
  const outs = run && run.out_msir ? ['out_msir', 'out_bank', 'out_bayan'].map((k) => getOutput(run[k])).filter(Boolean) : [];
  const emps = employees().map((e) => ({ ...e, miss: incomplete(e), ext: S.extOf(e.national_id) }));
  const gaps = lines.filter((l) => Math.abs(l.calc.gap) >= 1 && !l.calc.partial && !l.bank_exact);
  const inRun = new Set(lines.map((l) => l.national_id));
  const adjustments = run ? ADJ.adjustmentsOf(period) : [];
  res.render('admin/statements/payroll', {
    title: 'بيان ومسير الرواتب', period, years: systemYears(), monthNames: MONTHS_AR, run, lines, model, totals, prev, srcPeriod, srcFiles, desktopOn,
    outs, emps, gaps, bankIssues: run ? bankProblems(lines) : [], notInRun: emps.filter((e) => e.active && !inRun.has(e.national_id)),
    sections: SECTIONS, cityOrder: CITY_ORDER, fmtAmount, fmtPeriod, monthName, SHEET_JAM, SHEET_DOR, runsList: S.runs(),
    folder: desktopOn ? salaryFolder(period) : '', names: fileNames(period),
    adjustments, adjKinds: ADJ.KINDS, canUndo: (a) => ADJ.canUndo(a, adjustments), notInRunAll: emps.filter((e) => !inRun.has(e.national_id)),
  });
});

// ---------- ملاحظات وتعديلات الشهر ----------
router.post(`${BASE}/adjust`, (req, res) => {
  const period = pickPeriod(req); const b = req.body || {};
  try {
    const amount = str(b.amount, 30) === '' ? '' : parseAmount(str(b.amount, 30));
    const r = ADJ.applyAdjustment(period, { nid: str(b.nid, 20), kind: str(b.kind, 20), amount, note: str(b.note, 300), user: req.user?.full_name || req.user?.username });
    audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `تعديل مسير ${fmtPeriod(period)}: ${r.summary}` });
    flash(req, 'success', `سُجّل التعديل — ${r.summary}`);
  } catch (e) {
    flash(req, 'error', e.message);
  }
  res.redirect(back(period, '#adjust'));
});

router.post(`${BASE}/adjust/:id/undo`, (req, res) => {
  const period = pickPeriod(req);
  try {
    const a = ADJ.undoAdjustment(period, req.params.id, req.user?.full_name || req.user?.username);
    audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `تراجع عن تعديل مسير ${fmtPeriod(period)}: ${a.name} (${ADJ.KINDS[a.kind]?.label || a.kind})` });
    flash(req, 'success', `تم التراجع عن تعديل «${a.name}»`);
  } catch (e) {
    flash(req, 'error', e.message);
  }
  res.redirect(back(period, '#adjust'));
});

// ---------- مسير الشهر ----------
router.post(`${BASE}/run/create`, (req, res) => {
  const period = pickPeriod(req);
  const r = S.createRun(period);
  if (!r.created) flash(req, 'error', 'مسير هذا الشهر موجود');
  else {
    const n = S.linesOf(period).length;
    flash(req, 'success', `أُنشئ مسير ${fmtPeriod(period)}: ${n} موظفة${r.prev ? ` (من مسير ${fmtPeriod(r.prev)})` : ''}${r.dropped.length ? `، خرجت ${r.dropped.length} انتهى عقدها` : ''}${r.added.length ? `، أُضيفت ${r.added.length} جديدة` : ''}`);
    audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `إنشاء مسير رواتب ${fmtPeriod(period)} (${n} موظفة)` });
  }
  res.redirect(back(period, '#run'));
});

router.post(`${BASE}/run/delete`, (req, res) => {
  const period = pickPeriod(req);
  S.deleteRun(period);
  ADJ.clearAdjustments(period); // تعديلات المسير المحذوف لا يُتراجع عنها بعد إعادة إنشائه
  audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `حذف مسير رواتب ${fmtPeriod(period)} من النظام` });
  flash(req, 'success', 'حُذف مسير الشهر من النظام (ملفات سطح المكتب لم تتغير)');
  res.redirect(back(period));
});

router.post(`${BASE}/run/refresh`, (req, res) => {
  const period = pickPeriod(req);
  S.refreshRun(period);
  flash(req, 'success', 'حُدّثت رواتب وبدلات وبيانات بنك موظفات الشهر من السجل');
  res.redirect(back(period, '#run'));
});

/** حفظ مدخلات الشهر لكل الموظفات: الأيام، الإضافي، طبيعة العمل، الحسميات، التأمينات، القسم والمدينة، ترتيب البنك */
router.post(`${BASE}/run/save`, (req, res) => {
  const period = pickPeriod(req);
  if (!S.runOf(period)) return res.redirect(back(period));
  const b = req.body || {};
  let n = 0;
  tx(() => {
    for (const l of S.linesOf(period)) {
      const k = (f) => b[`${f}_${l.national_id}`];
      if (k('days') === undefined) continue;
      const days = Math.max(0, Math.min(30, num0(k('days')) || 0));
      const nature = num0(k('nature')); const part = num0(k('part'));
      const insO = numOrNull(k('ins')); const sanO = numOrNull(k('saned'));
      putIfChanged(period, l, {
        days, ot: num0(k('ot')), nature, part_deduct: part, extra_deduct: num0(k('extra')), note: str(k('note'), 200) || null,
        ins_override: insO, saned_override: sanO, leaving: k('leaving') ? 1 : 0, bank_sort: numOrNull(k('bank')) ?? l.bank_sort,
        prorate_ins: k('prorate') ? 1 : 0,
      });
      // البدلات والحسميات الثابتة والتأمينات الثابتة تتكرر كل شهر: تُحفظ في سجل الموظفة أيضاً
      if (nature !== (l.nature || 0) || part !== (l.part_deduct || 0)) upsertEmployee(l.national_id, { nature, part_deduct: part });
      if (insO !== l.ins_override || sanO !== l.saned_override) S.setExt(l.national_id, { ins_override: insO, saned_override: sanO });
      const sec = str(k('section'), 20); const city = normCity(str(k('city'), 40));
      const cur = placementFor(l.national_id, period); const e = employeeById(l.national_id);
      if (sec && (sec !== (cur?.section || '') || city !== (cur?.city || ''))) {
        if (!e.section && !e.city) upsertEmployee(l.national_id, { section: sec, city: city || null });
        else if (sec === e.section && city === (e.city || '')) q.run('DELETE FROM employee_month WHERE national_id = ? AND period = ?', l.national_id, period);
        else setPlacement(l.national_id, period, { section: sec, city, note: 'تعديل في مسير الشهر' });
      }
      n += 1;
    }
    S.renumberBank(period);
  });
  audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `تعديل مدخلات مسير ${fmtPeriod(period)} (${n} موظفة)` });
  flash(req, 'success', 'حُفظت مدخلات الشهر');
  res.redirect(back(period, '#run'));
});
function putIfChanged(period, l, f) {
  const ch = Object.fromEntries(Object.entries(f).filter(([k, v]) => String(v ?? '') !== String(l[k] ?? '')));
  if (Object.keys(ch).length) S.putLine(period, l.national_id, ch);
}

router.post(`${BASE}/run/exact`, (req, res) => {
  const period = pickPeriod(req);
  const nid = str(req.body.nid, 20);
  const l = q.get('SELECT bank_exact FROM payroll_lines WHERE period = ? AND national_id = ?', period, nid);
  if (l) S.putLine(period, nid, { bank_exact: l.bank_exact ? 0 : 1 });
  res.redirect(back(period, '#gaps'));
});

router.post(`${BASE}/line/add`, (req, res) => {
  const period = pickPeriod(req);
  const e = employeeById(str(req.body.nid, 20));
  if (e && S.runOf(period)) {
    const ls = S.linesOf(period);
    const m = S.masterFields(e);
    const maxSort = Math.max(0, ...ls.filter((l) => l.sheet === m.sheet).map((l) => l.sort || 0));
    const hire = !!(e.start_date && e.start_date.slice(0, 7) === period);
    S.putLine(period, e.national_id, { ...m, sort: maxSort + 1, bank_sort: ls.length + 1, days: daysInPeriod(period, { start: e.start_date, end: e.end_date }), ot: 0, extra_deduct: 0, prorate_ins: hire ? 1 : 0, leaving: e.end_date?.slice(0, 7) === period ? 1 : 0 });
    flash(req, 'success', `أُضيفت «${e.name_ar}» لمسير الشهر`);
  }
  res.redirect(back(period, '#run'));
});

router.post(`${BASE}/line/remove`, (req, res) => {
  const period = pickPeriod(req);
  const nid = str(req.body.nid, 20);
  q.run('DELETE FROM payroll_lines WHERE period = ? AND national_id = ?', period, nid);
  S.renumberBank(period);
  flash(req, 'success', 'أُزيلت من مسير هذا الشهر فقط');
  res.redirect(back(period, '#run'));
});

// ---------- إنشاء الملفات ----------
const TEMPLATES = { msir: /^مسير الرواتب لشهر.*\.xlsx$/i, bayan: /^بيان رواتب الموظفات.*\.xlsx$/i };
const TEMPLATE_FILE = (kind) => path.join(config.dataDir, 'statements', 'payroll', `${kind}-template.xlsx`);
/** قالب تنسيق الملف: ملف الشهر السابق من مجلد سطح المكتب، وإلا آخر ملف xlsx رُفع في خطوة الاستيراد */
function fileTemplate(kind, period) {
  const p = config.monthlyDir ? findInSalaryFolder(shiftPeriod(period, -1), TEMPLATES[kind]) : null;
  if (p) return { name: path.basename(p), buf: fs.readFileSync(p) };
  const t = TEMPLATE_FILE(kind);
  return fs.existsSync(t) ? { name: (fs.existsSync(`${t}.name`) ? fs.readFileSync(`${t}.name`, 'utf8').trim() : '') || 'ملف الشهر السابق', buf: fs.readFileSync(t) } : null;
}
function keepTemplate(kind, f) {
  if (!f || !/\.xlsx$/i.test(f.name)) return;
  try { fs.mkdirSync(path.dirname(TEMPLATE_FILE(kind)), { recursive: true }); fs.writeFileSync(TEMPLATE_FILE(kind), f.buf); fs.writeFileSync(`${TEMPLATE_FILE(kind)}.name`, f.name); } catch (e) { console.error('keep template', kind, e); }
}
/** يبني الملف بتنسيق الشهر السابق، وإن تعذّر فبالتنسيق الافتراضي مع رسالة */
function withTemplate(req, kind, label, period, fill) {
  const tpl = fileTemplate(kind, period);
  if (!tpl) return null;
  try { return { buf: fill(tpl.buf), name: tpl.name }; } catch (e) {
    console.error('payroll template', kind, e);
    flash(req, 'error', `تعذّر استخدام تنسيق «${tpl.name}» لـ${label}: ${e.message} — أُنشئ بالتنسيق الافتراضي`);
    return null;
  }
}
router.post(`${BASE}/build`, (req, res) => {
  const period = pickPeriod(req);
  if (!S.runOf(period)) { flash(req, 'error', 'أنشئي مسير الشهر أولاً'); return res.redirect(back(period)); }
  const lines = S.runView(period);
  if (!lines.length) { flash(req, 'error', 'مسير الشهر فارغ'); return res.redirect(back(period)); }
  const names = fileNames(period);
  // المسير والبيان بنفس تنسيق ملفي الشهر السابق إن وُجدا، وإلا بالتنسيق الافتراضي
  const tm = withTemplate(req, 'msir', 'المسير', period, (buf) => fillMsirTemplate(buf, period, lines));
  const tb = withTemplate(req, 'bayan', 'البيان', period, (buf) => fillBayanTemplate(buf, period, lines).buf);
  const msir = stashOutput('payroll', period, names.msir, tm?.buf || buildMsir(period, lines));
  const bank = stashOutput('payroll', period, names.bank, buildBank(lines));
  const bayan = stashOutput('payroll', period, names.bayan, tb?.buf || buildBayan(period, lines).buf);
  const fmtNote = [tm && `المسير بتنسيق «${tm.name}»`, tb && `البيان بتنسيق «${tb.name}»`].filter(Boolean).join('، ');
  q.run(`UPDATE payroll_runs SET out_msir = ?, out_bank = ?, out_bayan = ?, built_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE period = ?`, msir, bank, bayan, period);
  audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `إنشاء ملفات رواتب ${fmtPeriod(period)}` });
  flash(req, 'success', `جُهّزت الملفات الثلاثة${fmtNote ? ` (${fmtNote})` : ''} — راجعيها ثم احفظيها في سطح المكتب`);
  res.redirect(back(period, '#outputs'));
});

router.get(`${BASE}/out/:id`, (req, res) => {
  const o = getOutput(req.params.id);
  if (!o || o.kind !== 'payroll' || !fs.existsSync(o.stored)) return res.status(404).render('error', { title: 'غير موجود', message: 'الملف غير موجود، أعيدي إنشاء الملفات.' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', contentDisposition('attachment', o.name));
  res.send(fs.readFileSync(o.stored));
});

router.post(`${BASE}/save-desktop`, (req, res) => {
  const period = pickPeriod(req);
  const run = S.runOf(period);
  if (!run?.out_msir) { flash(req, 'error', 'أنشئي الملفات أولاً'); return res.redirect(back(period)); }
  if (!config.monthlyDir) { flash(req, 'error', 'مجلد سطح المكتب غير محدد في إعدادات النظام'); return res.redirect(back(period, '#outputs')); }
  try {
    const done = [];
    for (const id of [run.out_msir, run.out_bank, run.out_bayan]) {
      const o = getOutput(id);
      const r = saveToSalaryFolder(period, o.name, fs.readFileSync(o.stored));
      done.push(`${o.name}${r.replaced ? ' (استُبدل، والقديم محفوظ نسخة في النظام)' : ''}`);
    }
    q.run(`UPDATE payroll_runs SET saved_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE period = ?`, period);
    audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `حفظ ملفات رواتب ${fmtPeriod(period)} في سطح المكتب` });
    flash(req, 'success', `حُفظ في مجلد رواتب ${monthName(period)}: ${done.join('، ')}`);
  } catch (e) {
    flash(req, 'error', `تعذّر الحفظ: ${e.message}`);
  }
  res.redirect(back(period, '#outputs'));
});

// ---------- سجل الموظفات ----------
router.get(`${BASE}/employee`, (req, res) => {
  const period = pickPeriod(req);
  const nid = str(req.query.nid, 20);
  const e = nid ? employeeById(nid) : null;
  if (nid && !e) return res.redirect(back(period, '#employees'));
  res.render('admin/statements/payroll-employee', {
    title: e ? `تعديل بيانات ${e.name_ar}` : 'إضافة موظفة', period, e: e || { active: 1, ins_rate: 0.1, transport: 650, payroll_sheet: SHEET_DOR, section: 'shelter' },
    ext: e ? S.extOf(e.national_id) : { aid: 0 }, sections: SECTIONS, cityOrder: CITY_ORDER, SHEET_JAM, SHEET_DOR, miss: e ? incomplete(e) : [], fmtPeriod,
  });
});

router.post(`${BASE}/employee`, (req, res) => {
  const period = pickPeriod(req);
  const b = req.body || {};
  const orig = str(b.orig, 20);
  const nid = str(b.national_id, 20).replace(/\D/g, '');
  if (!/^\d{10}$/.test(nid)) { flash(req, 'error', 'رقم الهوية لازم 10 أرقام'); return res.redirect(`${BASE}/employee?period=${period}${orig ? `&nid=${orig}` : ''}`); }
  if (orig && orig !== nid) {
    if (employeeById(nid)) { flash(req, 'error', 'رقم الهوية الجديد مسجل لموظفة أخرى'); return res.redirect(`${BASE}/employee?period=${period}&nid=${orig}`); }
    tx(() => {
      q.run('UPDATE employees SET national_id = ? WHERE national_id = ?', nid, orig);
      for (const t of ['employee_month', 'payroll_ext', 'payroll_lines']) q.run(`UPDATE ${t} SET national_id = ? WHERE national_id = ?`, nid, orig);
    });
  }
  const iban = normIban(b.iban);
  const basic = num0(b.basic);
  const fields = {
    name_ar: str(b.name_ar, 120), name_en: nameEnClean(str(b.name_en, 120)) || null, job: str(b.job, 120) || null,
    payroll_sheet: b.payroll_sheet === SHEET_JAM ? SHEET_JAM : SHEET_DOR, section: SECTIONS.some((s) => s.key === b.section) ? b.section : null,
    city: normCity(str(b.city, 40)) || null, basic, housing: str(b.housing, 20) === '' ? Math.round(basic * 15) / 100 : num0(b.housing),
    transport: num0(b.transport), nature: num0(b.nature), part_deduct: num0(b.part_deduct), ins_rate: rateOf(b.ins_rate),
    iban: iban || null, bank_code: str(b.bank_code, 8).toUpperCase() || bankFromIban(iban) || null,
    active: b.active ? 1 : 0, start_date: dateOrNull(b.start_date), end_date: dateOrNull(b.end_date), notes: str(b.notes, 300) || null,
  };
  if (!fields.name_ar) { flash(req, 'error', 'الاسم مطلوب'); return res.redirect(`${BASE}/employee?period=${period}${orig ? `&nid=${orig}` : ''}`); }
  if (!orig) {
    const max = q.get('SELECT MAX(sort) AS m FROM employees WHERE payroll_sheet = ?', fields.payroll_sheet)?.m || 0;
    fields.sort = max + 1;
  }
  upsertEmployee(nid, fields);
  S.setExt(nid, {
    aid: b.aid ? 1 : 0, ins_override: numOrNull(b.ins_override), saned_override: numOrNull(b.saned_override),
    saned_rate: str(b.saned_rate, 10) === '' ? null : rateOf(b.saned_rate, 0.0075), rotation: str(b.rotation, 200) || null, rotation_start: isValidPeriod(str(b.rotation_start, 7)) ? str(b.rotation_start, 7) : null,
  });
  // تحديث سطرها في مسير الشهر المفتوح إن وُجد
  if (q.get('SELECT 1 FROM payroll_lines WHERE period = ? AND national_id = ?', period, nid)) {
    S.refreshRun(period, nid);
    if (fields.end_date?.slice(0, 7) === period) S.putLine(period, nid, { leaving: 1, days: daysInPeriod(period, { start: fields.start_date, end: fields.end_date }) });
  }
  audit(req, { action: 'statement_payroll', entityType: 'employee', summary: `${orig ? 'تعديل' : 'إضافة'} بيانات موظفة في سجل الرواتب: ${fields.name_ar}` });
  flash(req, 'success', 'حُفظت بيانات الموظفة');
  res.redirect(back(period, '#employees'));
});

// ---------- الاستيراد من ملفات شهر سابق ----------
/** يستقبل الملفات، ويحوّل كل ملف (Excel أو Word أو PDF) إلى مصنف في f.wb، ثم fn (قد تكون async) */
function multipart(req, res, field, max, fn) {
  upload.array(field, max)(req, res, async (err) => {
    const tmp = req.files || [];
    const period = pickPeriod(req);
    try {
      if (err) { flash(req, 'error', 'تعذّر استلام الملفات'); return res.redirect(back(period)); }
      if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return res.redirect(back(period)); }
      const files = [];
      for (const f of tmp) { const name = fixName(f.originalname); const buf = fs.readFileSync(f.path); files.push({ name, buf, wb: await readTables(buf, { name }) }); }
      return await fn(period, files);
    } catch (e) {
      console.error('payroll upload', e);
      flash(req, 'error', `تعذّرت قراءة الملف: ${e.message}`);
      return res.redirect(back(period));
    } finally { cleanupTemp(tmp); }
  });
}

// الملفات الثلاثة كل واحد في خانته (msir · bank · bayan)، أو معاً في خانة files فتُعرف من أسمائها. Excel أو Word (docx) أو PDF
const IMPORT_FIELDS = [{ name: 'msir', maxCount: 1 }, { name: 'bank', maxCount: 1 }, { name: 'bayan', maxCount: 1 }, { name: 'files', maxCount: 3 }];
router.post(`${BASE}/import`, (req, res) => {
  upload.fields(IMPORT_FIELDS)(req, res, async (err) => {
    const tmp = Object.values(req.files || {}).flat();
    const period = pickPeriod(req);
    try {
      if (err) { flash(req, 'error', 'تعذّر استلام الملفات'); return res.redirect(back(period, '#import')); }
      if (!csrfOk(req)) { flash(req, 'error', 'انتهت صلاحية النموذج، حدّثي الصفحة'); return res.redirect(back(period)); }
      const src = isValidPeriod(str(req.body.src, 7)) ? str(req.body.src, 7) : shiftPeriod(period, -1);
      const got = (field) => (req.files?.[field] || []).map((f) => ({ name: fixName(f.originalname), buf: fs.readFileSync(f.path) }));
      const loose = got('files');
      const pick = (field, re, deskRe) => {
        const f = got(field)[0] || loose.find((x) => re.test(x.name));
        if (f) return f;
        const p = config.monthlyDir ? findInSalaryFolder(src, deskRe) : null;
        return p ? { name: p.split(/[\\/]/).pop(), buf: fs.readFileSync(p) } : null;
      };
      const fm = pick('msir', /مسير/, /^مسير الرواتب لشهر/); const fb = pick('bank', /بنك/, /^ملف البنك (?!للمنتهية)/); const fy = pick('bayan', /بيان/, /^بيان رواتب الموظفات/);
      if (!fm || !fb) { flash(req, 'error', `لم أجد ${!fm ? 'ملف المسير' : 'ملف البنك'} لشهر ${fmtPeriod(src)} — ارفعيه هنا`); return res.redirect(back(period, '#import')); }
      const tables = (f, opts) => readTables(f.buf, { name: f.name, ...opts });
      const msir = parseMsir(await tables(fm, { splitBy: /الجمعية|الدور/ }));
      const bank = parseBank(await tables(fb));
      const bayan = fy ? parseBayan(await tables(fy)) : [];
      if (!msir.length) { flash(req, 'error', 'لم أقرأ أي موظفة من ملف المسير (ورقتا الجمعية والدور)'); return res.redirect(back(period, '#import')); }
      if (!bank.length) { flash(req, 'error', 'لم أقرأ أي صف من ملف البنك (عمود الآيبان يبدأ بـ SA)'); return res.redirect(back(period, '#import')); }
      keepTemplate('msir', fm); keepTemplate('bayan', fy); // تنسيقهما يُستخدم لملفات الأشهر التالية
      const rows = joinImport(msir, bank, bayan);
      const id = S.putPending('import', src, { back: period, files: [fm.name, fb.name, fy?.name].filter(Boolean), rows, bank, bayan });
      return res.redirect(`${BASE}/import/${id}`);
    } catch (e) {
      console.error('payroll import', e);
      flash(req, 'error', `تعذّرت قراءة الملف: ${e.message}`);
      return res.redirect(back(period, '#import'));
    } finally { cleanupTemp(tmp); }
  });
});

router.get(`${BASE}/import/:id`, (req, res) => {
  const p = S.getPending(req.params.id, 'import');
  if (!p) return res.redirect(BASE);
  res.render('admin/statements/payroll-import', { title: 'استيراد من ملفات الشهر', p, src: p.period, sections: SECTIONS, fmtAmount, fmtPeriod, exists: !!S.runOf(p.period), roundHalfUp });
});

router.post(`${BASE}/import/:id/apply`, (req, res) => {
  const p = S.getPending(req.params.id, 'import');
  if (!p) return res.redirect(BASE);
  const { rows, bank, bayan } = p.data; const src = p.period; const b = req.body || {};
  const used = new Set(); const skipped = [];
  let n = 0;
  tx(() => {
    if (S.runOf(src)) S.deleteRun(src);
    q.run(`INSERT INTO payroll_runs (period, source) VALUES (?, 'import')`, src);
    rows.forEach((r, i) => {
      const bi = Number(str(b[`bank_${i}`], 6)); const bk = Number.isInteger(bi) && bi >= 0 ? bank[bi] : null;
      if (!bk || used.has(bi) || !/^\d{10}$/.test(String(bk.nid))) { skipped.push(r.name_ar); return; }
      used.add(bi);
      const y = r.bayan >= 0 ? bayan[r.bayan] : null;
      const section = SECTIONS.some((s) => s.key === b[`section_${i}`]) ? b[`section_${i}`] : (y?.section || null);
      const city = normCity(str(b[`city_${i}`], 40)) || null;
      const leaving = b[`leaving_${i}`] ? 1 : 0;
      const nameAr = y?.name_ar || r.name_ar;
      upsertEmployee(bk.nid, {
        name_ar: nameAr, name_en: bk.name_en, job: r.job || null, payroll_sheet: r.sheet, section, city, basic: r.basic, housing: r.housing, transport: r.transport,
        nature: r.nature || 0, part_deduct: r.part || 0, ins_rate: r.ins_rate, iban: bk.iban, bank_code: bk.bank_code, sort: r.sort, active: 1,
      });
      S.setExt(bk.nid, { aid: b[`aid_${i}`] ? 1 : 0, ins_override: r.ins_override, saned_override: r.saned_override });
      q.run('DELETE FROM employee_month WHERE national_id = ? AND period = ?', bk.nid, src);
      S.putLine(src, bk.nid, {
        ...S.masterFields(employeeById(bk.nid)), sort: r.sort, bank_sort: bk.order, days: r.days, ot: r.ot || 0, extra_deduct: 0,
        prorate_ins: r.prorate_ins || 0, leaving, bank_exact: 0,
      });
      n += 1;
    });
    S.renumberBank(src);
  });
  S.dropPending(p.id);
  audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `استيراد سجل الموظفات ومسير ${fmtPeriod(src)} من ملفات الشهر (${n} موظفة)` });
  flash(req, skipped.length ? 'error' : 'success', `استُوردت ${n} موظفة ومسير ${fmtPeriod(src)}${skipped.length ? ` — لم تُستورد ${skipped.length} بدون صف بنك: ${skipped.join('، ')}` : ''}`);
  res.redirect(back(p.data.back || shiftPeriod(src, 1), '#run'));
});

// ---------- بيان الحضور والغياب ----------
// لكل موظفة: الأساسي والبدلات (طبيعة العمل = طبيعة + خطر + تكليف، تتكرر شهرياً)، والملاحظات (خصم لمرة، إيقاف صرف، انتهاء عقد) للمراجعة قبل التطبيق.
// يُطبق على مسير الشهر المختار فقط؛ مسيرات الأشهر السابقة لا تتغير.
const ATT_ACTIONS = ['pay', 'leaving', 'stop', 'ended', 'skip'];
function attendanceDefault(a, period) {
  if (a.group) return 'skip'; // مجموعة مستقلة (مثل كفاءات المعرفة): خارج المسير
  if (!a.nid) return 'skip';
  if (a.hint.ended && a.hint.endDate && a.hint.endDate < `${period}-01`) return 'ended';
  if (a.hint.ended) return 'leaving';
  if (a.hint.stop) return 'stop';
  return 'pay';
}

router.post(`${BASE}/attendance`, (req, res) => multipart(req, res, 'files', 1, (period, files) => {
  if (!S.runOf(period)) { flash(req, 'error', 'أنشئي مسير الشهر أولاً (الخطوة 2)'); return res.redirect(back(period, '#create')); }
  if (!files.length) { flash(req, 'error', 'اختاري ملف بيان الحضور والغياب'); return res.redirect(back(period, '#attendance')); }
  const rows = parseAttendance(files[0].wb);
  if (!rows.length) { flash(req, 'error', 'لم أجد صف عناوين فيه «الاسم» و«الراتب الأساسي»'); return res.redirect(back(period, '#attendance')); }
  const lines = S.linesOf(period);
  const score = (a, l) => simAr(a.name, l.name_ar) + (Math.abs((a.basic || 0) - (l.basic || 0)) < 0.5 ? 0.15 : 0);
  const m = assign(rows, lines, score, { minScore: 0.5, margin: 0.08 });
  rows.forEach((a, i) => { a.nid = m[i].j >= 0 ? lines[m[i].j].national_id : ''; a.sure = m[i].sure && m[i].score >= 0.95; a.action = attendanceDefault(a, period); });
  const id = S.putPending('attendance', period, { file: files[0].name, rows });
  res.redirect(`${BASE}/attendance/${id}`);
}));

router.get(`${BASE}/attendance/:id`, (req, res) => {
  const p = S.getPending(req.params.id, 'attendance');
  if (!p) return res.redirect(BASE);
  const lines = S.linesOf(p.period);
  const byNid = new Map(lines.map((l) => [l.national_id, l]));
  const seen = new Set(p.data.rows.map((r) => r.nid).filter(Boolean));
  const missing = lines.filter((l) => !seen.has(l.national_id));
  res.render('admin/statements/payroll-attendance', { title: 'بيان الحضور والغياب', p, period: p.period, lines, byNid, missing, fmtAmount, fmtPeriod });
});

router.post(`${BASE}/attendance/:id/apply`, (req, res) => {
  const p = S.getPending(req.params.id, 'attendance');
  if (!p) return res.redirect(BASE);
  const period = p.period; const b = req.body || {};
  const valid = new Set(S.linesOf(period).map((l) => l.national_id));
  const done = { pay: 0, amounts: 0, deduct: 0, leaving: [], stop: [], ended: [] };
  tx(() => {
    p.data.rows.forEach((a, i) => {
      const nid = str(b[`emp_${i}`], 20);
      const action = ATT_ACTIONS.includes(b[`act_${i}`]) ? b[`act_${i}`] : 'skip';
      if (action === 'skip' || !valid.has(nid)) return;
      const e = employeeById(nid);
      if (action === 'stop' || action === 'ended') {
        q.run('DELETE FROM payroll_lines WHERE period = ? AND national_id = ?', period, nid);
        if (action === 'ended') { upsertEmployee(nid, { active: 0, end_date: dateOrNull(b[`end_${i}`]) || e?.end_date || null }); done.ended.push(a.name); } else done.stop.push(a.name);
        return;
      }
      // المبالغ من البيان تتكرر شهرياً: تُحفظ في سجل الموظفة ويُحدَّث سطر هذا الشهر منها
      if (b[`amt_${i}`]) {
        const f = { basic: a.basic, housing: a.housing, transport: a.transport, nature: a.nature };
        // فرق أقل من ريال = تقريب العرض في البيان (مثل سكن 742.5 يُكتب 743): يبقى كما في المسير
        const ch = e ? Object.fromEntries(Object.entries(f).filter(([k, v]) => Math.abs(Number(e[k] || 0) - Number(v || 0)) >= 1)) : {};
        if (Object.keys(ch).length) { upsertEmployee(nid, ch); S.refreshRun(period, nid); done.amounts += 1; }
      }
      const extra = num0(b[`ded_${i}`]); if (extra) done.deduct += 1;
      const fields = { extra_deduct: extra, note: str(b[`note_${i}`], 200) || null };
      if (action === 'leaving') {
        const end = dateOrNull(b[`end_${i}`]);
        if (end) upsertEmployee(nid, { end_date: end });
        Object.assign(fields, { leaving: 1, days: daysInPeriod(period, { start: e?.start_date, end: end || e?.end_date }) });
        done.leaving.push(a.name);
      } else done.pay += 1;
      S.putLine(period, nid, fields);
    });
    S.renumberBank(period);
  });
  S.dropPending(p.id);
  const parts = [`${done.pay + done.leaving.length} موظفة في المسير`, done.amounts ? `حُدّثت مبالغ ${done.amounts}` : '', done.deduct ? `خصم لمرة لـ ${done.deduct}` : '',
    done.leaving.length ? `ينتهي عقدها هذا الشهر: ${done.leaving.join('، ')}` : '', done.stop.length ? `لا يُصرف لها هذا الشهر: ${done.stop.join('، ')}` : '', done.ended.length ? `انتهى عقدها (أُزيلت): ${done.ended.join('، ')}` : ''].filter(Boolean);
  audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `بيان الحضور والغياب لشهر ${fmtPeriod(period)} (${p.data.file}): ${parts.join(' · ')}` });
  flash(req, 'success', `طُبق بيان الحضور على مسير ${fmtPeriod(period)}: ${parts.join(' · ')}`);
  res.redirect(back(period, '#run'));
});

// ---------- كشف العمل الإضافي ----------
router.post(`${BASE}/ot`, (req, res) => multipart(req, res, 'files', 1, (period, files) => {
  if (!S.runOf(period)) { flash(req, 'error', 'أنشئي مسير الشهر أولاً'); return res.redirect(back(period)); }
  if (!files.length) { flash(req, 'error', 'اختاري ملف كشف ساعات العمل الإضافي'); return res.redirect(back(period, '#ot')); }
  const ot = parseOvertime(files[0].wb);
  if (!ot.length) { flash(req, 'error', 'لم أجد عمود «قيمة العمل الاضافى» في الملف'); return res.redirect(back(period, '#ot')); }
  const lines = S.linesOf(period);
  const score = (o, l) => Math.max(simAr(o.name, l.name_ar), ...S.otNames(l.national_id).map((n) => (n === o.name ? 1.2 : simAr(o.name, n))));
  const m = assign(ot, lines, score, { minScore: 0.4, margin: 0.1 });
  const rows = ot.map((o, i) => ({ ...o, nid: m[i].j >= 0 ? lines[m[i].j].national_id : '', sure: m[i].sure && m[i].score >= 0.9 }));
  const id = S.putPending('ot', period, { file: files[0].name, rows });
  res.redirect(`${BASE}/ot/${id}`);
}));

router.get(`${BASE}/ot/:id`, (req, res) => {
  const p = S.getPending(req.params.id, 'ot');
  if (!p) return res.redirect(BASE);
  res.render('admin/statements/payroll-ot', { title: 'العمل الإضافي', p, period: p.period, lines: S.linesOf(p.period), fmtAmount, fmtPeriod });
});

router.post(`${BASE}/ot/:id/apply`, (req, res) => {
  const p = S.getPending(req.params.id, 'ot');
  if (!p) return res.redirect(BASE);
  const period = p.period; const b = req.body || {};
  const valid = new Set(S.linesOf(period).map((l) => l.national_id));
  const add = new Map(); let total = 0;
  p.data.rows.forEach((o, i) => {
    const nid = str(b[`emp_${i}`], 20);
    if (!valid.has(nid)) return;
    add.set(nid, (add.get(nid) || 0) + o.amount); total += o.amount;
    const names = S.otNames(nid);
    if (!names.includes(o.name)) S.setExt(nid, { ot_names: JSON.stringify([...names, o.name].slice(-5)) });
  });
  tx(() => {
    q.run('UPDATE payroll_lines SET ot = 0 WHERE period = ?', period); // يُمسح خارج الدوام ثم يُعبأ من الكشف
    for (const [nid, v] of add) S.putLine(period, nid, { ot: v });
  });
  S.dropPending(p.id);
  audit(req, { action: 'statement_payroll', entityType: 'payroll', summary: `العمل الإضافي لشهر ${fmtPeriod(period)} من الكشف: ${add.size} موظفة بمبلغ ${total}` });
  flash(req, 'success', `سُجّل خارج الدوام لـ ${add.size} موظفة بإجمالي ${fmtAmount(total)} (المبالغ اليدوية تُكتب في جدول الشهر)`);
  res.redirect(back(period, '#run'));
});

// ---------- الموظفات الجديدات من ملف بيانات الموظفات ----------
router.post(`${BASE}/hires`, (req, res) => multipart(req, res, 'files', 1, (period, files) => {
  if (!files.length) { flash(req, 'error', 'اختاري ملف بيانات الموظفات'); return res.redirect(back(period, '#hires')); }
  const rows = parseHires(files[0].wb);
  if (!rows.length) { flash(req, 'error', 'لم أجد صف عناوين فيه "الاسم" و"الهوية" في ورقة1'); return res.redirect(back(period, '#hires')); }
  for (const r of rows) r.exists = !!employeeById(r.national_id);
  const id = S.putPending('hires', period, { file: files[0].name, rows });
  res.redirect(`${BASE}/hires/${id}`);
}));

router.get(`${BASE}/hires/:id`, (req, res) => {
  const p = S.getPending(req.params.id, 'hires');
  if (!p) return res.redirect(BASE);
  res.render('admin/statements/payroll-hires', { title: 'موظفات جديدات', p, period: p.period, sections: SECTIONS, fmtAmount, fmtPeriod, SHEET_JAM, SHEET_DOR, hasRun: !!S.runOf(p.period) });
});

router.post(`${BASE}/hires/:id/apply`, (req, res) => {
  const p = S.getPending(req.params.id, 'hires');
  if (!p) return res.redirect(BASE);
  const period = p.period; const b = req.body || {};
  const added = [];
  tx(() => {
    p.data.rows.forEach((h, i) => {
      if (!b[`inc_${i}`] || !/^\d{10}$/.test(h.national_id)) return;
      const sheet = b[`sheet_${i}`] === SHEET_JAM ? SHEET_JAM : SHEET_DOR;
      const ex = employeeById(h.national_id);
      const max = q.get('SELECT MAX(sort) AS m FROM employees WHERE payroll_sheet = ?', sheet)?.m || 0;
      upsertEmployee(h.national_id, {
        name_ar: h.name_ar, name_en: h.name_en || null, iban: h.iban || null, bank_code: h.bank_code || null, basic: h.basic, housing: h.housing, transport: h.transport,
        nature: ex?.nature ?? 0, part_deduct: ex?.part_deduct ?? 0, ins_rate: rateOf(b[`rate_${i}`], 0.1), payroll_sheet: sheet,
        section: SECTIONS.some((s) => s.key === b[`section_${i}`]) ? b[`section_${i}`] : 'shelter', city: normCity(str(b[`city_${i}`], 40)) || h.city || null,
        job: str(b[`job_${i}`], 120) || h.job || ex?.job || null, start_date: h.start_date || null, active: 1, sort: ex?.sort ?? max + 1, end_date: null,
      });
      added.push(h.name_ar);
      if (S.runOf(period) && !q.get('SELECT 1 FROM payroll_lines WHERE period = ? AND national_id = ?', period, h.national_id)) {
        const e = employeeById(h.national_id); const ls = S.linesOf(period);
        const maxS = Math.max(0, ...ls.filter((l) => l.sheet === sheet).map((l) => l.sort || 0));
        const hire = !!(e.start_date && e.start_date.slice(0, 7) === period);
        S.putLine(period, e.national_id, { ...S.masterFields(e), sort: maxS + 1, bank_sort: ls.length + 1, days: daysInPeriod(period, { start: e.start_date }), ot: 0, extra_deduct: 0, prorate_ins: hire ? 1 : 0 });
      }
    });
  });
  S.dropPending(p.id);
  audit(req, { action: 'statement_payroll', entityType: 'employee', summary: `إضافة ${added.length} موظفة جديدة من ملف بيانات الموظفات (${fmtPeriod(period)})` });
  flash(req, 'success', `أُضيفت ${added.length} موظفة${S.runOf(period) ? ' إلى السجل وإلى آخر مسير الشهر' : ' إلى السجل'}`);
  res.redirect(back(period, '#run'));
});
