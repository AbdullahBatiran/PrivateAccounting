// إيرادات تقارير الحالات: أيام البالغين والأطفال بسعر اليوم، ناقص خصم أيام المؤشرات،
// وإيراد ثابت شهري (شامل الضريبة فتُطرح منه). الأرقام من المستخلص (المعدّل أو المحسوب) بعد توقيع رئيس الفريق
import { q } from './db.js';

export const DEFAULT_RATES = { adult: 300, child: 440, deduct: 100, fixedGross: 300000, vatPct: 15 };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => { const n = Number(String(v ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[,٬\s]/g, '')); return Number.isFinite(n) ? n : 0; };

export function getRates() {
  try { return { ...DEFAULT_RATES, ...JSON.parse(q.get("SELECT value FROM settings WHERE key = 'cases_rates'")?.value || '{}') }; } catch { return { ...DEFAULT_RATES }; }
}
export function setRates(r) {
  q.run("INSERT INTO settings (key, value) VALUES ('cases_rates', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(r));
}

/** المستخلصات الموقعة المرفوعة لشهر: region_key → سطر */
export const signedFor = (period) => new Map(q.all('SELECT * FROM case_signed WHERE period = ? AND deleted_at IS NULL', period).map((s) => [s.region_key, s]));

/**
 * إيراد الشهر لكل منطقة ودار، والإجماليات.
 * edits: تعديلات المستخلصات (adult/child/ind1/ind2)، signed: المستخلصات الموقعة
 */
export function monthRevenue(report, edits, signed, rates = getRates()) {
  const regions = [];
  for (const r of report.regions) {
    if (r.empty) continue; // لا حالات: لا مستخلص ولا إيراد
    const e = edits.get(r.key);
    const adult = e?.adult ?? r.adult;
    const child = e?.child ?? r.child;
    const ind1 = num(e?.ind1); const ind2 = num(e?.ind2);
    const dars = report.dars.filter((d) => r.dars.includes(d.dar) && d.lines.length)
      .map((d) => ({ dar: d.dar, adult: d.adult, child: d.child, amount: r2(d.adult * rates.adult + d.child * rates.child) }));
    const gross = r2(adult * rates.adult + child * rates.child);
    const deductDays = ind1 + ind2;
    const deduct = r2(deductDays * rates.deduct);
    regions.push({
      key: r.key, title: r.title, dars, adult, child, ind1, ind2, deductDays, deduct, gross, net: r2(gross - deduct),
      edited: !!(e && (e.adult != null || e.child != null)), signed: signed.get(r.key) || null,
    });
  }
  const sum = (f) => r2(regions.reduce((s, x) => s + f(x), 0));
  const fixedNet = r2(rates.fixedGross / (1 + rates.vatPct / 100));
  const casesNet = sum((x) => x.net);
  const lines = report.dars.flatMap((d) => d.lines);
  return {
    rates, regions,
    totals: {
      adult: sum((x) => x.adult), child: sum((x) => x.child),
      adultAmt: sum((x) => x.adult * rates.adult), childAmt: sum((x) => x.child * rates.child),
      gross: sum((x) => x.gross), deductDays: sum((x) => x.deductDays), deduct: sum((x) => x.deduct), casesNet,
      fixedGross: r2(rates.fixedGross), fixedNet, fixedVat: r2(rates.fixedGross - fixedNet),
      total: r2(casesNet + fixedNet),
      cases: new Set(lines.map((l) => l.key)).size, stays: lines.filter((l) => l.splitPart !== 2).length,
      signedCount: regions.filter((x) => x.signed).length, regionCount: regions.length,
    },
  };
}
