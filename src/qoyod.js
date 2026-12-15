// الربط مع برنامج قيود (Qoyod): إرسال قيد يدوي لكل عملية صرف من التقرير المالي، بنفس شكل "قيد يدوي جديد" في قيود.
// المفتاح يُقرأ من ملف .env (QOYOD_API_KEY) ولا يُخزَّن في قاعدة البيانات ولا يظهر في أي صفحة.
// الربط يعمل فقط إذا شغّله المشرف من صفحة "الربط مع قيود"، ويمكن إيقافه في أي وقت.
import { q } from './db.js';
import { norm } from './expenses.js';

export const QOYOD_BASE = (process.env.QOYOD_BASE_URL || 'https://api.qoyod.com/2.0').replace(/\/+$/, '');
/** صفحة القيود اليدوية في قيود (لإرفاق الملفات يدوياً: واجهة قيود البرمجية لا تستقبل مرفقات القيود) */
export const QOYOD_APP_ENTRIES = 'https://app.qoyod.com/tenant/manual_journal_entries';
const KEYS = { enabled: 'qoyod_enabled', map: 'qoyod_map', accounts: 'qoyod_accounts', memory: 'qoyod_memory' };

export const hasKey = () => !!(process.env.QOYOD_API_KEY || '').trim();

function getSetting(key, fallback) {
  const v = q.get('SELECT value FROM settings WHERE key = ?', key)?.value;
  if (v == null) return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}
function setSetting(key, value) {
  q.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
}

export const isEnabled = () => hasKey() && getSetting(KEYS.enabled, false) === true;
export const setEnabled = (on) => setSetting(KEYS.enabled, !!on);

/**
 * قوالب القيود: لكل نوع عملية قيد جاهز ببنوده (الحساب، مدين أو دائن، الموقع، المشروع، التعليق لكل بند)،
 * يُعبّأ منه "قيد يدوي جديد" عند الإرسال، والمبلغ والتاريخ والوصف من التقرير المالي.
 * المشروع في البند: '' = مشروع الدار تلقائياً، 'none' = بدون مشروع، أو رقم مشروع محدد.
 */
export const TEMPLATES = {
  purchase: { title: 'مشتريات الدور وأوامر الصرف', hint: 'نوع المصروف: قيود يومية', debitHint: 'حساب المصروف', creditHint: 'البنك' },
  custody: { title: 'فواتير العهد', hint: 'ما ترفعه الدور في مجلد العهد', debitHint: 'حساب المصروف', creditHint: 'عهدة الدار' },
  aid: { title: 'المساعدات الاجتماعية', hint: 'نوع المصروف: مساعدات إجتماعية', debitHint: 'حساب المساعدات', creditHint: 'البنك' },
  asset: { title: 'شراء أصول', hint: 'نوع المصروف: أصول', debitHint: 'حساب الأصل', creditHint: 'البنك' },
};

const cleanLine = (l) => ({
  side: l.side === 'credit' ? 'credit' : 'debit',
  account: l.account || null,
  inventory: l.inventory || null,
  project: l.project === 'none' ? 'none' : (l.project || ''),
  comment: l.comment || '',
});

export function getMap() {
  const m = getSetting(KEYS.map, {});
  const templates = {};
  for (const k of Object.keys(TEMPLATES)) {
    const t = m.templates?.[k] || {};
    let lines = Array.isArray(t.lines) ? t.lines.map(cleanLine) : null;
    if (!lines) {
      // الشكل القديم (حساب مدين + حساب دائن + موقع ومشروع للقيد كله) → بندان
      const common = { inventory: t.inventory || null, project: t.project || '', comment: t.comment || '' };
      lines = [cleanLine({ side: 'debit', account: t.debit, ...common }), cleanLine({ side: 'credit', account: t.credit, ...common })];
    }
    if (!lines.some((l) => l.side === 'debit')) lines.unshift(cleanLine({ side: 'debit' }));
    if (!lines.some((l) => l.side === 'credit')) lines.push(cleanLine({ side: 'credit' }));
    templates[k] = { lines };
  }
  return { templates, projects: m.projects || {} };
}
export const setMap = (m) => setSetting(KEYS.map, m);

/** قالب السطر: العهد حسب الفرع أو النوع «العهد»، والباقي حسب نوع المصروف */
export function templateKey(row) {
  if (/عهد/.test(row.branch || '') || row.type === 'العهد') return 'custody';
  if (/مساعد/.test(row.type || '') || /مساعدات/.test(row.city || '')) return 'aid';
  if (/أصول|اصول/.test(row.type || '')) return 'asset';
  return 'purchase';
}

/** آخر حساب مدين استُخدم لنفس اسم الصرف (يُقترح تلقائياً في المرة القادمة) */
const memKey = (name) => norm(String(name || '').replace(/\s*\(.*$/, '')); // "إعاشة دار الرياض (شركة نودا)" → "اعاشه دار الرياض"
export function rememberDebit(name, accountId) {
  const k = memKey(name);
  if (!k) return;
  const mem = getSetting(KEYS.memory, {});
  mem[k] = accountId;
  setSetting(KEYS.memory, mem);
}
const rememberedDebit = (name) => getSetting(KEYS.memory, {})[memKey(name)] || null;

/** دليل الحسابات والمواقع والمشاريع المحفوظة آخر مرة (حتى لا نطلبها من قيود مع كل صفحة) */
export function cachedAccounts() {
  const c = getSetting(KEYS.accounts, {});
  return { list: c.list || [], inventories: c.inventories || [], projects: c.projects || [], at: c.at || null };
}

/** ambiguous = لا نعرف هل نُفّذ الطلب في قيود (انقطاع أو مهلة أو خطأ خادم أثناء إنشاء/تعديل) */
export class QoyodError extends Error {
  constructor(message, { ambiguous = false } = {}) { super(message); this.ambiguous = ambiguous; }
}

async function call(method, path, body, { allow404 = false, timeout = 20000 } = {}) {
  const key = (process.env.QOYOD_API_KEY || '').trim();
  if (!key) throw new QoyodError('مفتاح قيود غير موجود في ملف .env');
  let res;
  try {
    res = await fetch(`${QOYOD_BASE}${path}`, {
      method,
      headers: { 'API-KEY': key, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw new QoyodError(e.name === 'TimeoutError' ? `قيود لم يرد خلال ${timeout / 1000} ثانية` : 'تعذّر الاتصال ببرنامج قيود (تأكدي من الإنترنت)', { ambiguous: method !== 'GET' });
  }
  let text;
  try { text = await res.text(); } catch { throw new QoyodError('انقطع الاتصال أثناء رد قيود', { ambiguous: method !== 'GET' }); }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* ليس JSON */ }
  if (allow404 && res.status === 404) return null;
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new QoyodError('قيود رفض المفتاح: تأكدي من نسخه كاملاً، أو أنشئي مفتاحاً جديداً');
    throw new QoyodError(`قيود رفض الطلب (${res.status}): ${errorText(data) || text.slice(0, 200) || 'بدون تفاصيل'}`, { ambiguous: method !== 'GET' && res.status >= 500 });
  }
  return data;
}

function errorText(data) {
  if (!data || typeof data !== 'object') return '';
  const e = data.errors ?? data.error ?? data.message;
  if (!e) return '';
  if (typeof e === 'string') return e;
  if (Array.isArray(e)) return e.map(String).join('، ');
  return Object.entries(e).map(([k, v]) => `${k}: ${[].concat(v).join(' ')}`).join('، ');
}

/** كل صفحات قائمة من قيود */
async function listAll(path, key, pageSize) {
  const out = [];
  for (let page = 1; page <= 30; page++) {
    const data = await call('GET', page === 1 ? path : `${path}?page=${page}`, null, { allow404: true });
    if (!data) break;
    const items = Array.isArray(data) ? data : data[key] || data.data || [];
    out.push(...items);
    const p = data.pagination;
    if (p ? !(p.next_page || (p.total_pages && page < p.total_pages)) : items.length < pageSize) break;
  }
  return out;
}

/** يجلب دليل الحسابات والمواقع والمشاريع من قيود ويحفظها */
export async function refreshAccounts() {
  const raw = await listAll('/accounts', 'accounts', 500);
  const list = raw.filter((a) => !a.status || a.status === 'Active').map((a) => ({
    id: a.id,
    code: a.code ?? a.account_code ?? a.number ?? '',
    name: a.name_ar || a.arabic_name || a.name || a.name_en || '',
    type: a.type || a.account_type || '',
  })).filter((a) => a.id != null)
    .sort((x, y) => String(x.code).localeCompare(String(y.code), 'en', { numeric: true }));
  // المواقع والمشاريع اختيارية: إن لم تتوفر في الحساب لا يتوقف الربط
  const optional = async (fn) => { try { return await fn(); } catch { return []; } };
  const inventories = (await optional(() => listAll('/inventories', 'inventories', 100)))
    .map((i) => ({ id: i.id, name: i.ar_name || i.name || `موقع ${i.id}` }));
  const projects = (await optional(() => listAll('/projects', 'projects', 100)))
    .map((p) => ({ id: p.id, name: p.name || p.reference || `مشروع ${p.id}`, reference: p.reference || '' }));
  const out = { list, inventories, projects, at: new Date().toISOString() };
  setSetting(KEYS.accounts, out);
  // ربط كل دار بمشروعها بالاسم تلقائياً (مثل "دار جده" ↔ "دار جدة") إن لم يُحدَّد
  const map = getSetting(KEYS.map, {});
  map.projects = map.projects || {};
  for (const c of q.all('SELECT id, name FROM cities')) {
    if (map.projects[c.id]) continue;
    const p = projects.find((x) => norm(x.name) === norm(c.name));
    if (p) map.projects[c.id] = p.id;
  }
  setSetting(KEYS.map, map);
  return out;
}

/** أرصدة الحسابات الآن في قيود (قراءة فقط): [{ id, code, name, type, balance }] */
export async function accountBalances() {
  const raw = await listAll('/accounts', 'accounts', 500);
  return raw.filter((a) => a.id != null && (!a.status || a.status === 'Active')).map((a) => ({
    id: a.id, code: String(a.code ?? ''), name: a.name_ar || a.name || a.name_en || '', type: a.type || '', balance: Number(a.balance) || 0,
  }));
}

/** الحسابات مجمّعة حسب النوع لقوائم الاختيار (المصروفات أولاً) */
export const TYPE_LABELS = { Expense: 'المصروفات', Asset: 'الأصول (البنوك والعهد)', Liability: 'الخصوم', Revenue: 'الإيرادات', Equity: 'حقوق الملكية' };
export function accountGroups(list) {
  const groups = Object.keys(TYPE_LABELS).map((t) => ({ label: TYPE_LABELS[t], items: list.filter((a) => a.type === t) }));
  const other = list.filter((a) => !TYPE_LABELS[a.type]);
  if (other.length) groups.push({ label: 'أخرى', items: other });
  return groups.filter((g) => g.items.length);
}

/**
 * قيد مقترح لسطر من التقرير المالي: بنود القالب، أول بند مدين وأول بند دائن يأخذان مبلغ العملية،
 * وباقي البنود تبدأ بصفر لتُكتب مبالغها. مشروع البند: المحدد في القالب أو مشروع الدار.
 */
export function draftEntry(row) {
  const map = getMap();
  const key = templateKey(row);
  const t = map.templates[key];
  const amount = Number(row.amount) || 0;
  const darProject = (row.cityId && map.projects[row.cityId]) || null;
  const used = { debit: false, credit: false };
  const lines = t.lines.map((l) => {
    const first = !used[l.side];
    used[l.side] = true;
    const value = first ? amount : 0;
    return {
      account: l.side === 'debit' && first ? (rememberedDebit(row.name) || l.account) : l.account,
      debit: l.side === 'debit' ? value : 0,
      credit: l.side === 'credit' ? value : 0,
      inventory: l.inventory,
      project: l.project === 'none' ? null : (l.project || darProject),
      comment: l.comment || row.payee || '',
    };
  });
  return {
    template: key,
    templateTitle: TEMPLATES[key].title,
    // فاتورة مشتركة لكل الدور: تُفتح نافذة التقسيم على الدور تلقائياً
    splitSuggested: row.city === 'دور الإيواء',
    date: row.date || '',
    description: [row.name, row.city].filter(Boolean).join(' — '),
    lines,
  };
}

const r2 = (n) => Math.round(Number(n) * 100) / 100;

/**
 * ينشئ القيد في قيود. lines = [{ account, debit, credit, inventory, project, comment }]
 * الموقع والمشروع لكل بند على حدة.
 */
export async function createJournalEntry({ date, description, lines, onCreated, strict = false }) {
  // القيد المفصل (مئات البنود) يحتاج وقتاً أطول
  const data = await call('POST', '/journal_entries', entryBody({ date, description, lines }), { timeout: lines.length > 50 ? 120000 : 20000 });
  const entry = data?.journal_entry || data;
  const id = entry?.id ?? null;
  if (id == null) throw new QoyodError('قيود لم يُرجع رقم القيد', { ambiguous: true });
  const reference = String(entry.reference || entry.number || id);
  onCreated?.(id, reference); // يُحفظ رقم القيد فوراً قبل أي خطوة أخرى
  const { warnings } = await verifyEntry(id, lines, { strict });
  return { id, reference, warnings };
}

/**
 * يبحث في قيود عن قيد أُنشئ في محاولة سابقة انقطع اتصالها: نفس التاريخ والوصف ومجموع المدين،
 * وغير مربوط بعملية أخرى. يُرجع { id, reference } أو null (تأكدنا أنه غير موجود).
 * يرمي QoyodError إن تعذّر التأكد، فلا يُنشأ قيد جديد قد يتكرر.
 */
export async function findPostedEntry({ date, description, total, exclude = new Set() }) {
  const cands = [];
  for (let page = 1; page <= 200; page++) {
    const d = await call('GET', page === 1 ? '/journal_entries' : `/journal_entries?page=${page}`);
    for (const e of d?.journal_entries || []) {
      if (exclude.has(String(e.id))) continue;
      if (e.date != null && e.date !== date) continue;
      if (e.description != null && String(e.description).trim() !== String(description).trim()) continue;
      cands.push(e);
    }
    const p = d?.pagination;
    if (!p || page >= (p.totalPages || p.total_pages || 1)) break;
  }
  if (cands.length > 40) throw new QoyodError('تعذّر التأكد من قيود (قيود كثيرة متشابهة). راجعي القيود في قيود يدوياً قبل الإرسال مرة أخرى.');
  for (const c of cands) {
    const e = await getJournalEntry(c.id);
    if (!e || e.date !== date || e.description.trim() !== String(description).trim()) continue;
    if (r2(e.lines.reduce((s, l) => s + l.debit, 0)) !== r2(total)) continue;
    return { id: e.id, reference: String(c.reference || c.number || e.id) };
  }
  return null;
}

/** جسم الطلب لقيود: البنود المدينة والدائنة، والموقع والمشروع لكل بند */
function entryBody({ date, description, lines }) {
  if (lines.length > 100) throw new QoyodError(`القيد ${lines.length} سطراً، وقيود لا يقبل أكثر من 100 سطر في القيد`);
  const extra = (l) => ({ ...(l.inventory ? { inventory_id: Number(l.inventory) } : {}), ...(l.project ? { project_id: Number(l.project) } : {}) });
  const side = (k) => lines.filter((l) => Number(l[k]) > 0)
    .map((l) => ({ account_id: Number(l.account), amount: r2(l[k]), ...(l.comment ? { comment: l.comment } : {}), ...extra(l) }));
  return { journal_entry: { date, description, debit_amounts: side('debit'), credit_amounts: side('credit') } };
}

/** يقرأ قيداً من قيود بصيغة النظام: { id, date, description, lines: [{ account, debit, credit, inventory, project, comment }] } */
export async function getJournalEntry(id) {
  const d = await call('GET', `/journal_entries/${id}`, null, { allow404: true });
  if (!d) return null;
  const e = d.journal_entry || d;
  const map = (l, side) => ({
    account: l.account_id ?? null,
    debit: side === 'debit' ? Number(l.amount) || 0 : 0,
    credit: side === 'credit' ? Number(l.amount) || 0 : 0,
    inventory: l.inventory_id ?? null,
    project: l.project_id ?? null,
    comment: (Array.isArray(l.all_comments) ? l.all_comments.filter(Boolean).join(' ') : l.comment) || '',
  });
  return {
    id: e.id, date: e.date || '', description: e.description || '',
    lines: [...(e.debit_amounts || []).map((l) => map(l, 'debit')), ...(e.credit_amounts || []).map((l) => map(l, 'credit'))],
  };
}

/** يقارن القيد المحفوظ في قيود بما أُرسل: البنود والمبالغ، والموقع والمشروع */
async function verifyEntry(id, lines, { strict = false } = {}) {
  const warnings = [];
  let saved = null;
  try { saved = await getJournalEntry(id); } catch { return { warnings, saved: null }; }
  if (!saved) return { warnings: ['لم يُعثر على القيد في قيود بعد الحفظ'], saved: null };
  const key = (l) => `${l.account}|${r2(l.debit)}|${r2(l.credit)}`;
  if (strict) {
    const want = lines.map(key).sort().join(';');
    const got = saved.lines.map(key).sort().join(';');
    if (want !== got) warnings.push('بنود القيد في قيود لا تطابق ما أُرسل من هنا، راجعي القيد داخل قيود');
  }
  const has = (k, v) => saved.lines.some((l) => String(l[k] ?? '') === String(v));
  if (lines.some((l) => l.inventory && !has('inventory', l.inventory))) warnings.push('قيود لم يحفظ "الموقع" لبعض البنود، حدّديه في القيد داخل قيود');
  if (lines.some((l) => l.project && !has('project', l.project))) warnings.push('قيود لم يحفظ "المشروع" لبعض البنود، حدّديه في القيد داخل قيود');
  return { warnings, saved };
}

/**
 * يعدّل قيداً موجوداً في قيود (PUT). هذه العملية غير موثقة في واجهة قيود،
 * لذلك يُقرأ القيد بعد الحفظ ويُقارن بما أُرسل، ويظهر تنبيه إن اختلف.
 */
export async function updateJournalEntry(id, { date, description, lines }) {
  await call('PUT', `/journal_entries/${id}`, entryBody({ date, description, lines }));
  return verifyEntry(id, lines, { strict: true });
}

// ---------- المزامنة مع قيود: القيد المحذوف في قيود يُلغى تقييده في التقرير المالي ----------
let syncing = null;
let lastSync = 0;

/** هل القيد ما زال موجوداً في قيود؟ (404 = محذوف). يُرجع null عند تعذّر الاتصال */
async function entryExists(id) {
  try {
    const d = await call('GET', `/journal_entries/${id}`, null, { allow404: true });
    return d !== null;
  } catch { return null; }
}

/**
 * يفحص القيود التي أرسلها النظام: ما حُذف منها في قيود يرجع في التقرير المالي "بانتظار التقييد"
 * ويُمسح رقم القيد، ويُسجَّل ذلك في سجل التغييرات. يُرجع عدد العمليات التي تغيّرت.
 * minGapMs: لا يُعاد الفحص إن فُحص قبل أقل من هذه المدة.
 */
export function syncDeletedEntries({ minGapMs = 0, audit } = {}) {
  if (!hasKey()) return Promise.resolve({ checked: 0, removed: [] });
  if (syncing) return syncing;
  if (Date.now() - lastSync < minGapMs) return Promise.resolve({ checked: 0, removed: [], skipped: true });
  syncing = (async () => {
    const rows = q.all('SELECT id, qoyod_entry_id, posted_ref FROM expense_entries WHERE qoyod_entry_id IS NOT NULL AND deleted_at IS NULL');
    const removed = [];
    let missing = [];
    if (rows.length > 150) {
      // كثيرة: قائمة كل القيود دفعة واحدة، ثم التأكد من كل مفقود
      try {
        const ids = new Set();
        for (let page = 1; page <= 500; page++) {
          const d = await call('GET', page === 1 ? '/journal_entries' : `/journal_entries?page=${page}`);
          (d?.journal_entries || []).forEach((e) => ids.add(String(e.id)));
          const p = d?.pagination;
          if (!p || page >= (p.totalPages || p.total_pages || 1)) break;
        }
        missing = rows.filter((r) => !ids.has(String(r.qoyod_entry_id)));
      } catch { missing = []; }
    } else {
      missing = rows;
    }
    for (const r of missing) {
      if ((await entryExists(r.qoyod_entry_id)) !== false) continue; // موجود أو تعذّر التأكد: لا نغيّر شيئاً
      q.run('UPDATE expense_entries SET posted_at = NULL, posted_by = NULL, posted_ref = NULL, qoyod_entry_id = NULL, updated_at = ? WHERE id = ? AND qoyod_entry_id = ?',
        new Date().toISOString(), r.id, r.qoyod_entry_id);
      if (audit) audit(r);
      removed.push(r);
    }
    lastSync = Date.now();
    return { checked: rows.length, removed };
  })().finally(() => { syncing = null; });
  return syncing;
}
