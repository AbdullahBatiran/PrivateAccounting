process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار قائمة الدخل: المصروفات من سطور قيود المحفوظة (قراءة فقط) والإيرادات من المستخلصات
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-income-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const inc = await import('../src/incomeStatement.js');
const XLSX = (await import('xlsx')).default;

let server; let base; let cookie = ''; let csrf = '';
before(async () => {
  authMod.initSetupCode();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); try { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ويندوز */ } });
async function req(method, url, form) {
  const h = cookie ? { cookie } : {};
  let body;
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams({ _csrf: csrf, ...form }).toString(); }
  const res = await fetch(base + url, { method, headers: h, body, redirect: 'manual' });
  for (const s of res.headers.getSetCookie?.() || []) { const [kv] = s.split(';'); if (kv.startsWith('sid=')) cookie = kv; }
  const type = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  const text = type.includes('text') ? buf.toString('utf8') : '';
  const m = text.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1];
  return { status: res.status, text, buf };
}

test('قائمة الدخل: تصنيف البنود، وربط الدور بالمدن، والإيراد بعد الخصم، والإيراد الثابت سطر مستقل', async () => {
  assert.equal(inc.classify('42102007', 'سداد رواتب موظفات دار تبوك'), 'رواتب و تأمينات');
  assert.equal(inc.classify('42102007', 'الصقور الكاسرة للحراسة الأمنية'), 'حراسات أمنية');
  assert.equal(inc.classify('42102006', 'عهدة دار جدة إعاشة'), 'إعاشة / كسوة / مستلزمات');
  assert.equal(inc.classify('42102006', 'سكن فندق الحالات'), 'إيجار / فنادق');
  assert.equal(inc.classify('42301009', ''), 'كهرباء / هاتف / أنترنت / مياه');
  assert.deepEqual(['دار جده', 'دار سكاكا', 'القريات', 'بيشة', 'دار عسير', 'أبها'].map(inc.cityOf), ['جدة', 'الجوف', 'الجوف', 'عسير', 'عسير', 'عسير']);

  const ins = db.prepare('INSERT INTO qoyod_lines (entry_id, side, idx, date, project_id, project_name, account_id, account_code, account_name, amount, category, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  ins.run(1, 'D', 0, `${YEAR}-03-05`, 2, 'دار جدة', 10, '42102006', 'مصروفات الدار', 1000, 'إعاشة / كسوة / مستلزمات', '');
  ins.run(1, 'D', 1, `${YEAR}-03-07`, 11, 'دار سكاكا', 11, '42102007', 'دعم الإيواء', 500, 'رواتب و تأمينات', '');
  ins.run(2, 'C', 0, `${YEAR}-03-08`, 2, 'دار جدة', 10, '42102006', 'مصروفات الدار', -100, 'إعاشة / كسوة / مستلزمات', ''); // عكس قيد
  const rev = (period) => (period !== `${YEAR}-03` ? null : {
    totals: { fixedNet: 260869.57 },
    regions: [{ net: 2900, dars: [{ dar: 'جدة', amount: 2000 }, { dar: 'الطائف', amount: 1000 }] }, { net: 600, dars: [{ dar: 'سكاكا', amount: 400 }, { dar: 'القريات', amount: 200 }] }],
  });
  const d = inc.incomeStatement(YEAR, rev);
  const jed = d.cities.find((c) => c.city === 'جدة');
  assert.equal(jed.rev[2], Math.round((2000 / 3000) * 2900 * 100) / 100);
  assert.equal(jed.exp[2], 900);
  assert.equal(jed.cats['إعاشة / كسوة / مستلزمات'], 900);
  const jouf = d.cities.find((c) => c.city === 'الجوف');
  assert.deepEqual([jouf.rev[2], jouf.exp[2]], [600, 500]);
  assert.equal(d.totals.fixedTotal, 260869.57);
  assert.equal(d.totals.netTotal, Math.round((2900 + 600 + 260869.57 - 1400) * 100) / 100);
  assert.deepEqual(d.hasRevenue.map(Boolean).indexOf(true), 2);

  await req('GET', '/setup');
  await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  let r = await req('GET', `/admin/income?year=${YEAR}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /التحليل المالي للدور \d{4}/);
  assert.match(r.text, /مفتاح قيود غير موجود/);
  r = await req('GET', `/admin/income/excel?year=${YEAR}`);
  const wb = XLSX.read(r.buf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['قائمة الدخل', 'تفاصيل المصروفات', 'تفاصيل الإيرادات']);
});
