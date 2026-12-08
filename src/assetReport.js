// قراءة "تقرير الأصول - إجمالي" من قيود (PDF أو Excel) على الجهاز نفسه:
// لكل أصل: كود الأصل، اسمه، مجموعته، تاريخ التشغيل، القيمة الأولية، الإهلاك الأولي، إهلاك الفترة، الإضافة، الاستبعاد، القيمة الحالية.
// الأعمدة في PDF تُحدَّد بمواضع عناوينها (الأرقام في كل عمود محاذاة لليمين مثل عنوانه).
import fs from 'node:fs';

let pdfjs = null;
async function loadPdfjs() {
  if (!pdfjs) pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs;
}

// توحيد للمطابقة: بدون ألف وهمزات (ملفات قيود PDF تسقط الألف من "لا" و"الأ")، ة→ه، ى→ي
const key = (s) => String(s ?? '').normalize('NFKC').replace(/[اأإآءؤئ]/g, '').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ـ\s]+/g, '');
const num = (s) => { const t = String(s ?? '').replace(/[,\s]/g, ''); return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null; };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isoOf = (s) => {
  const m = String(s ?? '').match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/) || null;
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const d = String(s ?? '').match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  return d ? `${d[3]}-${d[2].padStart(2, '0')}-${d[1].padStart(2, '0')}` : null;
};

/** نوع عمود من نص عنوانه */
export function columnOf(label) {
  const k = key(label);
  if (/^م$/.test(k)) return 'seq';
  if (/كود/.test(k)) return 'code';
  if (/سم/.test(k) && /صل/.test(k)) return 'name';
  if (/مجموع|تصنيف/.test(k)) return 'group';
  if (/تشغيل|تاريخ/.test(k)) return 'start';
  if (/هلك/.test(k) && /ولي/.test(k)) return 'initDep';
  if (/مجمع.*هلك/.test(k)) return 'accum';
  if (/هلك/.test(k)) return 'dep';
  if (/ضف/.test(k)) return 'add';
  if (/ستبع/.test(k)) return 'disp';
  if (/قيم/.test(k) && /ولي|شر|تكلف/.test(k)) return 'cost';
  if (/تكلف/.test(k)) return 'cost';
  if (/قيم/.test(k) && /حلي|دفتر|صفي/.test(k)) return 'current';
  return null;
}

/** صف التقرير → { code, name, group, start, cost, accum, current } ؛ مجمع الإهلاك = الإهلاك الأولي + إهلاك الفترة */
function finish(r) {
  const cost = r2(r.cost);
  if (!r.name || !(cost > 0)) return null;
  let accum = r.accum != null ? r.accum : (r.initDep != null || r.dep != null ? (r.initDep || 0) + (r.dep || 0) : null);
  if (accum == null && r.current != null) accum = cost + (r.add || 0) - (r.disp || 0) - r.current;
  if (accum == null) return null;
  return { code: r.code ? String(r.code) : null, name: String(r.name).replace(/\s+/g, ' ').trim(), group: r.group || '', start: r.start || null, cost, accum: r2(accum), current: r.current != null ? r2(r.current) : r2(cost - accum) };
}

/** من مصفوفة ورقة Excel (aoa) */
export function parseAssetReportAoa(aoa) {
  const hi = aoa.findIndex((row) => { const cs = row.map(columnOf); return cs.includes('name') && cs.includes('cost') && (cs.includes('dep') || cs.includes('accum') || cs.includes('current')); });
  if (hi < 0) return null;
  const cols = {};
  aoa[hi].forEach((h, i) => { const c = columnOf(h); if (c && cols[c] == null) cols[c] = i; });
  const out = [];
  for (const row of aoa.slice(hi + 1)) {
    const get = (c) => (cols[c] != null ? row[cols[c]] : null);
    const v = (c) => { const x = get(c); return typeof x === 'number' ? x : num(x); };
    let start = get('start');
    if (start instanceof Date && !Number.isNaN(start.getTime())) start = start.toISOString().slice(0, 10);
    else if (typeof start === 'number' && start > 20000 && start < 80000) start = new Date(Math.round((start - 25569) * 86400000)).toISOString().slice(0, 10);
    else start = isoOf(String(start ?? '').trim());
    const r = finish({ code: String(get('code') ?? '').trim() || null, name: String(get('name') ?? '').trim(), group: String(get('group') ?? '').trim(), start, cost: v('cost'), initDep: v('initDep'), dep: v('dep'), accum: v('accum'), add: v('add'), disp: v('disp'), current: v('current') });
    if (r) out.push(r);
  }
  return out;
}

/** من ملف PDF (تقرير قيود) */
export async function parseAssetReportPdf(filePath) {
  const { getDocument } = await loadPdfjs();
  const doc = await getDocument({ data: new Uint8Array(fs.readFileSync(filePath)), disableFontFace: true, useSystemFonts: false, isEvalSupported: false, verbosity: 0 }).promise;
  const out = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const rows = [];
      for (const it of content.items) {
        const str = String(it.str || '').normalize('NFKC').trim();
        if (!str) continue;
        const x = it.transform[4]; const y = it.transform[5];
        let row = rows.find((r) => Math.abs(r.y - y) <= 2);
        if (!row) { row = { y, items: [] }; rows.push(row); }
        row.items.push({ str, x, r: x + (it.width || 0) });
      }
      rows.sort((a, b) => b.y - a.y);
      // صف العناوين: كلماته المتقاربة تُجمع عنواناً واحداً (من اليمين لليسار)
      const head = rows.find((r) => r.items.some((i) => /كود/.test(i.str)) && r.items.some((i) => /مجموع/.test(i.str)));
      if (!head) continue;
      const words = [...head.items].sort((a, b) => b.x - a.x);
      const labels = [];
      for (const w of words) {
        const last = labels[labels.length - 1];
        if (last && last.x - w.r < 6) { last.text += ` ${w.str}`; last.x = w.x; } else labels.push({ text: w.str, x: w.x, r: w.r });
      }
      const cols = labels.map((l) => ({ ...l, col: columnOf(l.text) })).filter((l) => l.col);
      const at = (c) => cols.find((l) => l.col === c);
      const money = cols.filter((l) => ['cost', 'initDep', 'dep', 'accum', 'add', 'disp', 'current'].includes(l.col));
      const startCol = at('start'); const groupCol = at('group'); const nameCol = at('name'); const codeCol = at('code');
      if (!startCol || !nameCol || !money.some((l) => l.col === 'cost')) continue;
      // الحد بين عمودي المجموعة والاسم، وبين الاسم والكود
      const nameLeft = groupCol ? (groupCol.r + nameCol.x) / 2 : startCol.r + 10;
      const codeLeft = codeCol ? codeCol.x - 5 : Infinity; // الكود والتسلسل أرقام صحيحة يمين هذا الحد
      for (const row of rows) {
        if (row === head || row.y >= head.y) continue;
        const date = row.items.find((i) => /^\d{4}\/\d{2}\/\d{2}$/.test(i.str));
        if (!date) continue;
        const rec = { start: isoOf(date.str) };
        for (const i of row.items) {
          if (i === date) continue;
          const n = num(i.str);
          if (i.r < date.x && n != null) {
            // عمود الرقم: أقرب عنوان من حيث الحافة اليمنى (الأرقام محاذاة لليمين)
            const c = money.reduce((b, l) => (Math.abs(l.r - i.r) < Math.abs(b.r - i.r) ? l : b));
            rec[c.col] = n;
          }
        }
        const text = row.items.filter((i) => i.x > date.r).sort((a, b) => b.x - a.x);
        const ids = text.filter((i) => i.x >= codeLeft && /^\d+$/.test(i.str));
        rec.code = ids.find((i) => !at('seq') || i.r < at('seq').x)?.str || null;
        rec.name = text.filter((i) => i.x >= nameLeft && !ids.includes(i)).map((i) => i.str).join(' ');
        rec.group = text.filter((i) => i.x < nameLeft).map((i) => i.str).join(' ');
        const r = finish(rec);
        if (r) out.push(r);
      }
    }
  } finally {
    await doc.destroy();
  }
  return out;
}

/** تشابه اسمين (0..1) بأزواج الحروف بعد التوحيد — لاختيار الأصل عند تساوي التكلفة */
export function similarity(a, b) {
  const big = (s) => { const k = key(s); const m = new Map(); for (let i = 0; i < k.length - 1; i++) { const g = k.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return [m, Math.max(0, k.length - 1)]; };
  const [ma, na] = big(a); const [mb, nb] = big(b);
  if (!na || !nb) return key(a) === key(b) ? 1 : 0;
  let common = 0; for (const [g, c] of ma) common += Math.min(c, mb.get(g) || 0);
  return (2 * common) / (na + nb);
}
