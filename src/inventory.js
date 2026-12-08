// منطق جرد المخزون الشهري للدور (المدن)
import { q } from './db.js';
import { currentPeriod, str, inSystemRange } from './util.js';
import { ordersCityId } from './expenses.js';

export const MAX_LINES = 400;

/** أشهر السنة: YYYY-01 .. YYYY-12 */
export function inventoryMonths(year) {
  return Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
}

/** هل يمكن إدخال جرد لهذا الشهر الآن؟ (ضمن سنوات النظام، ولم يأتِ بعد = لا) */
export function periodOpen(period) {
  return inSystemRange(period) && period <= currentPeriod();
}

/** المدن التي يحق للمستخدم إدخال جردها: المدن التي له فيها فرع واحد على الأقل. المشرف: كل المدن النشطة */
export function citiesForUser(user) {
  if (user.isAdmin) return activeDars();
  return q.all(`
    SELECT DISTINCT c.id, c.name
      FROM user_branches ub JOIN branches b ON b.id = ub.branch_id JOIN cities c ON c.id = b.city_id
     WHERE ub.user_id = ? AND b.is_active = 1 AND c.is_active = 1 AND c.id IS NOT ? AND c.name NOT LIKE '%مساعدات%' AND c.name NOT LIKE '%تطوع%'
       AND c.name <> 'دور الإيواء' AND c.name <> 'المقر الرئيسي'
     ORDER BY c.name`, user.id, ordersCityId());
}

export function canAccessCity(user, cityId) {
  return citiesForUser(user).some((c) => c.id === cityId);
}

/** الجرد الساري (غير المعاد فتحه) لمدينة وشهر */
export function activeCount(cityId, period) {
  return q.get('SELECT * FROM inventory_counts WHERE city_id = ? AND period = ? AND reopened_at IS NULL', cityId, period);
}

export function countLines(countId) {
  return q.all('SELECT * FROM inventory_lines WHERE count_id = ? ORDER BY sort, id', countId);
}

/**
 * السطور المبدئية لنموذج جرد جديد:
 * أصناف آخر جرد سابق للدار (والمتبقي فيه يصبح "بداية الشهر")، وإلا قائمة الأصناف الابتدائية للدار.
 */
export function prefillLines(cityId, period) {
  const prev = q.get(
    `SELECT id, period FROM inventory_counts WHERE city_id = ? AND period < ? AND reopened_at IS NULL ORDER BY period DESC LIMIT 1`,
    cityId, period,
  );
  if (prev) {
    return {
      source: prev.period,
      lines: countLines(prev.id).map((l) => ({ grp: l.grp || '', name: l.name, unit: l.unit, opening: fmtQty(l.remaining), carried: true })),
    };
  }
  const tpl = q.all('SELECT grp, name, unit FROM inventory_templates WHERE city_id = ? ORDER BY sort, id', cityId);
  return { source: tpl.length ? 'template' : null, lines: tpl.map((t) => ({ grp: t.grp || '', name: t.name, unit: t.unit, opening: '' })) };
}

// ---------- ترحيل المتبقي إلى بداية الشهر التالي ----------
const nk = (s) => String(s ?? '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim().toLowerCase();
/**
 * المتبقي في آخر جرد سارٍ للدار قبل الشهر: { period, of(grp, name, unit) → الكمية أو undefined }
 * المطابقة بالاسم والوحدة (والمجموعة إن تكرر الاسم)؛ صنف تغيّرت وحدته لا يُرحَّل.
 */
export function carryFrom(cityId, period) {
  const prev = q.get('SELECT id, period FROM inventory_counts WHERE city_id = ? AND period < ? AND reopened_at IS NULL ORDER BY period DESC LIMIT 1', cityId, period);
  const full = new Map(); const byName = new Map();
  if (prev) {
    for (const l of countLines(prev.id)) {
      full.set(`${nk(l.grp)}|${nk(l.name)}|${nk(l.unit)}`, l.remaining);
      const k = `${nk(l.name)}|${nk(l.unit)}`;
      byName.set(k, byName.has(k) ? undefined : l.remaining); // اسم مكرر في مجموعتين: يلزم تطابق المجموعة
    }
  }
  return {
    period: prev?.period || null,
    of: (grp, name, unit) => {
      const f = full.get(`${nk(grp)}|${nk(name)}|${nk(unit)}`);
      return f !== undefined ? f : byName.get(`${nk(name)}|${nk(unit)}`);
    },
  };
}

/** يفرض «بداية الشهر» = المتبقي في الجرد السابق للأصناف الموجودة فيه (lines أرقام، أو rows نصوص للنموذج). يُرجع عدد المرحّل */
export function applyCarry(list, carry, asText = false) {
  let n = 0;
  for (const l of list) {
    const v = l.name ? carry.of(l.grp, l.name, l.unit) : undefined;
    if (v === undefined) continue;
    l.opening = asText ? fmtQty(v) : v; l.carried = true; n++;
  }
  return n;
}

/**
 * بعد حفظ جرد شهر أو حذفه: يحدّث «بداية الشهر» في جرد الدار التالي (إن كان مُدخلاً) من المتبقي في الجرد الذي قبله.
 * @returns {{ count, period, changed: Array<{name, from, to}> } | null}
 */
export function refreshNextOpening(cityId, period, userId) {
  const next = q.get('SELECT * FROM inventory_counts WHERE city_id = ? AND period > ? AND reopened_at IS NULL ORDER BY period LIMIT 1', cityId, period);
  if (!next) return null;
  const carry = carryFrom(cityId, next.period);
  const changed = [];
  const lines = countLines(next.id).map((l) => {
    const v = carry.of(l.grp, l.name, l.unit);
    if (v === undefined || round(v) === round(l.opening)) return l;
    changed.push({ name: l.name, from: l.opening, to: v });
    return { ...l, opening: v };
  });
  if (!changed.length) return { count: next.id, period: next.period, changed };
  // الجرد المرسل لا يُغيَّر: تُغلق نسخته (تبقى محفوظة) وتحل محلها نسخة بالبداية الجديدة
  q.run("UPDATE inventory_counts SET reopened_at = ?, reopened_by = ?, reopen_reason = ?, closed_kind = 'edit' WHERE id = ?",
    new Date().toISOString(), userId, `تحدّثت «بداية الشهر» تلقائياً من المتبقي في جرد ${carry.period} (حلّت محله نسخة جديدة)`, next.id);
  const r = q.run('INSERT INTO inventory_counts (city_id, period, count_date, employee_name, cases_count, notes, submitted_by) VALUES (?,?,?,?,?,?,?)',
    next.city_id, next.period, next.count_date, next.employee_name, next.cases_count, next.notes, next.submitted_by);
  const cid = Number(r.lastInsertRowid);
  lines.forEach((l, i) => q.run('INSERT INTO inventory_lines (count_id, sort, grp, name, unit, opening, purchased, used, remaining, notes) VALUES (?,?,?,?,?,?,?,?,?,?)',
    cid, i + 1, l.grp, l.name, l.unit, l.opening, l.purchased, l.used, l.remaining, l.notes));
  return { count: cid, period: next.period, changed };
}

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
/**
 * يقرأ كمية: 3 ، 2.5 ، ٣ ، 1/2 ، 3/4 ، 1 1/2 ، 1,5
 * يُرجع null للفارغ و NaN للخطأ أو السالب.
 */
export function parseQty(v) {
  const s = str(v, 30)
    .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)))
    .replace(/[٫,،]/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
  if (s === '') return null;
  let m;
  if ((m = s.match(/^(\d+(?:\.\d+)?)$/))) return Number(m[1]);
  if ((m = s.match(/^(\d+)\s*\/\s*(\d+)$/)) && Number(m[2]) > 0) return round(Number(m[1]) / Number(m[2]));
  if ((m = s.match(/^(\d+) (\d+)\s*\/\s*(\d+)$/)) && Number(m[3]) > 0) return round(Number(m[1]) + Number(m[2]) / Number(m[3]));
  return NaN;
}

function round(n) { return Math.round(n * 1000) / 1000; }

/** 2.5 → "2.5" ، 3 → "3" */
export function fmtQty(n) {
  if (n == null || n === '') return '';
  return String(round(Number(n)));
}

/** الفرق بين المتوقع (بداية + مشتراة − مستخدمة) والمتبقي الفعلي */
export function lineDiff(l) {
  return round(l.remaining - (l.opening + l.purchased - l.used));
}

const arr = (v) => (v == null ? [] : [].concat(v));

/**
 * يقرأ سطور النموذج من الطلب ويتحقق منها.
 * @returns {{ rows: object[], lines: object[], errors: string[] }} rows = ما أدخله المستخدم كما هو (لإعادة عرضه)
 */
export function parseLines(body) {
  const names = arr(body.l_name);
  const rows = names.map((_, i) => ({
    grp: str(arr(body.l_grp)[i], 60),
    name: str(names[i], 150),
    unit: str(arr(body.l_unit)[i], 30),
    opening: str(arr(body.l_open)[i], 30),
    purchased: str(arr(body.l_buy)[i], 30),
    used: str(arr(body.l_used)[i], 30),
    remaining: str(arr(body.l_rem)[i], 30),
    notes: str(arr(body.l_notes)[i], 300),
  }));
  const errors = [];
  const lines = [];
  const seen = new Set();
  rows.forEach((r, i) => {
    const filled = r.name || r.unit || r.opening || r.purchased || r.used || r.remaining || r.notes;
    if (!filled) return; // سطر فارغ يُتجاهل
    const n = i + 1;
    if (!r.name) { errors.push(`السطر ${n}: اكتب اسم الصنف`); return; }
    if (!r.unit) errors.push(`السطر ${n} (${r.name}): اكتب الوحدة (كرتون، كيس، علبة، كيلو...)`);
    const key = `${r.grp}|${r.name}`.toLowerCase();
    if (seen.has(key)) errors.push(`السطر ${n}: الصنف "${r.name}" مكرر`);
    seen.add(key);
    const nums = {};
    for (const [k, label] of [['opening', 'بداية الشهر'], ['purchased', 'المشتراة'], ['used', 'المستخدمة'], ['remaining', 'المتبقية']]) {
      const v = parseQty(r[k]);
      if (v === null) errors.push(`السطر ${n} (${r.name}): أدخل الكمية ${label} (اكتب 0 إذا لا يوجد)`);
      else if (!Number.isFinite(v)) errors.push(`السطر ${n} (${r.name}): الكمية ${label} يجب أن تكون رقماً مثل 2 أو 0.5 أو 3/4`);
      nums[k] = v;
    }
    lines.push({ grp: r.grp || null, name: r.name, unit: r.unit, ...nums, notes: r.notes || null });
  });
  if (!lines.length && !errors.length) errors.push('أضف صنفاً واحداً على الأقل');
  if (lines.length > MAX_LINES) errors.push(`عدد الأصناف أكبر من الحد المسموح (${MAX_LINES})`);
  return { rows, lines, errors };
}

const UNIT_PATTERNS = [
  [/كرتون|كراتين/, 'كرتون'], [/كيس|اكياس|أكياس|كيستين/, 'كيس'], [/علب|علبه|علبة/, 'علبة'], [/كيلو|كجم|كغ/, 'كيلو'],
  [/جالون/, 'جالون'], [/تنك/, 'تنك'], [/درزن|دزين/, 'درزن'], [/ربط/, 'ربطة'], [/شد(ة|ه|ات|تين)/, 'شدة'], [/رول/, 'رول'],
  [/بال(ة|ه)/, 'باله'], [/صحن|صحون/, 'صحن'], [/طبق/, 'طبق'], [/ظرف|اظرف|أظرف/, 'ظرف'], [/لتر/, 'لتر'],
  [/قطع/, 'قطعة'], [/حب(ة|ه|ات|تين)/, 'حبة'],
];
/** يستخرج الوحدة من نص مثل "3 كراتين" أو "نص كيس" */
export function unitFrom(text) {
  const s = str(text, 60);
  for (const [re, unit] of UNIT_PATTERNS) if (re.test(s)) return unit;
  return null;
}

/**
 * يقرأ قائمة أصناف ملصوقة (من Google Sheets أو Excel: الأعمدة مفصولة بـ Tab، أو بعلامة |).
 * الصيغ المقبولة لكل سطر: "الصنف" ، "الصنف ⇥ الوحدة" ، "المجموعة ⇥ الصنف ⇥ الوحدة".
 * يُتجاهل عمود الترقيم في البداية وسطر العناوين. إذا كان عمود الوحدة كمية مثل "3 كراتين" تُستخرج الوحدة منه.
 */
export function parseItemList(text) {
  const items = [];
  const errors = [];
  const isNum = (s) => /^[\d٠-٩.,/\s]+$/.test(s);
  // 1) السطور كأعمدة، مع تجاهل الفارغة وسطور العناوين
  const rows = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const cols = raw.split(/\t|\|/).map((c) => c.trim());
    while (cols.length && cols[cols.length - 1] === '') cols.pop();
    if (!cols.length) return;
    if (cols.some((c) => c.includes('اسم الصنف') || c === 'الصنف' || /^الكمي(ة|ه)/.test(c))) return;
    rows.push({ cols, line: i + 1 });
  });
  // 2) هل يوجد عمود مجموعة؟ في Google Sheets خلية المجموعة مدمجة فتكون فارغة في أغلب السطور
  const blankFirst = rows.filter((r) => r.cols[0] === '').length;
  const hasGroup = rows.length > 0 && blankFirst / rows.length >= 0.3;
  let grp = '';
  for (const { cols, line } of rows) {
    let rest = cols;
    if (hasGroup) {
      if (cols[0]) grp = cols[0];
      rest = cols.slice(1);
    }
    if (rest.length > 1 && isNum(rest[0])) rest = rest.slice(1); // عمود الترقيم م
    const name = str(rest[0], 200);
    const unitSrc = rest[1] || '';
    if (!name || isNum(name)) continue;
    if (name.length > 150) { errors.push(`السطر ${line}: اسم الصنف طويل جداً`); continue; }
    // الوحدة: من عمود الكمية/الوحدة، ثم من اسم الصنف، وإلا "حبة" (تظهر في المعاينة ليراجعها المشرف)
    const fromCols = rest.slice(1).map(unitFrom).find(Boolean);
    const plain = unitSrc && unitSrc.length <= 15 && !/[\d٠-٩]/.test(unitSrc) && !/لا\s*يوجد/.test(unitSrc) ? unitSrc : null;
    const unit = fromCols || plain || unitFrom(name) || 'حبة';
    items.push({ grp: grp || null, name, unit });
  }
  return { items, errors };
}

/** ملخص جرد: عدد الأصناف، النافدة، التي فيها فرق */
export function summarize(lines) {
  return {
    items: lines.length,
    finished: lines.filter((l) => l.remaining <= 0).length,
    diffs: lines.filter((l) => Math.abs(lineDiff(l)) > 0.0001).length,
  };
}

/** الدور النشطة (كل المدن عدا مجلد أوامر الصرف) */
export function activeDars() {
  // أوامر الصرف والمساعدات الاجتماعية و"دور الإيواء" (فواتير مشتركة) ليس لها جرد مخزون
  return q.all(`SELECT id, name FROM cities WHERE is_active = 1 AND id IS NOT ? AND name NOT LIKE '%مساعدات%' AND name NOT LIKE '%تطوع%' AND name <> 'دور الإيواء' ORDER BY name`, ordersCityId());
}

// ---------- رفع جرد من ملف Excel (المشرفة) ----------
const hn = (s) => String(s ?? '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim();
const INV_COLS = [
  ['grp', /^(المجموعه|التصنيف|القسم|النوع)$/],
  ['name', /(اسم الصنف|^الصنف$|^البيان$|^الماده$|^الاسم$)/],
  ['unit', /^(الوحده|وحده القياس)$/],
  ['opening', /(بدايه الشهر|بدايه المده|اول المده|الرصيد الافتتاحي|رصيد اول|السابق)/],
  ['purchased', /(المشترا|المشتريات|الوارد|المضاف|الاضافات)/],
  ['used', /(المستخدم|المنصرف|المصروف|الاستهلاك)/],
  ['remaining', /(المتبقي|الرصيد الحالي|رصيد اخر|اخر المده|الموجود|^الكميه$|^الرصيد$|الجرد الفعلي)/],
  ['notes', /^(ملاحظات|الملاحظات)$/],
];
/**
 * يقرأ جرداً من ورقة Excel (مصفوفة صفوف): أعمدة الصنف والوحدة والكميات بأي ترتيب.
 * الأعمدة الناقصة تُكمَّل: بداية الشهر من آخر جرد للدار (أو = المتبقي)، المشتراة 0، المستخدمة = بداية + مشتراة − متبقي.
 * carry: من carryFrom (المتبقي في آخر جرد للدار، يُفرض بداية للشهر). يُرجع { rows (لنموذج الجرد), missing: [أسماء الأعمدة المكمّلة], errors }
 */
export function parseInventorySheet(aoa, carry = null) {
  const hi = aoa.slice(0, 20).findIndex((row) => row.some((c) => INV_COLS[1][1].test(hn(c))));
  if (hi < 0) return { rows: [], missing: [], errors: ['لم يُعثر في الملف على عمود «اسم الصنف» (أو «الصنف»)'] };
  const cols = {};
  aoa[hi].forEach((c, i) => { const h = hn(c); const k = INV_COLS.find(([key, re]) => cols[key] == null && re.test(h)); if (k) cols[k[0]] = i; });
  const get = (row, k) => (cols[k] == null ? '' : String(row[cols[k]] ?? '').trim());
  const qty = (v) => { const n = parseQty(v); return n == null || !Number.isFinite(n) ? null : n; };
  const has = (k) => cols[k] != null;
  const missing = [['opening', 'بداية الشهر'], ['purchased', 'المشتراة'], ['used', 'المستخدمة'], ['remaining', 'المتبقية'], ['unit', 'الوحدة']].filter(([k]) => !has(k)).map(([, l]) => l);
  const rows = [];
  let grp = '';
  for (const row of aoa.slice(hi + 1)) {
    const name = get(row, 'name');
    if (has('grp') && get(row, 'grp')) grp = get(row, 'grp'); // خلية المجموعة المدمجة تبقى للسطور بعدها
    if (!name || /^[\d٠-٩.,\s]+$/.test(name) || /^(ال)?(اجمالي|المجموع)/.test(hn(name))) continue;
    let opening = qty(get(row, 'opening')); let purchased = qty(get(row, 'purchased'));
    let used = qty(get(row, 'used')); const remaining = qty(get(row, 'remaining'));
    const unit = get(row, 'unit') || unitFrom(name) || '';
    // صنف موجود في الجرد السابق: بداية الشهر = متبقيه هناك ولو ذكر الملف غيرها
    const carried = carry ? carry.of(grp, name, unit) : undefined;
    if (carried !== undefined) opening = carried;
    else if (!has('opening')) opening = remaining;
    if (!has('purchased')) purchased = 0;
    if (!has('used') && opening != null && remaining != null) used = Math.max(0, round(opening + (purchased || 0) - remaining));
    const raw = (k, v) => (has(k) ? get(row, k) : fmtQty(v));
    rows.push({
      grp: grp || '', name: name.slice(0, 150), unit,
      opening: carried !== undefined ? fmtQty(carried) : raw('opening', opening), carried: carried !== undefined, purchased: raw('purchased', purchased), used: raw('used', used), remaining: get(row, 'remaining'),
      notes: get(row, 'notes').slice(0, 300),
    });
  }
  const errors = rows.length ? [] : ['لم تُقرأ أصناف من الملف'];
  if (rows.length > MAX_LINES) errors.push(`عدد الأصناف أكبر من الحد المسموح (${MAX_LINES})`);
  return { rows: rows.slice(0, MAX_LINES), missing, errors };
}
