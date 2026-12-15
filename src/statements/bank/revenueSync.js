// انعكاس إيرادات كشف البنك على ورقة «الإيرادات» في التقرير المالي:
// كل بند يظهر في جدول إيرادات التسوية = سطر واحد للشهر والبنك (MOYASAR، الزكاة، … وكل إيراد كبير، وتبرعات عامة).
// رفع الكشف مرة أخرى يحدّث السطر ولا يكرره. ما عدّلته المشرفة أو قيّدته يبقى كما كتبته، وما حذفته لا يرجع.
import { q, tx, db } from '../../db.js';
import { audit } from '../../audit.js';
import { fmtPeriod } from '../../util.js';
import { vouchersAround, matchMembership } from '../../membership.js';
import { classifyRevenue, PROFILES } from './reconcile.js';

{
  const cols = new Set(db.prepare('PRAGMA table_info(revenues)').all().map((c) => c.name));
  for (const [name, type] of Object.entries({
    source_key: 'TEXT', // مفتاح البند في الكشف: بنك|شهر|بند (فارغ = سطر يدوي)
    bank_key: 'TEXT', bank_month: 'TEXT',
    bank_auto: 'TEXT', // JSON: آخر قيم من الكشف، لمعرفة ما عدّلته المشرفة { name, amount, date, bank, receipt, notes, count, missing }
    auto_removed: 'INTEGER NOT NULL DEFAULT 0', // أزاله النظام لأنه لم يعد في الكشف (يرجع إن عاد)، بخلاف حذف المشرفة
    posted_at: 'TEXT', posted_by: 'INTEGER', posted_ref: 'TEXT',
  })) if (!cols.has(name)) db.exec(`ALTER TABLE revenues ADD COLUMN ${name} ${type}`);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS revenues_source ON revenues(source_key) WHERE source_key IS NOT NULL');
}

const SHORT = { albilad: 'البلاد', ahli: 'الأهلي' }; // كما في قائمة البنوك بالتقرير
const FIELDS = ['name', 'amount', 'date', 'bank', 'receipt', 'notes'];
export const RESTORABLE = ['name', 'amount', 'date']; // مسح الخانة يرجع قيمة الكشف
const same = (a, b) => String(a ?? '') === String(b ?? '');
export const autoOf = (row) => { try { return row?.bank_auto ? JSON.parse(row.bank_auto) : null; } catch { return null; } };
const isLocked = (row) => !!row.posted_at || row.status === 'مقيّد';

/** الأشهر التي يغطيها كشف */
function monthsOf(u) {
  const from = (u.f || `${u.period}-01`).slice(0, 7); const to = (u.t || u.f || `${u.period}-01`).slice(0, 7);
  const out = [];
  for (let [y, m] = from.split('-').map(Number); out.length < 36; m === 12 ? (y++, m = 1) : m++) {
    const p = `${y}-${String(m).padStart(2, '0')}`;
    if (p > to && out.length) break;
    out.push(p);
  }
  return out;
}
const uploads = (bankKey) => q.all(`SELECT id, period, json_extract(parsed, '$.meta.from') AS f, json_extract(parsed, '$.meta.to') AS t
  FROM bank_rec_uploads WHERE kind = 'bank' AND bank = ? AND deleted_at IS NULL ORDER BY id DESC`, bankKey).map((u) => ({ ...u, months: monthsOf(u) }));

/** بنود إيرادات الشهر كما في جدول التسوية. كشف الشهر نفسه أولاً، وإلا كشف أطول يغطيه (فلا يُحسب الشهر مرتين) */
function linesFor(bankKey, month, list) {
  const u = list.find((x) => x.period === month) || list.find((x) => x.months.includes(month));
  if (!u) return [];
  const bank = JSON.parse(q.get('SELECT parsed FROM bank_rec_uploads WHERE id = ?', u.id).parsed);
  const decisions = new Map(q.all('SELECT bank_key, decision FROM bank_rec_decisions WHERE period = ?', u.period).map((d) => [d.bank_key, d.decision]));
  const forced = bankKey === 'ahli' ? matchMembership(vouchersAround(bank.meta.from, bank.meta.to), bank.rows, bank.meta).forced : undefined;
  const seen = new Map(); const out = [];
  for (const l of classifyRevenue(bank.rows, decisions, PROFILES[bankKey], forced).rows) {
    const rows = l.rows.filter((r) => String(r.date).startsWith(month));
    if (!rows.length) continue;
    let id = l.kind === 'rule' ? l.key : l.kind;
    if (l.kind === 'big') { // إيداعان بنفس المرجع والتاريخ والمبلغ: كلٌّ سطر
      const n = (seen.get(rows[0].key) || 0) + 1; seen.set(rows[0].key, n);
      id = `big|${rows[0].key}${n > 1 ? `#${n}` : ''}`;
    }
    out.push({
      key: `${bankKey}|${month}|${id}`,
      auto: {
        name: String(l.label || '').split('#').join(' — ').slice(0, 300),
        amount: Math.round(rows.reduce((s, r) => s + Math.round(r.credit * 100), 0)) / 100,
        date: rows.reduce((m, r) => (r.date > m ? r.date : m), ''),
        bank: SHORT[bankKey], receipt: l.kind === 'big' ? rows[0].ref || null : null,
        notes: `من كشف البنك: ${rows.length === 1 ? 'عملية واحدة' : rows.length === 2 ? 'عمليتان' : `${rows.length} ${rows.length <= 10 ? 'عمليات' : 'عملية'}`}`, count: rows.length,
      },
    });
  }
  return out;
}

/** يحدّث سطور الإيرادات لأشهر بنك (months فارغة = كل الأشهر). يُرجع { added, updated, removed, skipped } */
export function syncRevenues(req, bankKey, months = null) {
  const out = { added: 0, updated: 0, removed: 0, skipped: 0 };
  tx(() => {
    const list = uploads(bankKey);
    const all = months || [...new Set([...list.flatMap((u) => u.months), ...q.all('SELECT DISTINCT bank_month AS m FROM revenues WHERE bank_key = ?', bankKey).map((r) => r.m)])];
    const now = new Date().toISOString();
    for (const month of all) {
      const n = { added: 0, updated: 0, removed: 0 };
      const old = new Map(q.all('SELECT * FROM revenues WHERE bank_key = ? AND bank_month = ?', bankKey, month).map((r) => [r.source_key, r]));
      for (const { key, auto } of linesFor(bankKey, month, list)) {
        const e = old.get(key); old.delete(key);
        if (!e) {
          q.run(`INSERT INTO revenues (${FIELDS.join(', ')}, source_key, bank_key, bank_month, bank_auto, created_by) VALUES (${FIELDS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?)`,
            ...FIELDS.map((f) => auto[f]), key, bankKey, month, JSON.stringify(auto), req?.user?.id ?? null);
          n.added++; continue;
        }
        const revive = !!e.deleted_at && !!e.auto_removed;
        if (e.deleted_at && !revive) out.skipped++;
        const prev = autoOf(e) || {};
        const set = isLocked(e) ? [] : FIELDS.filter((f) => same(e[f], prev[f]) && !same(auto[f], e[f]));
        if (!set.length && !revive && same(JSON.stringify(auto), e.bank_auto)) continue;
        q.run(`UPDATE revenues SET ${set.map((f) => `${f} = ?, `).join('')}bank_auto = ?, updated_at = ?${revive ? ', deleted_at = NULL, auto_removed = 0' : ''} WHERE id = ?`,
          ...set.map((f) => auto[f]), JSON.stringify(auto), now, e.id);
        if (revive) n.added++; else if (set.length && !e.deleted_at) n.updated++;
      }
      // سطور لم تعد في الكشف (حُذف الملف، أو صُنّف الإيداع إرجاع عهدة): تُزال إن لم تلمسها المشرفة، وإلا تبقى بتنبيه
      for (const e of old.values()) {
        if (e.deleted_at) continue;
        const prev = autoOf(e) || {};
        const touched = isLocked(e) || !!e.status || FIELDS.some((f) => !same(e[f], prev[f]))
          || !!q.get("SELECT 1 FROM report_files WHERE entity_type = 'revenue' AND entity_id = ? AND deleted_at IS NULL", e.id);
        if (touched) { if (!prev.missing) q.run('UPDATE revenues SET bank_auto = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...prev, missing: true }), now, e.id); } else {
          q.run('UPDATE revenues SET deleted_at = ?, auto_removed = 1 WHERE id = ?', now, e.id); n.removed++;
        }
      }
      if (n.added || n.updated || n.removed) {
        audit(req, {
          action: 'report_bank_revenue', entityType: 'revenue',
          summary: `انعكاس إيرادات كشف بنك ${SHORT[bankKey]} لشهر ${fmtPeriod(month)} على التقرير المالي: أُضيف ${n.added}، حُدّث ${n.updated}، أُزيل ${n.removed}`,
        });
      }
      for (const k of Object.keys(n)) out[k] += n[k];
    }
  });
  return out;
}

/** أشهر الكشف المحفوظ (قبل الحذف أو بعده) لتحديثها فقط */
export function monthsOfUpload(id) {
  const u = q.get("SELECT period, json_extract(parsed, '$.meta.from') AS f, json_extract(parsed, '$.meta.to') AS t FROM bank_rec_uploads WHERE id = ?", id);
  return u ? monthsOf(u) : [];
}
/** أشهر كل الكشوف المحفوظة لشهر تسوية (قد يغطي الكشف أكثر من شهر) */
export const monthsOfPeriod = (bankKey, period) => [...new Set([period, ...uploads(bankKey).filter((u) => u.period === period).flatMap((u) => u.months)])];

/** جملة للمشرفة بعد الرفع */
export function syncMessage(r) {
  const parts = [r.added && `أُضيف ${r.added}`, r.updated && `حُدّث ${r.updated}`, r.removed && `أُزيل ${r.removed}`].filter(Boolean);
  return `الإيرادات في التقرير المالي: ${parts.length ? `${parts.join('، ')} (سطر)` : 'لا تغيير'}${r.skipped ? `، و${r.skipped} سطر حذفتِه سابقاً لم يُعَد` : ''}.`;
}
