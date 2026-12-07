// بيان تأمينات الموظفات: الفاتورة التفصيلية المحفوظة + بيان الشهر السابق (قالب الأقسام والترتيب والمدن) + بيان رواتب الشهر (مدن الجديدات)
// القاعدة: لا شيء يُحسب من النسب. مبلغ كل موظفة = المبلغ الإجمالي في الفاتورة (مجموع صفوف رقم هويتها) + تسوياتها المدينة،
// والإجمالي لازم يطابق «مستحقات الشهر الحالي» بالهللة.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { q, tx, db } from '../../db.js';
import { config } from '../../config.js';
import { shiftPeriod } from '../../util.js';
import { RichBook } from '../../xlsxRich.js';
import { SECTIONS, CITY_ORDER, normCity, monthName, yearOf, findInSalaryFolder, r2 } from '../common.js';
import { employeeById, upsertEmployee, setPlacement } from '../employees.js';
import { parseGosiInvoice, parseStatement, matchNames, nameKey, nameScore, dmy } from './gosi.js';

db.exec(`
CREATE TABLE IF NOT EXISTS ins_invoices (
  id INTEGER PRIMARY KEY,
  period TEXT NOT NULL,              -- شهر البيان (شهر السداد)
  invoice_period TEXT,               -- شهر الفاتورة (فترة الاشتراك)
  original_name TEXT NOT NULL,
  stored TEXT NOT NULL,              -- مسار الملف المرفوع داخل النظام
  parsed TEXT NOT NULL,              -- صفوف الفاتورة المقروءة (JSON)
  target REAL,                       -- مستحقات الشهر الحالي
  uploaded_by INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS ins_invoices_period ON ins_invoices (period, active);
-- ربط اسم في بيان الشهر السابق (بدون أرقام هوية) برقم هوية في التأمينات، بعد تأكيد المشرفة
CREATE TABLE IF NOT EXISTS ins_links (
  name_key TEXT PRIMARY KEY,
  national_id TEXT NOT NULL,
  name TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

export const SECTION_LABEL = Object.fromEntries(SECTIONS.map((s) => [s.key, s.label]));
const CITY_SECTIONS = new Set(SECTIONS.filter((s) => s.city).map((s) => s.key));
export const UNKNOWN_CITY = '؟';
export const fileName = (period) => `بيان تأمينات الموظفات ${monthName(period)}.xlsx`;
const fmt2 = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ---------- الفاتورة المرفوعة ----------
/** period: شهر البيان المختار، وإلا شهر الفاتورة + 1، وإلا fallback */
export function storeInvoice({ period, fallback, originalName, buf, userId }) {
  const parsed = parseGosiInvoice(buf);
  const dest = period || (parsed.invoicePeriod ? shiftPeriod(parsed.invoicePeriod, 1) : fallback);
  const dir = path.join(config.dataDir, 'statements', 'insurance', 'invoices');
  fs.mkdirSync(dir, { recursive: true });
  const stored = path.join(dir, `${crypto.randomUUID()}.xlsx`);
  fs.writeFileSync(stored, buf);
  let id;
  tx(() => {
    q.run('UPDATE ins_invoices SET active = 0 WHERE period = ?', dest);
    id = Number(q.run('INSERT INTO ins_invoices (period, invoice_period, original_name, stored, parsed, target, uploaded_by) VALUES (?,?,?,?,?,?,?)',
      dest, parsed.invoicePeriod, originalName, stored, JSON.stringify(parsed), parsed.target, userId ?? null).lastInsertRowid);
  });
  return { id, period: dest, parsed };
}
export function activeInvoice(period) {
  const row = q.get('SELECT * FROM ins_invoices WHERE period = ? AND active = 1 ORDER BY id DESC LIMIT 1', period);
  if (!row) return null;
  return { ...row, parsed: JSON.parse(row.parsed) };
}
export const invoiceById = (id) => q.get('SELECT * FROM ins_invoices WHERE id = ?', Number(id) || 0);
/** نقل الفاتورة لبيان شهر آخر (إذا كان شهر السداد غير المعتاد) */
export function moveInvoice(id, period) {
  tx(() => {
    q.run('UPDATE ins_invoices SET active = 0 WHERE period = ? AND id <> ?', period, id);
    q.run('UPDATE ins_invoices SET period = ?, active = 1 WHERE id = ?', period, id);
  });
}

// ---------- ملفات سطح المكتب ----------
export const prevStatementFile = (period) => findInSalaryFolder(shiftPeriod(period, -1), /^بيان تأمينات الموظفات/);
export const salaryStatementFile = (period) => findInSalaryFolder(period, /^بيان رواتب الموظفات/);
function readStatement(file) {
  if (!file) return null;
  try { return parseStatement(fs.readFileSync(file)); } catch (e) { return { error: e.message, sections: {}, order: [] }; }
}

// ---------- الربط ----------
const linksMap = () => new Map(q.all('SELECT name_key, national_id FROM ins_links').map((l) => [l.name_key, l.national_id]));
export function saveLink(name, nid) {
  q.run(`INSERT INTO ins_links (name_key, national_id, name) VALUES (?,?,?)
         ON CONFLICT(name_key) DO UPDATE SET national_id = excluded.national_id, name = excluded.name, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`, nameKey(name), String(nid), name);
}
const monthOverride = (nid, period) => q.get('SELECT section, city, note FROM employee_month WHERE national_id = ? AND period = ?', nid, period) || null;
/** تغيير قسم موظفة لهذا الشهر فقط (يبقى تعديل المدينة إن وُجد) — section فارغ يلغي تعديل القسم */
export function setMonthSection(nid, period, section, city) {
  const ex = monthOverride(nid, period);
  setPlacement(nid, period, { section: section || null, city: city !== undefined ? (city || null) : (ex?.city || null), note: ex?.note || (section ? 'بيان التأمينات' : null) });
}

/**
 * يبني البيان للمعاينة والتصدير. يُرجع null إذا لم تُرفع فاتورة للشهر.
 */
export function buildModel(period) {
  const inv = activeInvoice(period);
  if (!inv) return null;
  const P = inv.parsed;
  const warnings = [...(P.warnings || [])];

  // 1) المبالغ لكل رقم هوية (الاشتراكات + التسويات المدينة)
  const people = new Map();
  const person = (nid, name) => {
    if (!people.has(nid)) people.set(nid, { nid, name, subs: [], adjs: [], seq: people.size });
    return people.get(nid);
  };
  for (const s of P.subs) person(s.nid, s.name).subs.push(s);
  for (const a of P.adjs) person(a.nid || `بدون-هوية-${a.row}`, a.name).adjs.push(a);
  const list = [...people.values()].map((p) => {
    const base = r2(p.subs.reduce((s, x) => s + x.total, 0));
    const adj = r2(p.adjs.reduce((s, x) => s + x.total, 0));
    return { ...p, base, adj, amount: r2(base + adj), emp: employeeById(p.nid) };
  });

  // 2) بيان الشهر السابق: ربط أسمائه بأرقام الهوية
  const prevFile = prevStatementFile(period);
  const prev = readStatement(prevFile);
  if (!prevFile) warnings.push(`لم أجد «بيان تأمينات الموظفات» لشهر ${monthName(shiftPeriod(period, -1))} في مجلد رواتبه على سطح المكتب، فالأقسام والمدن تؤخذ من سجل الموظفات وبيان الرواتب`);
  else if (prev?.error) warnings.push(`تعذّرت قراءة بيان الشهر السابق: ${prev.error}`);
  const prevRows = (prev?.order || []).map((r, idx) => ({ ...r, idx }));
  const byNid = new Map(list.map((p) => [p.nid, p]));
  const assigned = new Map(); // prev idx → { nid, how }
  const taken = new Set();
  const assign = (i, nid, how) => { assigned.set(i, { nid, how }); taken.add(nid); };
  const links = linksMap();
  prevRows.forEach((r, i) => { const nid = links.get(nameKey(r.name)); if (nid && byNid.has(nid) && !taken.has(nid)) assign(i, nid, 'manual'); });
  const keyToNid = new Map();
  for (const p of list) for (const n of [p.name, p.emp?.name_ar, p.emp?.gosi_name]) if (n && !keyToNid.has(nameKey(n))) keyToNid.set(nameKey(n), p.nid);
  prevRows.forEach((r, i) => { if (assigned.has(i)) return; const nid = keyToNid.get(nameKey(r.name)); if (nid && !taken.has(nid)) assign(i, nid, 'exact'); });
  const freePrev = prevRows.filter((_, i) => !assigned.has(i));
  const freePeople = list.filter((p) => !taken.has(p.nid));
  const fuzzy = matchNames(freePrev, freePeople, { getL: (r) => r.name, getR: (p) => p.name });
  const suggestFor = new Map(); // prev idx → nid (غير مؤكد)
  freePrev.forEach((r, k) => {
    const m = fuzzy.get(k);
    if (!m) return;
    if (m.sure) assign(r.idx, freePeople[m.j].nid, 'auto');
    else suggestFor.set(r.idx, { nid: freePeople[m.j].nid, score: m.score });
  });
  const prevOf = new Map([...assigned.entries()].map(([i, a]) => [a.nid, { ...prevRows[i], how: a.how }]));

  // 3) بيان رواتب الشهر: لمدن وأقسام الجديدات ولقائمة المستبعدات
  const salFile = salaryStatementFile(period);
  const sal = readStatement(salFile);
  const salRows = sal?.order || [];
  const salOf = new Map(); const salMatched = new Set();
  const prevKeyToNid = new Map(); // اسم بيان الرواتب غالباً نفس اسم بيان التأمينات السابق
  for (const [nid, r] of prevOf) prevKeyToNid.set(nameKey(r.name), nid);
  salRows.forEach((r, i) => { const nid = prevKeyToNid.get(nameKey(r.name)) || keyToNid.get(nameKey(r.name)); if (nid && !salOf.has(nid)) { salOf.set(nid, r); salMatched.add(i); } });
  const freeSal = salRows.map((r, i) => ({ ...r, i })).filter((r) => !salMatched.has(r.i));
  const salPeople = list.filter((p) => !salOf.has(p.nid));
  const sm = matchNames(freeSal, salPeople, { getL: (r) => r.name, getR: (p) => p.name, min: 0.75 });
  freeSal.forEach((r, k) => { const m = sm.get(k); if (m && (m.sure || m.score >= 0.45)) { salOf.set(salPeople[m.j].nid, r); salMatched.add(r.i); } });

  // 4) القسم والمدينة لكل موظفة: تعديل الشهر ← بيان الشهر السابق ← سجل الموظفات ← بيان الرواتب ← دور الإيواء
  const validSection = (k) => (SECTION_LABEL[k] ? k : null);
  const rows = list.map((p) => {
    const ov = monthOverride(p.nid, period);
    const pr = prevOf.get(p.nid) || null;
    const sr = salOf.get(p.nid) || null;
    const section = validSection(ov?.section) || pr?.key || validSection(p.emp?.section) || sr?.key || 'shelter';
    let city = '';
    if (CITY_SECTIONS.has(section)) city = normCity(ov?.city || pr?.city || p.emp?.city || sr?.city || '');
    const sameSection = pr && pr.key === section;
    const adjText = p.adjs.map((a) => `تسوية التحاق بأثر رجعي عن الفترة${a.from ? ` من ${dmy(a.from)}` : ''}${a.to ? ` إلى ${dmy(a.to)}` : ''}${a.fine ? ` (منها غرامة تأخير ${fmt2(a.fine)})` : ''}: ${fmt2(a.total)}`);
    let comment = '';
    if (p.adjs.length && p.subs.length) comment = [`اشتراك الشهر: ${fmt2(p.base)}`, ...adjText.map((t) => `+ ${t}`)].join(' / ');
    else if (p.adjs.length) comment = ['لا يوجد اشتراك شهري في هذه الفاتورة', ...adjText].join(' / ');
    return {
      nid: p.nid, name: p.name, base: p.base, adj: p.adj, amount: p.amount, subs: p.subs, adjs: p.adjs, comment,
      section, city, cityUnknown: CITY_SECTIONS.has(section) && !city,
      prevName: pr?.name || '', prevCity: pr?.city || '', prevSection: pr?.key || '', prevAmount: pr?.amount ?? null, how: pr?.how || '',
      isNew: !pr, salName: sr?.name || '', overridden: !!validSection(ov?.section), moved: !!pr && !sameSection,
      // نفس القسم: ترتيب البيان السابق؛ المنقولة لقسم آخر: في آخره بترتيبها السابق؛ الجديدة: بعدها بترتيب الفاتورة
      order: pr && sameSection ? pr.idx : pr ? 1e6 + pr.idx : 2e6 + p.seq,
    };
  });

  // 5) الأقسام بترتيبها
  const sections = SECTIONS.map((s) => {
    const rs = rows.filter((r) => r.section === s.key).sort((a, b) => a.order - b.order);
    return { ...s, rows: rs, total: r2(rs.reduce((t, r) => t + r.amount, 0)) };
  });
  let no = 0;
  for (const s of sections) for (const r of s.rows) r.no = ++no;
  const total = r2(sections.reduce((t, s) => t + s.total, 0));
  const target = P.target;
  const diff = target == null ? null : r2(total - target);
  const ok = diff != null && Math.abs(diff) < 0.005;

  // 6) إجمالي المدن (جلسات الحالات للدور + موظفات الدور) بالترتيب الثابت، والمدن غير المعروفة في الآخر
  const cityMap = new Map();
  for (const s of sections.filter((x) => x.city)) for (const r of s.rows) { const c = r.city || UNKNOWN_CITY; cityMap.set(c, r2((cityMap.get(c) || 0) + r.amount)); }
  const cities = [...cityMap.keys()].sort((a, b) => {
    const ra = a === UNKNOWN_CITY ? 1000 : (CITY_ORDER.indexOf(a) < 0 ? 100 : CITY_ORDER.indexOf(a));
    const rb = b === UNKNOWN_CITY ? 1000 : (CITY_ORDER.indexOf(b) < 0 ? 100 : CITY_ORDER.indexOf(b));
    return ra - rb || a.localeCompare(b, 'ar');
  }).map((c) => ({ city: c, total: cityMap.get(c) }));
  const sec = Object.fromEntries(sections.map((s) => [s.key, s]));
  const depts = [
    { label: 'قسم الإدارة', key: 'admin', total: sec.admin.total },
    { label: 'قسم النشاط', key: 'activity', total: sec.activity.total },
    { label: 'قسم المساعدات', key: 'hq_cases', total: sec.hq_cases.total },
  ];
  const cityTableTotal = r2(cities.reduce((t, c) => t + c.total, 0) + depts.reduce((t, d) => t + d.total, 0));

  // 7) قوائم تحتاج قرارها
  const newNames = rows.filter((r) => r.isNew);
  const missing = prevRows.filter((r, i) => !assigned.has(i)).map((r) => ({ ...r, suggest: suggestFor.get(r.idx)?.nid || '' }));
  const freeNids = new Set(newNames.map((r) => r.nid));
  // اقتراح لكل اسم جديد من أسماء البيان السابق غير المربوطة
  for (const r of newNames) {
    let best = null;
    for (const m of missing) { const s = nameScore(m.name, r.name); if (s >= 0.3 && (!best || s > best.s)) best = { s, idx: m.idx }; }
    r.suggest = best ? best.idx : '';
  }
  const excluded = salRows.filter((_, i) => !salMatched.has(i));
  const unknownCities = rows.filter((r) => r.cityUnknown);
  if (target == null) warnings.push('ما لقيت «مستحقات الشهر الحالي» في الفاتورة، فلا يمكن التحقق من الإجمالي');
  const parsedTotal = r2((P.subsTotal || 0) + (P.adjsTotal || 0));
  if (target != null && Math.abs(parsedTotal - target) >= 0.005) {
    warnings.push(`مجموع الاشتراكات (${fmt2(P.subsTotal)}) والتسويات المدينة (${fmt2(P.adjsTotal)}) = ${fmt2(parsedTotal)} لا يساوي مستحقات الشهر الحالي (${fmt2(target)})${P.lateFines ? `، وفي الفاتورة غرامات تأخير سداد ${fmt2(P.lateFines)}` : ''}`);
  }
  return {
    period, month: monthName(period), year: yearOf(period), invoice: { id: inv.id, name: inv.original_name, created_at: inv.created_at, invoicePeriod: inv.invoice_period, periodText: P.periodText, dueText: P.dueText, subsCount: P.subs.length, adjsCount: P.adjs.length, subsTotal: P.subsTotal, adjsTotal: P.adjsTotal, invoiceAmount: P.invoiceAmount, lateFines: P.lateFines },
    prevFile: prevFile ? path.basename(prevFile) : '', salFile: salFile ? path.basename(salFile) : '', hasPrev: !!prev && !prev.error && prevRows.length > 0,
    sections, total, target, diff, ok, cities, depts, cityTableTotal, rows, newNames, missing, excluded, unknownCities, freeNids: [...freeNids], warnings,
    adjusted: rows.filter((r) => r.adjs.length),
  };
}

/** يحفظ في سجل الموظفات ما تأكد من الربط: اسم التأمينات دائماً، والاسم والقسم والمدينة من البيان السابق إن كانت فارغة */
export function seedEmployees(model) {
  if (!model) return 0;
  let n = 0;
  tx(() => {
    for (const r of model.rows) {
      if (r.nid.startsWith('بدون-هوية')) continue;
      const e = employeeById(r.nid);
      const f = { gosi_name: r.name };
      if (!r.isNew) {
        if (!e?.name_ar) f.name_ar = r.prevName;
        if (!e?.section) f.section = r.prevSection;
        if (!e?.city && r.prevCity) f.city = r.prevCity;
      } else {
        if (!e?.name_ar && r.salName) f.name_ar = r.salName;
        if (!e?.section && r.salName) f.section = r.section;
        if (!e?.city && r.city) f.city = r.city;
      }
      upsertEmployee(r.nid, f); n++;
    }
  });
  return n;
}

// ---------- ملف Excel ----------
const NAVY = '002060'; const FILL = 'C1E5F5';
const ACC = '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)';
const FMT = { admin: '#,##0.00', hq_cases: ACC, activity: ACC, shelter_cases: '#,##0.00', shelter: '#,##0.000' };
const ST = {
  title: { font: { b: true, sz: 9, color: NAVY }, align: { h: 'center', v: 'center', wrap: true } },
  sec1: { font: { b: true, sz: 12, color: NAVY }, border: 'thin', align: { h: 'center' } },
  sec: { font: { b: true, sz: 11, color: NAVY }, border: 'thin', align: { h: 'center' } },
  head: { font: { b: true, sz: 10, color: NAVY }, border: 'thin', align: { h: 'center' } },
  headD: { font: { b: true, sz: 10, color: NAVY }, border: 'thin', align: { h: 'right', v: 'center' } },
  headE: { font: { b: true, sz: 11, color: NAVY }, border: 'thin', align: { h: 'center', v: 'center' } },
  cell: { border: 'thin' },
  city: { border: 'thin', align: { h: 'center', v: 'center' } },
  cityQ: { border: 'thin', fill: 'FFFF00', align: { h: 'center', v: 'center' } },
  amt: (f) => ({ border: 'thin', numFmt: f, align: { h: 'right', v: 'center' } }),
  amtB: (f) => ({ font: { b: true }, border: 'thin', numFmt: f, align: { h: 'right', v: 'center' } }),
  totLabel: { font: { sz: 11, color: NAVY }, fill: FILL, border: 'thin', align: { h: 'center' } },
  grand: { font: { b: true }, fill: FILL, border: 'thin', align: { h: 'center', v: 'center' } },
};
const num = (n) => Number(Number(n).toFixed(2));

export function writeXlsx(m) {
  const wb = new RichBook({ defaultFont: { name: 'Arial', sz: 11 } });
  const sh = wb.sheet('ورقة1', { rtl: true, cols: [null, 5.63, 26.75, 11, 9] });
  sh.merge('B2:D3', `بيان بمبالغ تأمينات موظفات جمعية حماية الأسرة الأهلية عن شهر ${m.month} ${m.year} م`, ST.title);
  let r = 5;
  const totalRows = {}; let cityFrom = null; let cityTo = null;
  m.sections.forEach((s, si) => {
    const f = FMT[s.key];
    const hdr = r;
    if (s.key === 'shelter') {
      sh.merge(`B${r}:C${r}`, s.label, ST.sec);
      sh.cell(`D${r}`, 0, ST.sec); sh.cell(`E${r}`, '-', ST.city);
    } else {
      sh.merge(`B${r}:D${r}`, s.label, si === 0 ? ST.sec1 : ST.sec);
      if (s.key === 'shelter_cases') sh.cell(`E${r}`, 'المدينة', ST.headE);
    }
    sh.height(r, si === 0 ? 15.75 : 15);
    r++;
    if (si === 0) {
      sh.cell(`B${r}`, 'م', ST.head).cell(`C${r}`, 'الإسم', ST.head).cell(`D${r}`, 'الراتب ', ST.headD);
      r++;
    }
    const first = r;
    if (s.key === 'shelter_cases') cityFrom = first;
    for (const row of s.rows) {
      sh.cell(`B${r}`, row.no, ST.cell).cell(`C${r}`, row.name, ST.cell);
      if (row.subs.length && row.adjs.length) sh.cell(`D${r}`, { f: [num(row.base), ...row.adjs.map((a) => num(a.total))].join('+'), v: row.amount }, ST.amt(f));
      else sh.cell(`D${r}`, row.amount, ST.amt(f));
      if (row.comment) sh.comment(`D${r}`, row.comment);
      if (s.city) {
        if (row.city) sh.cell(`E${r}`, row.city, ST.city);
        else { sh.cell(`E${r}`, UNKNOWN_CITY, ST.cityQ); sh.comment(`E${r}`, 'المدينة غير معروفة — حدديها في صفحة بيان التأمينات في النظام'); }
      }
      r++;
    }
    const last = s.rows.length ? r - 1 : null;
    if (s.key === 'shelter') cityTo = last || hdr;
    const from = s.key === 'shelter' ? hdr : first;
    const to = last || (s.key === 'shelter' ? hdr : first);
    sh.merge(`B${r}:C${r}`, 'الإجمالي', ST.totLabel);
    sh.cell(`D${r}`, last || s.key === 'shelter' ? { f: `SUM(D${from}:D${to})`, v: s.total } : 0, ST.amtB(f));
    if (s.city) sh.cell(`E${r}`, '-', ST.city);
    sh.height(r, s.key === 'shelter' ? 24 : 15);
    totalRows[s.key] = r;
    r++;
  });
  // إجمالي الرواتب
  sh.merge(`B${r}:C${r}`, 'إجمالي الرواتب', ST.grand);
  sh.cell(`D${r}`, { f: SECTIONS.map((s) => `D${totalRows[s.key]}`).join('+'), v: m.total }, ST.amt(FMT.shelter));
  sh.cell(`E${r}`, '-', ST.city);
  sh.height(r, 20.25);
  r += 2;
  // إجمالي التأمينات حسب المدينة
  sh.merge(`B${r}:D${r}`, 'إجمالي التأمينات حسب المدينة', ST.sec1); sh.height(r, 15.75); r++;
  sh.cell(`B${r}`, 'م', ST.head).cell(`C${r}`, 'المدينة / القسم', ST.head).cell(`D${r}`, 'الإجمالي', ST.headD); r++;
  const tFirst = r; let n = 0;
  const a = cityFrom || totalRows.shelter_cases; const b = cityTo || totalRows.shelter;
  for (const c of m.cities) {
    sh.cell(`B${r}`, ++n, ST.cell).cell(`C${r}`, c.city, c.city === UNKNOWN_CITY ? { ...ST.cell, fill: 'FFFF00' } : ST.cell);
    sh.cell(`D${r}`, { f: `SUMIF($E$${a}:$E$${b},C${r},$D$${a}:$D$${b})`, v: c.total }, ST.amt(ACC));
    r++;
  }
  for (const d of m.depts) {
    sh.cell(`B${r}`, ++n, ST.cell).cell(`C${r}`, d.label, ST.cell);
    sh.cell(`D${r}`, { f: `D${totalRows[d.key]}`, v: d.total }, ST.amt(ACC));
    r++;
  }
  sh.merge(`B${r}:C${r}`, 'الإجمالي', ST.grand);
  sh.cell(`D${r}`, { f: `SUM(D${tFirst}:D${r - 1})`, v: m.cityTableTotal }, ST.amt('#,##0.00'));
  sh.height(r, 20.25);
  return wb.build();
}
