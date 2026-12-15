// قيد إهلاك السنة لإرساله إلى قيود، مفصلاً على الأصول: كل أصل سطر مدين (المصروف) بإهلاكه في السجل، والمجمع سطر دائن واحد لكل حساب.
// قيود لا يقبل أكثر من 100 سطر في القيد، فيُقسم على عدة قيود كلٌّ منها متوازن (dep-split.mjs).
// المسجّل مسبقاً في حساب المصروف في قيود (إهلاك تلقائي لا يُعرف أصله) يُطرح بسطر معاكس مستقل لكل حساب، ولا يُوزَّع على الأصول.
import crypto from 'node:crypto';
import { q } from './db.js';
import { splitParts } from '../public/js/dep-split.mjs';
import { netFixedAssets, activeAssets } from './fixedAssets.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// حسابات كل بند بأرقامها في دليل قيود (تُغيَّر من الصفحة، ويُحفظ آخر اختيار بعد الإرسال).
// الأجهزة تُقسم على حساباتها حسب تصنيف الأصل في السجل (match)، وما لا يطابق تصنيفاً يدخل في «آلات ومعدات» (rest).
export const DEP_LINES = [
  { key: 'furniture', grp: 'furniture', name: 'الأثاث المكتبي', expense: '41305', accum: '22501005' },
  { key: 'cars', grp: 'cars', name: 'السيارات', expense: '41304002', accum: '2250100401' },
  { key: 'machines', grp: 'equipment', name: 'الآلات والمعدات', expense: '41303001', accum: '2250100301', rest: true },
  { key: 'comm', grp: 'equipment', name: 'أجهزة الاتصال والأمن والحماية', expense: '41309', accum: '22501009', match: /اتصال/ },
  { key: 'computers', grp: 'equipment', name: 'أجهزة الحاسب الآلي وملحقاتها', expense: '41310', accum: '22501010', match: /حاسب/ },
  { key: 'hvac', grp: 'equipment', name: 'أجهزة التدفئة والتبريد والتهوية', expense: '41311', accum: '22501011', match: /تدفئ|تبريد|تكييف/ },
  { key: 'signs', grp: 'signs', name: 'اللوحات الإعلانية', expense: '41312', accum: '22501012' },
  { key: 'shelters', grp: 'shelters', name: 'تجهيزات الدور', expense: '41315', accum: '2250102' },
];

const MAP_KEY = 'qoyod_dep_accounts';
export function savedAccounts() {
  try { return JSON.parse(q.get('SELECT value FROM settings WHERE key = ?', MAP_KEY)?.value || '{}') || {}; } catch { return {}; }
}
export const saveAccounts = (lines) => q.run(
  'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  MAP_KEY, JSON.stringify({ ...savedAccounts(), ...Object.fromEntries(lines.map((l) => [l.key, { expense: l.expense, accum: l.accum }])) }),
);

/** أصول البند بإهلاكها، ومجموعها = total بالهللة. إن اختلف السجل عن النموذج يوزَّع بنسبة إهلاك كل أصل (scaled) */
function itemsOf(line, assets, depOf) {
  const items = assets.map((a) => ({ id: String(a.id), ref: a.ref || '', name: a.name, dep: depOf(a) })).filter((x) => x.dep > 0);
  const sum = r2(items.reduce((s, x) => s + x.dep, 0));
  if (!items.length) return { ...line, items: [{ id: `g_${line.key}`, ref: '', name: line.name, dep: line.sys }], scaled: false };
  if (sum === line.sys) return { ...line, items, scaled: false };
  for (const x of items) x.dep = r2(x.dep * line.sys / sum);
  const big = items.reduce((m, x) => (x.dep > m.dep ? x : m));
  big.dep = r2(big.dep + line.sys - items.reduce((s, x) => s + x.dep, 0));
  return { ...line, items: items.filter((x) => x.dep > 0), scaled: true };
}

/** إهلاك السنة في النظام لكل بند من بنود القيد؛ مجموعها = إجمالي الإهلاك في نموذج صافي الأصول بالهللة. null إن لم يوجد رصيد معتمد */
export function systemDepreciation(year) {
  const fa = netFixedAssets(year);
  if (!fa.baseline) return null;
  const assets = activeAssets();
  const depOf = (a) => r2(fa.perAsset.get(a.id)?.dep);
  const out = new Map();
  const inLine = new Map(); // أصول كل بند
  for (const row of fa.rows) {
    const mine = assets.filter((a) => a.grp === row.key);
    const defs = DEP_LINES.filter((d) => d.grp === row.key);
    if (defs.length < 2) inLine.set(defs[0]?.key || row.key, mine);
    if (!defs.length) { if (row.dep) out.set(row.key, { key: row.key, name: row.name, sys: row.dep }); continue; }
    if (defs.length === 1) { out.set(defs[0].key, { ...defs[0], sys: row.dep }); continue; }
    const sums = new Map(defs.map((d) => [d.key, 0]));
    const rest = defs.find((d) => d.rest) || defs[0];
    for (const a of mine) {
      const d = defs.find((x) => x.match?.test(a.category || '')) || rest;
      sums.set(d.key, sums.get(d.key) + depOf(a));
      inLine.set(d.key, [...(inLine.get(d.key) || []), a]);
    }
    const total = r2([...sums.values()].reduce((s, v) => s + v, 0));
    // إهلاك المجموعة معدّل يدوياً أو محسوب بالنسبة: يوزَّع بنفس نسب السجل، وفرق التقريب على أكبر بند
    const k = total > 0 ? row.dep / total : 0;
    for (const d of defs) out.set(d.key, { ...d, sys: total > 0 ? r2(sums.get(d.key) * k) : (d === rest ? row.dep : 0) });
    const diff = r2(row.dep - defs.reduce((s, d) => s + out.get(d.key).sys, 0));
    if (diff) { const big = defs.map((d) => out.get(d.key)).sort((a, b) => b.sys - a.sys)[0]; big.sys = r2(big.sys + diff); }
  }
  return { total: fa.total.dep, lines: [...out.values()].filter((l) => l.sys).map((l) => itemsOf(l, inLine.get(l.key) || [], depOf)) };
}

/** parts: القيود المرسلة [{ description, segs, debit, state: wait|sending|unknown|failed|done|deleted, id, reference }] */
function parse(e) {
  if (!e) return null;
  const lines = JSON.parse(e.lines);
  // قيد أُرسل قبل التقسيم: جزء واحد
  const parts = e.parts ? JSON.parse(e.parts) : [{ description: e.description, debit: debitTotal(lines), state: e.qoyod_entry_id ? 'done' : 'unknown', id: e.qoyod_entry_id, reference: e.reference }];
  const done = parts.filter((p) => p.state === 'done').length;
  // partial: وصل بعض القيود ونعرف أن الباقي لم يصل، فيُكمل إرساله
  return { ...e, lines, parts, done, partial: e.status === 'created' && done > 0 && done < parts.length && !parts.some((p) => ['sending', 'unknown'].includes(p.state)) };
}
/** قيد السنة القائم (مرسل، أو محاولة لم يُعرف مصيرها) */
export const currentEntry = (year) => parse(q.get(`SELECT d.*, u.full_name AS by_name FROM qoyod_dep_entries d LEFT JOIN users u ON u.id = d.user_id
  WHERE d.year = ? AND d.status IN ('pending','created','unknown','done') ORDER BY d.id DESC LIMIT 1`, year));
/** سنة سابقة لم يكتمل إرسال قيودها */
export const unfinishedBefore = (year) => q.get(`SELECT year FROM qoyod_dep_entries WHERE year < ? AND status IN ('pending','created','unknown') ORDER BY year LIMIT 1`, year)?.year;
const doneBefore = (year) => q.all(`SELECT * FROM qoyod_dep_entries WHERE year < ? AND status = 'done'`, year).map(parse);

/**
 * يجهّز بنود قيد السنة من أرصدة قيود الحالية: sys إهلاك السنة في النظام، posted المسجّل منه في قيود، due الباقي للإرسال،
 * items أصول البند (dep إهلاك الأصل، due مبلغه المقترح)، وdeduct المطروح مقابل المسجّل؛ مجموع due للأصول − deduct = due البند.
 * رصيد حساب المصروف في قيود تراكمي، فيُطرح منه ما سُجّل للسنوات السابقة المرسلة من النظام.
 */
export function prepareDepreciation(year, balances) {
  const sys = systemDepreciation(year);
  if (!sys) return null;
  const byCode = new Map(balances.map((a) => [a.code, a]));
  const byId = new Map(balances.map((a) => [String(a.id), a]));
  const saved = savedAccounts();
  const prior = new Map();
  for (const e of doneBefore(year)) for (const l of e.lines) prior.set(l.key, r2((prior.get(l.key) || 0) + l.posted + l.amount));
  const lines = sys.lines.map((l) => {
    const expense = byId.get(String(saved[l.key]?.expense)) || byCode.get(l.expense) || null;
    const accum = byId.get(String(saved[l.key]?.accum)) || byCode.get(l.accum) || null;
    const posted = r2(Math.max(0, (expense?.balance || 0) - (prior.get(l.key) || 0)));
    const left = r2(l.sys - posted);
    const notes = [];
    if (!expense || !accum) notes.push('لم يُعثر على حساب هذا البند في قيود، اختاريه');
    if (left < 0) notes.push('المسجّل في قيود أكبر من إهلاك النظام، راجعيه في قيود');
    if (expense && (prior.get(l.key) || 0) > expense.balance + 0.005) notes.push('رصيد المصروف في قيود أقل من إهلاك السنوات السابقة (ربما أُقفلت السنة)، راجعي المسجّل');
    if (l.scaled) notes.push('إهلاك المجموعة في النموذج يختلف عن مجموع السجل، فوُزّع على الأصول بنسبة إهلاكها');
    return {
      key: l.key, name: l.name, sys: l.sys, posted, due: Math.max(0, left), deduct: left > 0 ? posted : 0, expense, accum, notes,
      items: l.items.map((x) => ({ ...x, due: left > 0 ? x.dep : 0 })),
    };
  });
  const sum = (k) => r2(lines.reduce((s, l) => s + l[k], 0));
  return { year, lines, sys: sum('sys'), posted: sum('posted'), due: sum('due') };
}
/** بصمة «المسجّل في قيود»: إن تغيّرت بين فتح الصفحة والإرسال يُعاد العرض قبل الإرسال */
export const postedStamp = (p) => crypto.createHash('sha256')
  .update(p.lines.map((l) => [l.key, l.sys.toFixed(2), l.posted.toFixed(2), ...l.items.map((x) => `${x.id}=${x.dep.toFixed(2)}`)].join(':')).join('|')).digest('hex').slice(0, 24);

const usedLines = (lines) => lines.filter((l) => l.amount > 0);
const segItems = (l, s) => l.items.slice(s.from, s.to);

/** يقسم القيد على قيود لا يتجاوز كلٌّ منها 100 سطر، وكل قيد متوازن بنفسه */
export function entryParts(lines, description) {
  const byKey = new Map(lines.map((l) => [l.key, l]));
  const parts = splitParts(usedLines(lines).map((l) => ({ key: l.key, n: l.items.length, deduct: l.deduct > 0 })));
  return parts.map((segs, i) => ({
    description: parts.length > 1 ? `${description} (${i + 1} من ${parts.length})` : description,
    segs, state: 'wait', id: null, reference: null,
    debit: r2(segs.reduce((t, s) => t + segItems(byKey.get(s.key), s).reduce((u, x) => u + x.amount, 0) + (s.deduct ? byKey.get(s.key).deduct : 0), 0)),
  }));
}

/** سطور أحد القيود كما تُرسل: مدين لكل أصل، ودائن واحد لمجمع كل حساب، وطرح المسجّل مسبقاً بسطرين معاكسين */
export function entryLines(year, lines, part) {
  const segs = part.segs.map((s) => ({ ...s, l: lines.find((l) => l.key === s.key) })).map((s) => ({ ...s, items: segItems(s.l, s) }));
  const text = (x) => `إهلاك ${year} - ${x.name}${x.ref ? ` (مرجع ${x.ref})` : ''}`.slice(0, 200);
  const back = (l) => `يُطرح: إهلاك ${year} المسجّل في قيود قبل هذا القيد - ${l.name}`;
  const minus = segs.filter((s) => s.deduct);
  return [
    ...segs.flatMap((s) => s.items.map((x) => ({ account: s.l.expense, debit: x.amount, credit: 0, comment: text(x) }))),
    ...minus.map(({ l }) => ({ account: l.accum, debit: l.deduct, credit: 0, comment: back(l) })),
    ...segs.map((s) => ({ account: s.l.accum, debit: 0, credit: r2(s.items.reduce((t, x) => t + x.amount, 0)), comment: `مجمع إهلاك ${year} - ${s.l.name} (عدد الأصول: ${s.items.length})` })),
    ...minus.map(({ l }) => ({ account: l.expense, debit: 0, credit: l.deduct, comment: back(l) })),
  ];
}
/** مجموع المدين في قيود = مبالغ الأصول + المطروح (السطر المعاكس مدين على المجمع) */
export const debitTotal = (lines) => r2(lines.filter((l) => l.amount > 0).reduce((s, l) => s + (l.items ? l.items.reduce((t, x) => t + x.amount, 0) + (l.deduct || 0) : l.amount), 0));
