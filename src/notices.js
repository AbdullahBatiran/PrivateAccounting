// إشعارات الموظفة أعلى الصفحات: تجاوز فواتير العهدة لحدها، وتذكير جرد المخزون قرب نهاية الشهر
import { q } from './db.js';
import { config } from './config.js';
import { branchKind } from './expenses.js';
import { custodySheet } from './invoices.js';
import { citiesForUser, activeCount } from './inventory.js';
import { currentPeriod, fmtPeriod, fmtAmount, shiftPeriod } from './util.js';

export const REMIND_DAYS = 5; // يظهر تذكير الجرد في آخر 5 أيام من الشهر

/** حد العهدة = المبلغ المحوَّل لأمينة العهدة كما في أمر الصرف المربوط بها، وإلا مبلغ العهدة المكتوب عند الرفع */
export function custodyLimit(sub) {
  const order = q.get(
    `SELECT o.amount FROM expense_entries e JOIN submissions o ON o.id = e.order_submission_id AND o.deleted_at IS NULL
      WHERE e.invoice_submission_id = ? AND e.deleted_at IS NULL`, sub.id,
  );
  return Number(order?.amount) || Number(sub.amount) || 0;
}

/** اليوم وعدد أيام الشهر بتوقيت النظام */
export function today(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
  const y = Number(p.year); const m = Number(p.month); const d = Number(p.day);
  return { y, m, d, days: new Date(Date.UTC(y, m, 0)).getUTCDate() };
}

/** تجاوز عهدة واحدة (إرسال برقمه): { spent, limit, over } أو null إن لم تتجاوز أو لم تُقرأ فواتيرها أو ليست عهدة */
export function custodyOver(subId) {
  const s = q.get(
    `SELECT s.*, b.name AS branch_name, b.city_id, c.name AS city_name FROM submissions s
       JOIN branches b ON b.id = s.branch_id JOIN cities c ON c.id = b.city_id
      WHERE s.id = ? AND s.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM invoice_reads r WHERE r.submission_id = s.id AND r.status = 'done')`, subId,
  );
  if (!s || branchKind({ id: s.branch_id, name: s.branch_name, city_id: s.city_id, city_name: s.city_name }) !== 'custody') return null;
  const sm = custodySheet(s).summary;
  const spent = Math.round((sm.spent + (sm.excludedTotal || 0)) * 100) / 100;
  const limit = custodyLimit(s);
  return limit > 0 && spent > limit ? { spent, limit, over: Math.round((spent - limit) * 100) / 100 } : null;
}

/** عهد الموظفة التي تجاوزت فواتيرها (قبل الاستبعاد) مبلغ عهدتها المحوَّل، في آخر 3 أشهر */
export function custodyOverLimit(userId) {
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
    const limit = custodyLimit(s);
    if (limit > 0 && spent > limit) out.push({ sub: s, spent, limit, over: Math.round((spent - limit) * 100) / 100 });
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
  // المشرفة ترى تجاوز العهدة في خانة الملاحظات بسطر العهدة في التقرير المالي، والموظفة تراه أعلى صفحاتها
  if (!user.isAdmin) try {
    for (const o of custodyOverLimit(user.id)) {
      out.push({ type: 'warn', href: `/submissions/${o.sub.id}`,
        message: `فواتير عهدة ${o.sub.city_name} لشهر ${fmtPeriod(o.sub.period)} بلغت ${fmtAmount(o.spent)} ريال وتجاوزت مبلغ العهدة المحوَّل ${fmtAmount(o.limit)} ريال بـ ${fmtAmount(o.over)} ريال.` });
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
