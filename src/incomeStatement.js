// قائمة الدخل الشهرية لدور الإيواء: الإيرادات من المستخلصات (بعد الخصم) والمصروفات من برنامج قيود (قراءة فقط)
// المصروفات: سطور قيود اليومية التي عليها مشروع الدار وحسابها من المصروفات، مصنفة على بنود قائمة الدخل
import { q, tx } from './db.js';
import { DARS } from './cases.js';

// ---------- قيود: قراءة فقط ----------
const QOYOD_BASE = () => (process.env.QOYOD_BASE_URL || 'https://api.qoyod.com/2.0').replace(/\/+$/, '');
/** طلب قراءة من قيود: GET فقط، ولا توجد في هذا الملف أي دالة تكتب أو تعدّل في قيود */
async function qoyodGet(path) {
  const key = (process.env.QOYOD_API_KEY || '').trim();
  if (!key) throw new Error('مفتاح قيود غير موجود في ملف .env');
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(`${QOYOD_BASE()}${path}`, { method: 'GET', headers: { 'API-KEY': key, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (res.status === 401 || res.status === 403) throw Object.assign(new Error('قيود رفض المفتاح'), { fatal: true });
      if (!res.ok) throw new Error(`قيود رد بالخطأ ${res.status}`);
      return await res.json();
    } catch (e) { last = e; if (e.fatal) break; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); }
  }
  throw last;
}

export const CATEGORIES = ['رواتب و تأمينات', 'إعاشة / كسوة / مستلزمات', 'صيانة / أمن و سلامة', 'كهرباء / هاتف / أنترنت / مياه', 'إيجار / فنادق', 'مواصلات / محروقات', 'حراسات أمنية', 'مصروفات عامة', 'تأثيث', 'انتداب / سفر'];

/** بند قائمة الدخل لسطر قيد: من الحساب أولاً، ثم من نص التعليق والوصف */
export function classify(code, text) {
  const c = String(code || ''); const t = String(text || '');
  if (['42301009', '42301010', '42301016'].includes(c)) return 'كهرباء / هاتف / أنترنت / مياه';
  if (c === '42301011') return 'مواصلات / محروقات';
  if (c === '42301012') return 'انتداب / سفر';
  if (['42301001', '42301002', '42301006', '42301013', '42301014', '42301017'].includes(c) || c.startsWith('411')) return 'رواتب و تأمينات';
  if (c === '42102007') return /حراس|الصقور|الكاسرة|أمنية/.test(t) ? 'حراسات أمنية' : 'رواتب و تأمينات';
  if (/تأثيث|تاثيث|أثاث|اثاث|مفروشات/.test(t)) return 'تأثيث';
  if (/صيانة|أمن و ?سلامة|امن و ?سلامة|طفايات|سباك|تكييف|مكيف/.test(t)) return 'صيانة / أمن و سلامة';
  if (/إيجار|ايجار|فندق|الفندقية|شقق/.test(t)) return 'إيجار / فنادق';
  if (/مواصلات|اوبر|أوبر|كريم|وقود|بنزين|محروقات/.test(t)) return 'مواصلات / محروقات';
  if (/انتداب|سفر|تذاكر طيران/.test(t)) return 'انتداب / سفر';
  if (/كهرباء|مياه|هاتف|انترنت|إنترنت/.test(t)) return 'كهرباء / هاتف / أنترنت / مياه';
  if (c === '42102006' || /إعاشة|اعاشة|مستلزمات|كسوة|تموينات/.test(t)) return 'إعاشة / كسوة / مستلزمات';
  return 'مصروفات عامة';
}

/** اسم المدينة في قائمة الدخل من اسم الدار (في قيود أو في تقرير الحالات) */
export function cityOf(name) {
  const n = String(name || '').replace(/^دار\s+/, '').replace(/ه$/, 'ة').trim();
  return { سكاكا: 'الجوف', القريات: 'الجوف', أبها: 'عسير', بيشة: 'عسير' }[n] || n;
}
export const CITIES = [...new Set(DARS.map(cityOf))];

const commentText = (c) => (Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.comment || x?.body || x?.text || '')).join(' ') : String(c || ''));
const getSync = () => { try { return JSON.parse(q.get("SELECT value FROM settings WHERE key = 'qoyod_income_sync'")?.value || '{}'); } catch { return {}; } };
const setSync = (v) => q.run("INSERT INTO settings (key, value) VALUES ('qoyod_income_sync', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(v));
export const syncStatus = () => ({ ...getSync(), running: !!running });

let running = null;
/**
 * يقرأ قيود اليومية لسنة من قيود (GET فقط) ويحفظ سطور مصروفات الدور محلياً، مصنفة.
 * يعمل في الخلفية؛ syncStatus() يعرض الحالة.
 */
export function syncYear(year) {
  if (running) return running;
  const accounts = new Map((JSON.parse(q.get("SELECT value FROM settings WHERE key = 'qoyod_accounts'")?.value || '{}').list || []).map((a) => [a.id, a]));
  const projects = new Map((JSON.parse(q.get("SELECT value FROM settings WHERE key = 'qoyod_accounts'")?.value || '{}').projects || []).map((p) => [p.id, p.name]));
  setSync({ ...getSync(), started: new Date().toISOString(), year, error: null });
  running = (async () => {
    try {
      const entries = [];
      for (let page = 1; page <= 60; page++) {
        const d = await qoyodGet(`/journal_entries?q[date_gteq]=${year}-01-01&q[date_lteq]=${year}-12-31&page=${page}`);
        entries.push(...(d.journal_entries || []));
        if (page >= (d.pagination?.totalPages || 1)) break;
      }
      const rows = [];
      for (const e of entries) {
        for (const [side, lines] of [['D', e.debit_amounts || []], ['C', e.credit_amounts || []]]) {
          lines.forEach((l, i) => {
            const proj = l.project_id || e.project_id;
            const a = accounts.get(l.account_id);
            if (!proj || !a || a.type !== 'Expense') return;
            const text = `${commentText(l.all_comments)} ${e.description || ''}`.replace(/\s+/g, ' ').trim();
            rows.push([e.id, side, i, e.date, proj, projects.get(proj) || '', l.account_id, String(a.code), a.name, (side === 'D' ? 1 : -1) * Number(l.amount || 0), classify(a.code, text), text.slice(0, 300)]);
          });
        }
      }
      tx(() => {
        q.run('DELETE FROM qoyod_lines WHERE date BETWEEN ? AND ?', `${year}-01-01`, `${year}-12-31`);
        for (const r of rows) q.run('INSERT OR REPLACE INTO qoyod_lines (entry_id, side, idx, date, project_id, project_name, account_id, account_code, account_name, amount, category, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', ...r);
      });
      setSync({ at: new Date().toISOString(), year, entries: entries.length, lines: rows.length, error: null });
    } catch (e) {
      setSync({ ...getSync(), error: e.message || 'تعذّرت القراءة من قيود' });
    } finally { running = null; }
  })();
  return running;
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * قائمة الدخل لسنة: لكل مدينة ولكل شهر الإيراد (من المستخلصات بعد الخصم) والمصروف (من قيود) والصافي،
 * وتفصيل المصروفات حسب البند. revenueFor(period) يُرجع إيراد الشهر من تقرير الحالات أو null.
 */
export function incomeStatement(year, revenueFor) {
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
  const cities = new Map(CITIES.map((c) => [c, { city: c, rev: Array(12).fill(0), exp: Array(12).fill(0), cats: Object.fromEntries(CATEGORIES.map((k) => [k, 0])) }]));
  const city = (name) => { if (!cities.has(name)) cities.set(name, { city: name, rev: Array(12).fill(0), exp: Array(12).fill(0), cats: Object.fromEntries(CATEGORIES.map((k) => [k, 0])) }); return cities.get(name); };
  // الإيرادات: صافي كل منطقة (بعد الخصم) يتوزع على دورها بنسبة إيراد أيامها
  const fixed = Array(12).fill(0); const hasRevenue = Array(12).fill(false);
  months.forEach((p, m) => {
    const rev = revenueFor(p);
    if (!rev) return;
    hasRevenue[m] = true;
    fixed[m] = rev.totals.fixedNet;
    for (const reg of rev.regions) {
      const gross = reg.dars.reduce((s, d) => s + d.amount, 0);
      for (const d of reg.dars) city(cityOf(d.dar)).rev[m] += gross ? (d.amount / gross) * reg.net : 0;
    }
  });
  // المصروفات من قيود
  for (const l of q.all('SELECT date, project_name, amount, category FROM qoyod_lines WHERE date BETWEEN ? AND ?', `${year}-01-01`, `${year}-12-31`)) {
    const m = Number(l.date.slice(5, 7)) - 1;
    const c = city(cityOf(l.project_name));
    c.exp[m] += l.amount;
    c.cats[l.category] = (c.cats[l.category] || 0) + l.amount;
  }
  const list = [...cities.values()].map((c) => {
    c.rev = c.rev.map(r2); c.exp = c.exp.map(r2);
    for (const k of Object.keys(c.cats)) c.cats[k] = r2(c.cats[k]);
    return { ...c, net: c.rev.map((v, i) => r2(v - c.exp[i])), revTotal: r2(c.rev.reduce((s, v) => s + v, 0)), expTotal: r2(c.exp.reduce((s, v) => s + v, 0)) };
  }).map((c) => ({ ...c, netTotal: r2(c.revTotal - c.expTotal) }))
    .sort((a, b) => b.revTotal - a.revTotal || b.expTotal - a.expTotal);
  const sumM = (f) => months.map((_, i) => r2(list.reduce((s, c) => s + f(c)[i], 0)));
  const rev = sumM((c) => c.rev); const exp = sumM((c) => c.exp);
  const fixedTotal = r2(fixed.reduce((s, v) => s + v, 0));
  const revTotal = r2(rev.reduce((s, v) => s + v, 0)); const expTotal = r2(exp.reduce((s, v) => s + v, 0));
  return {
    year, months, cities: list, hasRevenue, sync: syncStatus(),
    totals: {
      rev, exp, fixed: fixed.map(r2), net: months.map((_, i) => r2(rev[i] + fixed[i] - exp[i])),
      revTotal, expTotal, fixedTotal, netTotal: r2(revTotal + fixedTotal - expTotal),
      cats: Object.fromEntries(CATEGORIES.map((k) => [k, r2(list.reduce((s, c) => s + (c.cats[k] || 0), 0))])),
    },
  };
}
