// تقسيم قيد الإهلاك على عدة قيود، لأن قيود لا يقبل أكثر من 100 سطر في القيد. تستعمله الصفحة والخادم معاً.
export const MAX_LINES = 100;

/** أسطر جزء من بند: سطر لكل أصل + سطر مجمع الإهلاك + سطرا الطرح إن وُجد مسجّل مسبقاً */
export const segLines = (s) => s.to - s.from + 1 + (s.deduct ? 2 : 0);

function pack(groups, limit, whole) {
  const parts = [[]];
  let room = limit;
  const next = () => { parts.push([]); room = limit; };
  for (const g of groups) {
    let from = 0; let minus = g.deduct ? 2 : 0;
    while (from < g.n) {
      const need = g.n - from + 1 + minus;
      if (need <= room) {
        parts.at(-1).push({ key: g.key, from, to: g.n, deduct: !!minus });
        room -= need; break;
      }
      if (room < limit && (room < 2 + minus || (whole && need <= limit))) { next(); continue; }
      const to = from + room - 1 - minus;
      parts.at(-1).push({ key: g.key, from, to, deduct: !!minus });
      from = to; minus = 0; next();
    }
  }
  return parts.filter((p) => p.length);
}

/** groups: [{ key, n عدد الأصول، deduct }] → قيود، كل قيد أجزاء [{ key, from, to, deduct }]. لا يُقسم البند إلا إن لزم، وبأقل عدد من القيود */
export function splitParts(groups, limit = MAX_LINES) {
  const used = groups.filter((g) => g.n > 0);
  const whole = pack(used, limit, true); const dense = pack(used, limit, false);
  return dense.length < whole.length ? dense : whole;
}
