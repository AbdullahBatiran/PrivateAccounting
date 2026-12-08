// نسخة احتياطية لكل بيانات قيود — قراءة فقط (GET)، لا يُكتب أي شيء في قيود.
// الاستخدام: node --env-file=.env scripts/qoyod-backup.js [مجلد_الحفظ]
// يحفظ: ملف JSON لكل نوع بيانات + ملف Excel فيه ورقة لكل نوع + صفحة index.html للتصفح.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import XLSX from 'xlsx';

const BASE = (process.env.QOYOD_BASE_URL || 'https://api.qoyod.com/2.0').replace(/\/+$/, '');
const KEY = (process.env.QOYOD_API_KEY || '').trim();
if (!KEY) { console.error('مفتاح قيود غير موجود في .env'); process.exit(1); }

const today = new Date().toISOString().slice(0, 10);
const OUT = process.argv[2] || path.join(os.homedir(), 'OneDrive', 'Desktop', `نسخة احتياطية قيود ${today}`);
fs.mkdirSync(path.join(OUT, 'json'), { recursive: true });

// أنواع البيانات في واجهة قيود 2.0 (ما لا يتوفر في الحساب يُتجاوز)
const ENDPOINTS = [
  ['accounts', 'دليل الحسابات'],
  ['journal_entries', 'القيود اليدوية'],
  ['customers', 'العملاء'],
  ['vendors', 'الموردون'],
  ['products', 'المنتجات'],
  ['categories', 'التصنيفات'],
  ['product_unit_types', 'وحدات المنتجات'],
  ['inventories', 'المواقع والمستودعات'],
  ['projects', 'المشاريع'],
  ['invoices', 'فواتير المبيعات'],
  ['invoice_payments', 'سندات القبض'],
  ['receipts', 'الإيصالات'],
  ['credit_notes', 'إشعارات دائنة'],
  ['quotes', 'عروض الأسعار'],
  ['bills', 'فواتير المشتريات'],
  ['simple_bills', 'المصروفات'],
  ['bill_payments', 'سندات الصرف'],
  ['debit_notes', 'إشعارات مدينة'],
  ['purchase_orders', 'أوامر الشراء'],
  ['inventory_transfers', 'التحويلات المخزنية'],
  ['transfers', 'التحويلات'],
  ['expenses', 'المصاريف'],
  ['taxes', 'الضرائب'],
  ['tax_rates', 'نسب الضريبة'],
  ['payment_methods', 'طرق الدفع'],
  ['users', 'المستخدمون'],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(p) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    let res;
    try {
      res = await fetch(`${BASE}${p}`, { method: 'GET', headers: { 'API-KEY': KEY, Accept: 'application/json' }, signal: AbortSignal.timeout(60000) });
    } catch (e) {
      if (attempt === 5) throw e;
      await sleep(2000 * attempt); continue;
    }
    if (res.status === 429 || res.status >= 500) { await sleep(3000 * attempt); continue; }
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { /* ليس JSON */ }
    return { status: res.status, data, text };
  }
  return { status: 0, data: null, text: 'فشل بعد 5 محاولات' };
}

function itemsOf(data, key) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data[key])) return data[key];
  if (Array.isArray(data.data)) return data.data;
  const arr = Object.values(data).find(Array.isArray);
  return arr || [];
}

async function fetchAll(key) {
  const out = []; const seen = new Set(); let pages = 0; let expected = null;
  for (let page = 1; page <= 5000; page++) {
    const r = await get(`/${key}?page=${page}`);
    if (r.status === 404 && page === 1) return { status: 'غير متوفر', items: [] };
    if (r.status === 401 || r.status === 403) return { status: `مرفوض (${r.status})`, items: out };
    if (r.status === 404) break; // قيود يُرجع 404 بعد آخر صفحة
    if (r.status !== 200) return { status: page === 1 ? `خطأ (${r.status})` : `توقف عند صفحة ${page} (${r.status})`, items: out };
    const items = itemsOf(r.data, key);
    pages = page;
    let fresh = 0;
    for (const it of items) {
      const id = it && it.id != null ? String(it.id) : JSON.stringify(it);
      if (seen.has(id)) continue;
      seen.add(id); out.push(it); fresh++;
    }
    const p = r.data?.pagination || r.data?.meta || null;
    if (p?.total != null) expected = Number(p.total);
    const total = p && (p.totalPages || p.total_pages || p.last_page);
    if (!items.length || !fresh) break;
    if (total && page >= total) break;
    if (p && !total && !p.next_page) break;
    await sleep(150);
  }
  if (expected != null && expected !== out.length) return { status: `ناقص: ${out.length} من ${expected}`, items: out, pages };
  return { status: 'تم', items: out, pages };
}

// قيمة خلية Excel: الكائنات المتداخلة تُحفظ كنص JSON (حد Excel 32767 حرفاً)
const cell = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v).slice(0, 32000) : v);

const wb = XLSX.utils.book_new();
const summary = [];
const data = {};
for (const [key, label] of ENDPOINTS) {
  process.stdout.write(`${label} (${key})... `);
  let r;
  try { r = await fetchAll(key); } catch (e) { r = { status: `خطأ: ${e.message}`, items: [] }; }
  console.log(`${r.status} — ${r.items.length} سجل`);
  summary.push({ key, label, status: r.status, count: r.items.length });
  if (!r.items.length) continue;
  fs.writeFileSync(path.join(OUT, 'json', `${key}.json`), JSON.stringify(r.items, null, 2));
  const cols = [...new Set(r.items.flatMap((it) => (it && typeof it === 'object' ? Object.keys(it) : ['value'])))];
  const rows = r.items.map((it) => (it && typeof it === 'object' ? Object.fromEntries(cols.map((c) => [c, cell(it[c])])) : { value: cell(it) }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows, { header: cols }), label.slice(0, 31));
  data[key] = r.items;
}

// ورقة بنود القيود: كل بند مدين/دائن في سطر مع اسم الحساب والموقع والمشروع
if (data.journal_entries?.length) {
  const acc = new Map((data.accounts || []).map((a) => [String(a.id), a]));
  const inv = new Map((data.inventories || []).map((i) => [String(i.id), i.ar_name || i.name]));
  const prj = new Map((data.projects || []).map((x) => [String(x.id), x.name]));
  const lines = [];
  for (const e of data.journal_entries) {
    for (const [side, arr] of [['مدين', e.debit_amounts], ['دائن', e.credit_amounts]]) {
      for (const l of arr || []) {
        const a = acc.get(String(l.account_id));
        lines.push({
          'رقم القيد': e.id, 'التاريخ': e.date, 'الوصف': e.description,
          'رمز الحساب': a?.code ?? '', 'الحساب': a?.name_ar || a?.name_en || l.account_id,
          'مدين': side === 'مدين' ? Number(l.amount) || 0 : 0, 'دائن': side === 'دائن' ? Number(l.amount) || 0 : 0,
          'الموقع': inv.get(String(l.inventory_id ?? e.inventory_id)) || '', 'المشروع': prj.get(String(l.project_id ?? e.project_id)) || '',
          'التعليق': (Array.isArray(l.all_comments) ? l.all_comments.filter(Boolean).join(' ') : l.comment) || '',
        });
      }
    }
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(lines), 'بنود القيود');
  summary.push({ key: '-', label: 'بنود القيود (مفصّلة)', status: 'تم', count: lines.length });
}

const sumSheet = XLSX.utils.json_to_sheet(summary.map((s) => ({ 'البيان': s.label, 'المسار': s.key, 'الحالة': s.status, 'عدد السجلات': s.count })));
XLSX.utils.book_append_sheet(wb, sumSheet, 'الملخص');
wb.SheetNames.unshift(wb.SheetNames.pop()); // الملخص أولاً
wb.Workbook = { Views: [{ RTL: true }] };
fs.writeFileSync(path.join(OUT, `بيانات قيود ${today}.xlsx`), XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));

fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ at: new Date().toISOString(), base: BASE, summary }, null, 2));

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rowsHtml = summary.map((s) => `<tr><td>${esc(s.label)}</td><td>${s.count}</td><td>${esc(s.status)}</td><td>${s.count && s.key !== '-' ? `<a href="json/${s.key}.json">${s.key}.json</a>` : '—'}</td></tr>`).join('');
fs.writeFileSync(path.join(OUT, 'index.html'), `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>نسخة احتياطية قيود ${today}</title>
<style>body{font-family:Tahoma,Arial;margin:2rem;background:#f7f7f9}table{border-collapse:collapse;background:#fff}td,th{border:1px solid #ccc;padding:.4rem .8rem}th{background:#eee}</style></head>
<body><h1>نسخة احتياطية لبيانات قيود — ${today}</h1>
<p><a href="بيانات قيود ${today}.xlsx">ملف Excel لكل البيانات (ورقة لكل نوع)</a></p>
<table><tr><th>البيان</th><th>عدد السجلات</th><th>الحالة</th><th>ملف JSON</th></tr>${rowsHtml}</table></body></html>`);

console.log(`\nتم الحفظ في: ${OUT}`);
