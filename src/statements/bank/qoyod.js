// قراءة "كشف حساب" البنك المُصدَّر من قيود (Excel) — قراءة فقط، لا يُكتب شيء في قيود
import XLSX from 'xlsx';

/** مبلغ قيود: "1,234.50 " أو "(1,219,466.48) " للسالب أو رقم */
export function qNum(v) {
  if (typeof v === 'number') return v;
  let s = String(v ?? '').replace(/[\s, ]/g, '');
  if (!s) return 0;
  let neg = false;
  const m = s.match(/^\((.*)\)$/); if (m) { neg = true; s = m[1]; }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  const n = Number(s);
  return Number.isFinite(n) ? (neg ? -n : n) : 0;
}

function qDate(v) {
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = XLSX.SSF.parse_date_code(v);
    return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

/** "X (name)-X (name)" → "X (name)" (قيود يكرر الوصف للطرفين) */
export function shortDesc(desc) {
  const s = String(desc || '').trim();
  for (let i = 1; i < s.length - 1; i++) {
    if (s[i] === '-' && s.slice(0, i).trim() === s.slice(i + 1).trim()) return s.slice(0, i).trim();
  }
  return s;
}

/** المستفيد: آخر نص بين قوسين، وإلا ما قبل " - " في سند الصرف، وإلا الوصف */
export function beneficiary(desc, type = '') {
  const s = shortDesc(desc);
  const all = [...s.matchAll(/\(([^()]*)\)/g)];
  if (all.length) return all[all.length - 1][1].trim();
  if (/سند/.test(type) && s.includes(' - ')) return s.split(' - ')[0].trim();
  return s;
}

const HEADS = [
  ['date', /^التاريخ$/], ['account', /^الحساب$/], ['type', /^النوع$/], ['desc', /وصف العملية|^البيان$/], ['ref', /^المرجع$/],
  ['debit', /^مدين/], ['credit', /^دائن/], ['balance', /^الرصيد/], ['project', /مشروع/],
];

/** يقرأ ملف كشف الحساب من قيود ويُرجع { account, from, to, opening, closing, totals, lines, checks, warnings } */
export function parseQoyodStatement(buf, { expect = /البلاد/, bankName = 'بنك البلاد' } = {}) {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const name = wb.SheetNames.find((n) => /account statement|كشف/i.test(n)) || wb.SheetNames[0];
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' });
  const out = { account: '', accountCode: '', from: null, to: null, opening: null, closing: null, totals: null, net: null, lines: [], warnings: [] };
  let headIdx = -1; const col = {};
  for (let i = 0; i < Math.min(rows.length, 30) && headIdx < 0; i++) {
    const r = rows[i].map((c) => String(c ?? '').trim());
    const joined = r.join(' ');
    const acc = joined.match(/^\s*(\d{6,})\s*-\s*(.+)$/);
    if (acc && !out.account) { out.accountCode = acc[1]; out.account = acc[2].trim(); }
    const per = joined.match(/من\s*(\d{4}-\d{2}-\d{2})\s*(?:إلى|الى)\s*(\d{4}-\d{2}-\d{2})/);
    if (per) { out.from = per[1]; out.to = per[2]; }
    if (r.includes('التاريخ') && r.some((c) => /وصف العملية|البيان/.test(c))) {
      headIdx = i;
      r.forEach((c, j) => { for (const [k, re] of HEADS) if (col[k] == null && re.test(c)) col[k] = j; });
    }
  }
  if (headIdx < 0 || col.debit == null || col.credit == null) {
    throw new Error('لم يُعثر على عناوين كشف الحساب (التاريخ، وصف العملية، مدين، دائن). تأكدي أنه كشف حساب البنك المُصدَّر من قيود.');
  }
  const cell = (r, k) => (col[k] == null ? '' : r[col[k]]);
  for (let i = headIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    const first = String(cell(r, 'date') ?? '').trim();
    const desc = String(cell(r, 'desc') ?? '').trim();
    if (desc === 'الرصيد الافتتاحي') { out.opening = qNum(cell(r, 'balance')); continue; }
    if (first === 'المجموع') { out.totals = { debit: qNum(cell(r, 'debit')), credit: qNum(cell(r, 'credit')) }; continue; }
    if (desc === 'صافي الحركة') { out.net = qNum(cell(r, 'debit')) || -qNum(cell(r, 'credit')); continue; }
    if (desc === 'الرصيد الختامي') { out.closing = qNum(cell(r, 'balance')); continue; }
    const date = qDate(cell(r, 'date'));
    if (!date) continue;
    const debit = Math.round(qNum(cell(r, 'debit')) * 100) / 100;
    const credit = Math.round(qNum(cell(r, 'credit')) * 100) / 100;
    if (!debit && !credit && !desc) continue;
    const type = String(cell(r, 'type') ?? '').trim();
    out.lines.push({
      row: i + 1, date, account: String(cell(r, 'account') ?? '').trim(), type, desc, short: shortDesc(desc),
      ref: String(cell(r, 'ref') ?? '').trim(), debit, credit, balance: cell(r, 'balance') === '' ? null : qNum(cell(r, 'balance')),
      project: String(cell(r, 'project') ?? '').trim(), beneficiary: beneficiary(desc, type),
    });
  }
  out.lines.forEach((l, i) => { l.i = i; l.key = lineKey(l); });
  out.checks = qoyodChecks(out);
  if (!expect.test(out.account)) out.warnings.push(`الحساب في الملف "${out.accountCode} - ${out.account}" — تأكدي أنه حساب ${bankName}.`);
  if (out.checks.balanceMismatches) out.warnings.push(`${out.checks.balanceMismatches} سطر لا يطابق رصيده الرصيد الجاري في قيود.`);
  if (out.checks.totalsDiff) out.warnings.push('مجموع المدين/الدائن في آخر الملف لا يطابق مجموع السطور.');
  return out;
}

export const lineKey = (l) => [l.date, l.ref, l.type, l.debit.toFixed(2), l.credit.toFixed(2), l.desc].join('|');

function qoyodChecks(s) {
  let prev = s.opening; let bad = 0;
  for (const l of s.lines) {
    if (prev != null && l.balance != null && Math.abs(prev + l.debit - l.credit - l.balance) > 0.005) bad++;
    if (l.balance != null) prev = l.balance;
  }
  const debit = Math.round(s.lines.reduce((a, l) => a + l.debit, 0) * 100) / 100;
  const credit = Math.round(s.lines.reduce((a, l) => a + l.credit, 0) * 100) / 100;
  if (s.closing == null && s.opening != null) s.closing = Math.round((s.opening + debit - credit) * 100) / 100;
  // أرقام القيود: الفجوات بين أصغر وأكبر رقم (قد تكون قيوداً على حسابات أخرى)
  const nums = [...new Set(s.lines.map((l) => l.ref).filter((r) => /^\d+$/.test(r)).map(Number))].sort((a, b) => a - b);
  const gaps = [];
  for (let k = 1; k < nums.length; k++) for (let n = nums[k - 1] + 1; n < nums[k] && gaps.length < 500; n++) gaps.push(n);
  // التكرار: نفس المبلغ ونفس الوصف
  const groups = new Map();
  for (const l of s.lines) {
    const k = `${l.debit ? 'D' : 'C'}|${(l.debit || l.credit).toFixed(2)}|${l.short}`;
    groups.set(k, [...(groups.get(k) || []), l]);
  }
  return {
    count: s.lines.length, debit, credit, balanceMismatches: bad,
    totalsDiff: !!(s.totals && (Math.abs(s.totals.debit - debit) > 0.005 || Math.abs(s.totals.credit - credit) > 0.005)),
    closingOk: s.opening != null && s.closing != null && Math.abs(s.opening + debit - credit - s.closing) < 0.005,
    gaps, refRange: nums.length ? [nums[0], nums[nums.length - 1]] : null,
    duplicates: [...groups.values()].filter((g) => g.length > 1).map((g) => g.map((l) => l.i)),
  };
}

/** الفرق بين نسختين من ملف قيود لنفس الشهر: السطور المحذوفة والمضافة */
export function diffVersions(prevLines, curLines) {
  const count = new Map();
  for (const l of prevLines) count.set(l.key, [...(count.get(l.key) || []), l]);
  const added = [];
  for (const l of curLines) {
    const g = count.get(l.key);
    if (g?.length) g.shift(); else added.push(l);
  }
  const removed = [...count.values()].flat();
  return { added, removed };
}
