// يولّد قائمة مراجعة الميزات (Excel) من docs/FEATURES.md حتى يبقى الملفان متطابقين.
// التشغيل: node scripts/features-checklist.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RichBook } from '../src/xlsxRich.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const md = fs.readFileSync(path.join(root, 'docs', 'FEATURES.md'), 'utf8');

// البنود: «## رقم. القسم» ثم «- **[ID]** النص»
const items = [];
let section = '';
for (const line of md.split(/\r?\n/)) {
  const h = line.match(/^##\s+\d+\.\s+(.+)$/);
  if (h) { section = h[1].replace(/\s*`.*$/, '').trim(); continue; } // بدون مسار الصفحة
  const m = line.match(/^- \*\*\[([A-Z]+-\d+)\]\*\*\s+(.+)$/);
  if (m) items.push({ id: m[1], section, text: m[2].replace(/\*\*/g, '').replace(/`/g, '') });
}
if (!items.length) throw new Error('لم يُقرأ أي بند من FEATURES.md');

const PURPLE = '8B2C94';
const border = { top: 'thin', bottom: 'thin', left: 'thin', right: 'thin', color: 'BFBFBF' };
const head = { font: { b: true, color: 'FFFFFF' }, fill: PURPLE, border, align: { h: 'center', v: 'center', wrap: true } };
const cell = { border, align: { v: 'top', wrap: true, rtl: true } };
const center = { border, align: { h: 'center', v: 'top' } };
const sec = { font: { b: true }, fill: 'EFE3F1', border, align: { v: 'center', rtl: true } };

const wb = new RichBook({ defaultFont: { name: 'Arial', sz: 11 } });

// ملخص النتائج
const sum = wb.sheet('الملخص', { rtl: true, gridlines: false, cols: [2, 40, 12, 12, 12, 12], fitWidth: true });
sum.cell('B2', 'قائمة مراجعة ميزات «القسم المالي» عند استلام النظام', { font: { b: true, sz: 14, color: PURPLE } });
sum.cell('B3', 'في ورقة «البنود» اكتبي في عمود النتيجة: ✓ تعمل، ✗ لا تعمل، ~ تغيّرت بموافقة. والملخص يتحدث تلقائياً.', { font: { sz: 10, color: '595959' } });
['القسم', 'عدد البنود', '✓ تعمل', '✗ لا تعمل', 'لم تُراجع'].forEach((t, i) => sum.cell([5, 1 + i], t, head));
const sections = [...new Set(items.map((x) => x.section))];
const last = items.length + sections.length + 4; // آخر صف في ورقة البنود
sections.forEach((s, i) => {
  const r = 6 + i;
  const rng = (col) => `'البنود'!$${col}$5:$${col}$${last}`;
  sum.cell([r, 1], s, cell);
  sum.cell([r, 2], { f: `COUNTIF(${rng('C')},B${r})`, v: items.filter((x) => x.section === s).length }, center);
  sum.cell([r, 3], { f: `COUNTIFS(${rng('C')},B${r},${rng('E')},"✓")` }, center);
  sum.cell([r, 4], { f: `COUNTIFS(${rng('C')},B${r},${rng('E')},"✗")` }, center);
  sum.cell([r, 5], { f: `C${r}-COUNTIFS(${rng('C')},B${r},${rng('E')},"?*")` }, center);
});
const tr = 6 + sections.length;
const tot = { ...center, font: { b: true }, fill: 'F2F2F2' };
sum.cell([tr, 1], 'الإجمالي', { ...cell, font: { b: true }, fill: 'F2F2F2' });
['C', 'D', 'E', 'F'].forEach((c, i) => sum.cell([tr, 2 + i], { f: `SUM(${c}6:${c}${tr - 1})` }, tot));

// البنود
const sh = wb.sheet('البنود', { rtl: true, gridlines: false, cols: [2, 10, 22, 70, 10, 40], freeze: 'B5', autoFilter: `B4:F${last}`, landscape: true, fitWidth: true, footer: 'صفحة &P من &N', printArea: `B2:F${last}` });
sh.cell('B2', 'بنود ميزات النظام — المرجع: docs/FEATURES.md', { font: { b: true, sz: 14, color: PURPLE } });
['الرقم', 'القسم', 'الميزة', 'النتيجة', 'ملاحظات المراجعة'].forEach((t, i) => sh.cell([4, 1 + i], t, head));
sh.height(4, 22);
let r = 5;
for (const s of sections) {
  sh.merge(`B${r}:F${r}`, s, sec); sh.style(`B${r}:F${r}`, sec); r++;
  for (const it of items.filter((x) => x.section === s)) {
    sh.cell([r, 1], it.id, center);
    sh.cell([r, 2], it.section, { ...cell, font: { sz: 9, color: '7F7F7F' } });
    sh.cell([r, 3], it.text, cell);
    sh.cell([r, 4], '', center);
    sh.cell([r, 5], '', cell);
    r++;
  }
}

const out = path.join(root, 'docs', 'قائمة-مراجعة-الميزات.xlsx');
fs.writeFileSync(out, wb.build());
console.log(`${items.length} بنداً في ${sections.length} قسماً ← ${out}`);
