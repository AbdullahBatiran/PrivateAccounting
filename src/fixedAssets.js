// الأصول الثابتة: سجل الأصول، والإهلاك بالقسط الثابت، ونموذج "صافي الأصول الثابتة" لكل سنة
// الأرصدة تبدأ من رصيد مُعتمد (إيضاح القوائم المالية لسنة)، ثم تُرحَّل سنة بسنة:
//   الإضافات = أصول السجل المشتراة في السنة (إهلاكها من شهر الشراء)، والاستبعادات = أصول السجل المستبعدة في السنة،
//   وإهلاك رصيد أول المدة = مجموع إهلاك أصوله في السجل إن كان السجل يغطيه كاملاً، وإلا: النسبة × (تكلفة أول المدة − المستبعد − تكلفة أصول مهلكة بالكامل)، بحد أقصى صافي القيمة.
import { q, db } from './db.js';
import { similarity } from './assetReport.js';

db.exec(`
CREATE TABLE IF NOT EXISTS fixed_asset_groups (
  key TEXT PRIMARY KEY, name TEXT NOT NULL, rate REAL NOT NULL DEFAULT 0, full_dep_cost REAL NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS fixed_asset_opening (
  year INTEGER NOT NULL, grp TEXT NOT NULL, cost REAL NOT NULL DEFAULT 0, accum REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (year, grp)
);
CREATE TABLE IF NOT EXISTS fixed_asset_dep_override (
  year INTEGER NOT NULL, grp TEXT NOT NULL, dep REAL NOT NULL, PRIMARY KEY (year, grp)
);
CREATE TABLE IF NOT EXISTS fixed_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT, name TEXT NOT NULL, barcode TEXT, category TEXT, grp TEXT NOT NULL,
  depreciable INTEGER NOT NULL DEFAULT 1, purchase_date TEXT, dep_start TEXT, cost REAL NOT NULL DEFAULT 0,
  location TEXT, disposed_date TEXT, notes TEXT, entry_id INTEGER REFERENCES expense_entries(id),
  created_by INTEGER, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT, deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS fixed_assets_grp ON fixed_assets(grp) WHERE deleted_at IS NULL;
`);
// مجمع إهلاك الأصل القديم من كشف قيود (تقرير الأصول): asset_code كود الأصل في قيود، open_accum مجمع إهلاكه في 31/12/open_year
{
  const cols = new Set(q.all('PRAGMA table_info(fixed_assets)').map((c) => c.name));
  for (const [name, type] of [['asset_code', 'TEXT'], ['open_accum', 'REAL'], ['open_year', 'INTEGER']]) {
    if (!cols.has(name)) db.exec(`ALTER TABLE fixed_assets ADD COLUMN ${name} ${type}`);
  }
}

// مجموعات إيضاح القوائم المالية ونسب الإهلاك (كما في قوائم 2025)
export const DEFAULT_GROUPS = [
  { key: 'land', name: 'أراضي', rate: 0 },
  { key: 'furniture', name: 'أثاث مكتبي', rate: 10 },
  { key: 'cars', name: 'سيارات', rate: 20 },
  { key: 'equipment', name: 'أجهزة وآلات وعدد', rate: 10 },
  { key: 'signs', name: 'لوحات إعلانية', rate: 10 },
  { key: 'shelters', name: 'تجهيز الدور', rate: 15 },
];
{
  const ins = db.prepare('INSERT OR IGNORE INTO fixed_asset_groups (key, name, rate, sort) VALUES (?,?,?,?)');
  DEFAULT_GROUPS.forEach((g, i) => ins.run(g.key, g.name, g.rate, i + 1));
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const normA = (s) => String(s ?? '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim();
const yearOf = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? Number(d.slice(0, 4)) : null);

export const groups = () => q.all('SELECT * FROM fixed_asset_groups ORDER BY sort, key');

/** مجموعة الأصل من تصنيفه في السجل (تصنيفات قيود) */
export function groupOf(category, name = '') {
  const t = normA(`${category} ${name}`);
  if (/ارض|اراضي/.test(normA(category))) return 'land';
  if (/سيار|اتوبيس|حافله|باص/.test(t)) return 'cars';
  if (/لوح|دعايه|اعلان/.test(normA(category))) return 'signs';
  if (/تجهيز.*(الدور|دار)|تحسين.*مبان/.test(normA(category))) return 'shelters';
  if (/اثاث|مفروشات/.test(normA(category))) return 'furniture';
  return 'equipment';
}

/** الرصيد المعتمد الذي يبدأ منه الترحيل: آخر سنة قبل السنة المطلوبة لها أرصدة مدخلة */
export function baselineFor(year) {
  const y = q.get('SELECT MAX(year) AS y FROM fixed_asset_opening WHERE year < ?', year)?.y;
  if (!y) return null;
  return { year: y, rows: new Map(q.all('SELECT * FROM fixed_asset_opening WHERE year = ?', y).map((r) => [r.grp, r])) };
}
export const baselineYears = () => q.all('SELECT DISTINCT year FROM fixed_asset_opening ORDER BY year').map((r) => r.year);

export const activeAssets = () => q.all('SELECT * FROM fixed_assets WHERE deleted_at IS NULL ORDER BY grp, COALESCE(purchase_date, \'\'), id');

/** إهلاك أصل (مشترى بعد سنة الرصيد المعتمد) في سنة: من شهر بداية الإهلاك، بالقسط الثابت، بحد أقصى التكلفة */
function assetDepTable(a, rate, toYear) {
  const start = a.dep_start || a.purchase_date;
  const out = new Map();
  if (!a.depreciable || !rate || !/^\d{4}-\d{2}/.test(start || '')) return out;
  const sy = Number(start.slice(0, 4)); const sm = Number(start.slice(5, 7));
  const dy = yearOf(a.disposed_date);
  // مجمع حددته المشرفة لهذا الأصل في 31/12 من سنة (open_year): إهلاك تلك السنة = المجمع المحدد − ما قبله
  const keepYear = KEEP_ACCUM.test(a.notes || '') && a.open_accum != null && a.open_year >= sy ? a.open_year : null;
  let acc = 0;
  for (let y = sy; y <= toYear; y++) {
    if (dy && y >= dy) break; // لا إهلاك في سنة الاستبعاد وما بعدها
    const months = y === sy ? 13 - sm : 12;
    const d = y === keepYear ? r2(Math.min(a.open_accum, a.cost) - acc) : r2(Math.min(a.cost * (rate / 100) * (months / 12), a.cost - acc));
    if (d <= 0) break;
    acc = r2(acc + d); out.set(y, d);
  }
  return out;
}
export function assetAccum(a, rate, year) {
  let s = 0; for (const [y, d] of assetDepTable(a, rate, year)) if (y <= year) s += d;
  return r2(s);
}

/**
 * إهلاك أصل قديم (ضمن الرصيد المعتمد) له مجمع إهلاك من كشف قيود في 31/12/open_year:
 * يكمل بالقسط الثابت سنة كاملة كل سنة بعدها (نسبة مجموعته × التكلفة)، بحد أقصى صافي القيمة، ولا إهلاك من سنة الاستبعاد.
 * @returns {{dep, accum, nbv} | null} (يضاف إليها prior في netFixedAssets)
 */
export function oldAssetDep(a, rate, year) {
  if (a.open_accum == null || !a.open_year || year < a.open_year) return null;
  const dy = yearOf(a.disposed_date);
  let acc = r2(a.open_accum); let dep = null;
  // أصل مهلك بالكامل بقيمة دفترية 1 ريال (طريقة قيود): يبقى الريال ولا يُهلك
  const floor = r2(a.cost - a.open_accum) === 1 ? 1 : 0;
  for (let y = a.open_year + 1; y <= year; y++) {
    const d = (!a.depreciable || !rate || (dy && y >= dy)) ? 0 : r2(Math.max(0, Math.min(a.cost * (rate / 100), a.cost - acc - floor)));
    acc = r2(acc + d); if (y === year) dep = d;
  }
  return { dep, accum: acc, nbv: r2(a.cost - acc) };
}

/**
 * الأصول القديمة لمجموعة (المشتراة حتى سنة الرصيد المعتمد) إن كان السجل يغطي رصيدها كاملاً: لكل أصل مجمع إهلاك من كشف قيود،
 * ومجموع تكلفتها لا يقل عن تكلفة الرصيد المعتمد. عندها يؤخذ إهلاك المجموعة من السجل أصلاً أصلاً (المهلك بالكامل لا يُهلك مرة أخرى)،
 * فيتطابق النموذج مع السجل. وإلا يُرجع null ويُحسب بنسبة المجموعة من التكلفة.
 */
function coveredOldAssets(mine, baseYear, baseCost) {
  const old = mine.filter((a) => (yearOf(a.purchase_date) || 0) <= baseYear && !((yearOf(a.disposed_date) || 9999) <= baseYear));
  if (!old.length || !old.every((a) => a.open_accum != null && a.open_year && a.open_year <= baseYear)) return null;
  return old.reduce((s, a) => s + a.cost, 0) >= baseCost - 1 ? old : null;
}

/**
 * نموذج صافي الأصول الثابتة لسنة: سطر لكل مجموعة + الإجمالي.
 * @returns {{ year, baseline, rows: [...], total, perAsset: Map }} أو { year, baseline: null } إن لم يُدخل رصيد معتمد
 */
export function netFixedAssets(year) {
  const base = baselineFor(year);
  if (!base) return { year, baseline: null, rows: [], total: null, perAsset: new Map() };
  const gs = groups();
  const assets = activeAssets();
  const overrides = new Map(q.all('SELECT * FROM fixed_asset_dep_override').map((o) => [`${o.year}:${o.grp}`, o.dep]));
  const after = (a) => (yearOf(a.purchase_date) || 0) > base.year; // أضيف بعد الرصيد المعتمد
  let open = new Map(gs.map((g) => [g.key, { cost: r2(base.rows.get(g.key)?.cost), accum: r2(base.rows.get(g.key)?.accum) }]));
  let rows = [];
  const covered = new Map(gs.map((g) => [g.key, coveredOldAssets(assets.filter((a) => a.grp === g.key), base.year, r2(base.rows.get(g.key)?.cost))]));
  for (let y = base.year + 1; y <= year; y++) {
    rows = gs.map((g) => {
      const o = open.get(g.key);
      const mine = assets.filter((a) => a.grp === g.key);
      const added = mine.filter((a) => yearOf(a.purchase_date) === y);
      const disposed = mine.filter((a) => yearOf(a.disposed_date) === y && (yearOf(a.purchase_date) || 0) <= y);
      const additions = r2(added.reduce((s, a) => s + a.cost, 0));
      // المستبعد من رصيد أول المدة (قبل الرصيد المعتمد): مجمع إهلاكه بنسبة مجمع المجموعة
      const oldDisposed = disposed.filter((a) => !after(a));
      const oldDispCost = r2(oldDisposed.reduce((s, a) => s + a.cost, 0));
      const ratio = o.cost > 0 ? Math.min(1, o.accum / o.cost) : 0;
      const fromRegister = covered.get(g.key);
      const oldDispAccum = fromRegister ? r2(oldDisposed.reduce((s, a) => s + (oldAssetDep(a, g.rate, y - 1)?.accum || 0), 0)) : oldDispCost * ratio;
      const newDisposed = disposed.filter((a) => after(a) && yearOf(a.purchase_date) < y);
      const disposals = r2(disposed.reduce((s, a) => s + a.cost, 0));
      const dispAccum = r2(oldDispAccum + newDisposed.reduce((s, a) => s + assetAccum(a, g.rate, y - 1), 0));
      // إهلاك رصيد أول المدة (الأصول القديمة) + إهلاك أصول السجل المضافة بعد الرصيد المعتمد
      const oldCost = r2(o.cost - mine.filter((a) => after(a) && (yearOf(a.purchase_date) || 0) < y && !((yearOf(a.disposed_date) || 9999) < y)).reduce((s, a) => s + a.cost, 0));
      const oldAccum = r2(o.accum - mine.filter((a) => after(a) && (yearOf(a.purchase_date) || 0) < y && !((yearOf(a.disposed_date) || 9999) < y)).reduce((s, a) => s + assetAccum(a, g.rate, y - 1), 0));
      const oldBase = Math.max(0, oldCost - oldDispCost - (g.full_dep_cost || 0));
      const oldNbv = Math.max(0, (oldCost - oldAccum) - (oldDispCost - oldDispAccum));
      const depOld = r2(Math.min(fromRegister ? fromRegister.reduce((s, a) => s + (oldAssetDep(a, g.rate, y)?.dep || 0), 0) : oldBase * (g.rate / 100), oldNbv));
      const depNew = r2(mine.filter((a) => after(a)).reduce((s, a) => s + (assetDepTable(a, g.rate, y).get(y) || 0), 0));
      const calc = r2(depOld + depNew);
      const ov = overrides.get(`${y}:${g.key}`);
      const dep = ov != null ? r2(ov) : calc;
      const costEnd = r2(o.cost + additions - disposals);
      const accumEnd = r2(o.accum + dep - dispAccum);
      return {
        key: g.key, name: g.name, rate: g.rate, costOpen: o.cost, additions, disposals, costEnd,
        accumOpen: o.accum, dep, depCalc: calc, overridden: ov != null, fromRegister: !!fromRegister, dispAccum, accumEnd,
        nbvEnd: r2(costEnd - accumEnd), nbvOpen: r2(o.cost - o.accum), addedCount: added.length, disposedCount: disposed.length,
      };
    });
    open = new Map(rows.map((r) => [r.key, { cost: r.costEnd, accum: r.accumEnd }]));
  }
  const sum = (k) => r2(rows.reduce((s, r) => s + r[k], 0));
  const total = Object.fromEntries(['costOpen', 'additions', 'disposals', 'costEnd', 'accumOpen', 'dep', 'dispAccum', 'accumEnd', 'nbvEnd', 'nbvOpen'].map((k) => [k, sum(k)]));
  // لكل أصل مضاف بعد الرصيد المعتمد: إهلاك السنة ومجمعه وصافي قيمته
  const rateOf = new Map(gs.map((g) => [g.key, g.rate]));
  const perAsset = new Map(assets.filter(after).map((a) => {
    const t = assetDepTable(a, rateOf.get(a.grp) || 0, year);
    const acc = assetAccum(a, rateOf.get(a.grp) || 0, year);
    const dep = r2(t.get(year) || 0);
    return [a.id, { prior: r2(acc - dep), dep, accum: acc, nbv: r2(a.cost - acc) }];
  }));
  // الأصول القديمة التي لها مجمع إهلاك من كشف قيود
  for (const a of assets) {
    if (after(a)) continue;
    const p = oldAssetDep(a, rateOf.get(a.grp) || 0, year);
    // إهلاك الأعوام السابقة = مجمع الإهلاك حتى نهاية السنة السابقة (من كشف قيود + ما بعده)
    if (p) perAsset.set(a.id, { ...p, prior: r2(p.accum - (p.dep || 0)), old: true });
  }
  return { year, baseline: base.year, rows, total, perAsset };
}

/**
 * مطابقة السجل مع القوائم المالية لكل مجموعة:
 *   base: الرصيد المعتمد في 31/12 من سنة الأساس مقابل أصول السجل القائمة في ذلك التاريخ،
 *   end: النموذج في نهاية السنة مقابل أصول السجل القائمة (المستبعدة حتى نهاية السنة لا تدخل).
 * الفرق (diff) = القوائم − السجل: مبلغ لا يُعرف أصله، ويظهر سطراً مستقلاً ولا يُوزَّع على الأصول.
 */
export function registerMatch(fa) {
  if (!fa.baseline) return null;
  const base = baselineFor(fa.year);
  const assets = activeAssets();
  const gone = (a, y) => (yearOf(a.disposed_date) || 9999) <= y;
  const pack = (cost, prior, dep) => ({ cost: r2(cost), prior: r2(prior), dep: r2(dep), accum: r2(prior + dep), nbv: r2(cost - prior - dep) });
  const minus = (x, y) => Object.fromEntries(Object.keys(x).map((k) => [k, r2(x[k] - y[k])]));
  const rows = fa.rows.map((row) => {
    const mine = assets.filter((a) => a.grp === row.key);
    const b = mine.filter((a) => (yearOf(a.purchase_date) || 0) <= base.year && !gone(a, base.year));
    const now = mine.filter((a) => (yearOf(a.purchase_date) || 0) <= fa.year && !gone(a, fa.year));
    const sum = (list, f) => list.reduce((s, a) => s + (f(a) || 0), 0);
    const o = base.rows.get(row.key) || { cost: 0, accum: 0 };
    const baseNote = pack(o.cost, o.accum, 0); const baseReg = pack(sum(b, (a) => a.cost), sum(b, (a) => a.open_accum), 0);
    const form = pack(row.costEnd, row.accumEnd - row.dep, row.dep);
    const reg = pack(sum(now, (a) => a.cost), sum(now, (a) => fa.perAsset.get(a.id)?.prior), sum(now, (a) => fa.perAsset.get(a.id)?.dep));
    return { key: row.key, name: row.name, count: now.length, base: { note: baseNote, reg: baseReg, diff: minus(baseNote, baseReg) }, end: { form, reg, diff: minus(form, reg) } };
  });
  const gones = assets.filter((a) => gone(a, fa.year));
  return { baseYear: base.year, rows, disposed: gones.map((a) => ({ grp: a.grp, cost: a.cost })) };
}

// ---------- استيراد سجل الأصول من Excel (نفس أعمدة تصدير قيود: الرقم المرجعي، اسم الأصل، تصنيف الأصل، ...) ----------
const COLS = {
  ref: /الرقم المرجعي/, name: /^اسم الاصل/, barcode: /^باركود الاصل$/, category: /تصنيف/, depreciable: /قابل للاهلاك/,
  purchase: /تاريخ الشراء/, depStart: /بدايه الاهلاك/, cost: /سعر الشراء|التكلفه/, location: /الموقع/, notes: /ملاحظات|^اخر$/,
};
function toIso(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}
/** يقرأ صفوف السجل من مصفوفة الورقة (aoa) */
export function parseRegister(aoa) {
  const hi = aoa.findIndex((r) => r.some((c) => COLS.name.test(normA(c))) && r.some((c) => COLS.cost.test(normA(c))));
  if (hi < 0) return null;
  const head = aoa[hi].map((c) => normA(c));
  const col = Object.fromEntries(Object.entries(COLS).map(([k, re]) => [k, head.findIndex((h) => re.test(h))]));
  const get = (r, k) => (col[k] >= 0 ? r[col[k]] : '');
  const out = [];
  for (const r of aoa.slice(hi + 1)) {
    const name = String(get(r, 'name') ?? '').replace(/\s+/g, ' ').trim();
    if (!name) continue;
    const category = String(get(r, 'category') ?? '').trim();
    out.push({
      ref: String(get(r, 'ref') ?? '').trim() || null, name, barcode: String(get(r, 'barcode') ?? '').trim() || null, category,
      grp: groupOf(category, name), depreciable: !/^لا$/.test(String(get(r, 'depreciable') ?? '').trim()) && groupOf(category, name) !== 'land' ? 1 : 0,
      purchase_date: toIso(get(r, 'purchase')), dep_start: toIso(get(r, 'depStart')), cost: r2(get(r, 'cost')),
      location: String(get(r, 'location') ?? '').trim() || null,
    });
  }
  return out;
}
/** يضيف أصول السجل أو يحدّثها (حسب الرقم المرجعي)؛ لا يمس تاريخ الاستبعاد والملاحظات المكتوبة في النظام، ولا المجموعة إن لم يتغير التصنيف */
export function importRegister(rows, userId) {
  let added = 0; let updated = 0;
  const now = new Date().toISOString();
  for (const a of rows) {
    const ex = a.ref ? q.get('SELECT id FROM fixed_assets WHERE ref = ? AND deleted_at IS NULL', a.ref) : null;
    if (ex) {
      q.run(`UPDATE fixed_assets SET name = ?, barcode = ?, grp = CASE WHEN category IS ? THEN grp ELSE ? END, category = ?, depreciable = ?, purchase_date = COALESCE(?, purchase_date),
               dep_start = COALESCE(?, dep_start), cost = ?, location = COALESCE(?, location), updated_at = ? WHERE id = ?`,
      a.name, a.barcode, a.category, a.grp, a.category, a.depreciable, a.purchase_date, a.dep_start, a.cost, a.location, now, ex.id);
      updated++;
    } else {
      q.run(`INSERT INTO fixed_assets (ref, name, barcode, category, grp, depreciable, purchase_date, dep_start, cost, location, created_by)
             VALUES (?,?,?,?,?,?,?,?,?,?,?)`, a.ref, a.name, a.barcode, a.category, a.grp, a.depreciable, a.purchase_date, a.dep_start, a.cost, a.location, userId ?? null);
      added++;
    }
  }
  return { added, updated };
}

/**
 * يطابق صفوف "تقرير الأصول" من قيود مع أصول السجل ويسجّل لكل أصل: كوده في قيود، تاريخ التشغيل (بداية الإهلاك)،
 * ومجمع إهلاكه في 31/12/year. المطابقة: بكود قيود إن سبق تسجيله، وإلا بالتكلفة نفسها (بالهللة) ثم بأقرب اسم.
 * لا يغيّر الاسم ولا التكلفة ولا المجموعة.
 * @returns {{ matched: Array<{asset, row}>, unmatched: Array<row> }}
 */
export function matchAssetReport(rows) {
  const pool = activeAssets();
  const used = new Set();
  const matched = []; const unmatched = [];
  // الصفوف ذات المرشح الأقل أولاً حتى لا يأخذ صف أصلاً هو الوحيد لصف آخر
  const cands = (row) => pool.filter((a) => !used.has(a.id) && Math.abs(a.cost - row.cost) < 0.005);
  const byCode = (row) => (row.code ? pool.find((a) => !used.has(a.id) && a.asset_code === row.code) : null);
  const order = rows.map((row, i) => ({ row, i, n: byCode(row) ? 0 : cands(row).length })).sort((x, y) => x.n - y.n || x.i - y.i);
  for (const { row } of order) {
    let a = byCode(row);
    if (!a) {
      const list = cands(row).map((c) => ({ c, s: similarity(c.name, row.name) })).sort((x, y) => y.s - x.s);
      if (list.length && (list[0].s >= 0.3 || (list.length === 1 && list[0].s >= 0.15))) a = list[0].c;
    }
    if (a) { used.add(a.id); matched.push({ asset: a, row }); } else unmatched.push(row);
  }
  return { matched, unmatched };
}

/** علامة في ملاحظات الأصل: مجمع إهلاكه محدد بقرار المشرفة */
export const KEEP_ACCUM_NOTE = '[مجمع الإهلاك بقرار المشرفة]';
const KEEP_ACCUM = /\[مجمع الإهلاك بقرار المشرفة\]/;
export function applyAssetReport(matched, year) {
  const now = new Date().toISOString();
  let changed = 0;
  for (const { asset: a, row } of matched) {
    if (KEEP_ACCUM.test(a.notes || '')) continue; // مجمع حددته المشرفة يدوياً: لا يُستبدل بإعادة الاستيراد
    const same = a.asset_code === row.code && a.open_year === year && r2(a.open_accum) === r2(row.accum) && (!row.start || a.dep_start === row.start);
    if (same) continue;
    q.run(`UPDATE fixed_assets SET asset_code = ?, dep_start = COALESCE(?, dep_start), purchase_date = COALESCE(purchase_date, ?),
             open_accum = ?, open_year = ?, updated_at = ? WHERE id = ?`, row.code, row.start, row.start, r2(row.accum), year, now, a.id);
    changed++;
  }
  return changed;
}
