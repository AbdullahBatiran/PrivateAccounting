// إشعارات الموظفة أعلى الصفحات: تجاوز فواتير العهدة لحدها، وتذكير جرد المخزون قرب نهاية الشهر
import { q } from './db.js';
import { config } from './config.js';
import { branchKind } from './expenses.js';
import { custodySheet } from './invoices.js';
import { citiesForUser, activeCount } from './inventory.js';
import { currentPeriod, fmtPeriod, fmtAmount, shiftPeriod } from './util.js';

export const DEFAULT_CUSTODY_LIMIT = 5000;
export const REMIND_DAYS = 5; // يظهر تذكير الجرد في آخر 5 أيام من الشهر
export const custodyLimit = () => Number(q.get("SELECT value FROM settings WHERE key = 'custody_limit'")?.value) || DEFAULT_CUSTODY_LIMIT;

/** اليوم وعدد أيام الشهر بتوقيت النظام */
export function today(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
  const y = Number(p.year); const m = Number(p.month); const d = Number(p.day);
  return { y, m, d, days: new Date(Date.UTC(y, m, 0)).getUTCDate() };
}

/** عهد الموظفة التي تجاوزت فواتيرها (قبل الاستبعاد) حد العهدة، في آخر 3 أشهر */
export function custodyOverLimit(userId, limit = custodyLimit()) {
  const from = shiftPeriod(currentPeriod(), -3);
  const subs = q.all(
    `SELECT s.*, b.name AS branch_name, b.city_id, c.name AS city_name FROM submissions s
       JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id
      WHERE s.uploaded_by = ? AND s.deleted_at IS NULL AND s.period >= ?
        AND EXISTS (SELECT 1 FROM invoice_reads r WHERE r.submission_id = s.id AND r.status = 'done')`, userId, from,
  );
  const out = [];
  for (const s of subs) {
    if (branchKind({ id: s.branch_id, name: s.branch_name, city_id: s.city_id, city_name: s.city_name }) !== 'custody') continue;
    const sm = custodySheet(s).summary;
    const spent = Math.round((sm.spent + (sm.excludedTotal || 0)) * 100) / 100;
    if (spent > limit) out.push({ sub: s, spent, over: Math.round((spent - limit) * 100) / 100 });
  }
  return out;
}

/** دور الموظفة التي لم يُسلَّم جردها لهذا الشهر، إن كنا في آخر أيام الشهر */
export function inventoryDue(user, now = new Date()) {
  if (user.isAdmin) return [];
  const t = today(now);
  if (t.days - t.d >= REMIND_DAYS) return [];
  const period = `${t.y}-${String(t.m).padStart(2, '0')}`;
  return citiesForUser(user).filter((c) => !activeCount(c.id, period)).map((c) => ({ city: c, period, daysLeft: t.days - t.d }));
}

/** كل إشعارات المستخدم: [{ type: 'warn'|'info', message, href }] */
export function userNotices(user) {
  if (!user) return [];
  const out = [];
  try {
    const limit = custodyLimit();
    for (const o of custodyOverLimit(user.id, limit)) {
      out.push({ type: 'warn', href: `/submissions/${o.sub.id}`,
        message: `فواتير عهدة ${o.sub.city_name} لشهر ${fmtPeriod(o.sub.period)} بلغت ${fmtAmount(o.spent)} ريال وتجاوزت حد العهدة ${fmtAmount(limit)} ريال بـ ${fmtAmount(o.over)} ريال.` });
    }
  } catch (e) { console.error('notices custody', e); }
  try {
    for (const d of inventoryDue(user)) {
      out.push({ type: 'info', href: `/inventory/new?city=${d.city.id}&period=${d.period}`,
        message: `تذكير: باقي ${d.daysLeft === 0 ? 'اليوم فقط' : `${d.daysLeft} ${d.daysLeft === 1 ? 'يوم' : d.daysLeft === 2 ? 'يومان' : 'أيام'}`} على نهاية شهر ${fmtPeriod(d.period)}، ولم يُسلَّم جرد مخزون ${d.city.name} بعد.` });
    }
  } catch (e) { console.error('notices inventory', e); }
  return out;
}
