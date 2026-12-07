// اختبار الأصول الثابتة: الرصيد المعتمد، الإهلاك بالقسط الثابت، الإضافات والاستبعادات، استيراد السجل، ونموذج صافي الأصول الثابتة
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-fa-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const { netFixedAssets } = await import('../src/fixedAssets.js');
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


test('الأصول الثابتة: رصيد معتمد ثم إهلاك بالقسط الثابت، إضافات من شهر الشراء، واستبعاد، ونموذج السنة القادمة', async () => {
  await req('GET', '/setup');
  await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  let r = await req('GET', `/admin/assets?year=${YEAR}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /لم يُدخل بعد رصيد معتمد/);

  // الرصيد المعتمد في 31/12 من السنة السابقة (أرقام تجريبية)
  r = await req('POST', '/admin/assets/settings', {
    year: String(YEAR), base_year: String(YEAR - 1),
    rate_land: '0', full_land: '0', cost_land: '50000', accum_land: '0',
    rate_furniture: '10', full_furniture: '0', cost_furniture: '100000', accum_furniture: '40000',
    rate_cars: '20', full_cars: '80000', cost_cars: '110000', accum_cars: '95000',
    rate_equipment: '10', full_equipment: '0', cost_equipment: '0', accum_equipment: '0',
    rate_signs: '10', full_signs: '0', cost_signs: '0', accum_signs: '0',
    rate_shelters: '10', full_shelters: '0', cost_shelters: '0', accum_shelters: '0',
  });
  assert.equal(r.status, 302);

  // سجل الأصول من Excel بنفس أعمدة تصدير قيود
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['الرقم المرجعي للأصل', 'اسم الأصل', 'باركود الأصل', 'تصنيف الأصل ', 'قابل للإهلاك؟', 'مرجع الأصل المسجل', 'باركود الأصل المسجل', 'تاريخ الشراء ', 'تاريخ بداية الإهلاك', 'سعر الشراء'],
    ['1', 'أرض تجريبية', '1001', 'الأراضي', 'لا', '', '', '', '', 50000],
    ['2', 'مكتب خشب', '1002', 'الأثاث', 'نعم', '', '', '', '', 2000],
    ['3', 'خزانة جديدة', '1003', 'تجهيزات الدور', 'نعم', '', '', `${YEAR}-07-15`, '', 1200],
    ['4', 'طابعة', '1004', 'أجهزة الحاسب وملحقاته', 'نعم', '', '', `${YEAR}-01-10`, '', 3000],
  ]), 'أصول ثابته');
  await req('GET', `/admin/assets?year=${YEAR}`);
  const fd = new FormData(); fd.append('_csrf', csrf); fd.append('year', String(YEAR));
  fd.append('file', new Blob([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })]), 'أصول.xlsx');
  let res = await fetch(`${base}/admin/assets/fixed/import`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  assert.equal(res.status, 302);
  const grp = (name) => db.prepare('SELECT grp, depreciable FROM fixed_assets WHERE name = ?').get(name);
  assert.deepEqual([grp('أرض تجريبية').grp, grp('أرض تجريبية').depreciable, grp('مكتب خشب').grp, grp('خزانة جديدة').grp, grp('طابعة').grp], ['land', 0, 'furniture', 'shelters', 'equipment']);
  // إعادة الاستيراد تحدّث ولا تكرر
  res = await fetch(`${base}/admin/assets/fixed/import`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM fixed_assets WHERE deleted_at IS NULL').get().n, 4);

  // استبعاد المكتب القديم في مارس
  const desk = db.prepare("SELECT id FROM fixed_assets WHERE name = 'مكتب خشب'").get().id;
  await req('GET', `/admin/assets?year=${YEAR}`);
  r = await req('POST', '/admin/assets/fixed', { year: String(YEAR), id: String(desk), name: 'مكتب خشب', grp: 'furniture', cost: '2000', disposed_date: `${YEAR}-03-01` });
  assert.equal(r.status, 302);

  let fa = netFixedAssets(YEAR);
  const row = (k) => fa.rows.find((x) => x.key === k);
  assert.equal(fa.baseline, YEAR - 1);
  // السيارات: النسبة × (110000 − 80000 مهلكة بالكامل) = 6000، بحد أقصى صافي القيمة 15000
  assert.equal(row('cars').dep, 6000);
  // الأثاث: استبعاد 2000 ومجمع إهلاكه بنسبة المجموعة (40%) = 800؛ الإهلاك 10% × (100000 − 2000) = 9800
  assert.deepEqual([row('furniture').disposals, row('furniture').dispAccum, row('furniture').dep, row('furniture').costEnd, row('furniture').accumEnd], [2000, 800, 9800, 98000, 49000]);
  // الإضافات تُهلك من شهر الشراء: خزانة يوليو (6 أشهر) = 60، طابعة يناير (12 شهراً) = 300
  assert.deepEqual([row('shelters').additions, row('shelters').dep, row('equipment').dep], [1200, 60, 300]);
  assert.equal(row('land').dep, 0);
  assert.equal(fa.total.nbvEnd, Math.round((fa.total.costEnd - fa.total.accumEnd) * 100) / 100);
  assert.equal(fa.perAsset.get(db.prepare("SELECT id FROM fixed_assets WHERE name = 'خزانة جديدة'").get().id).nbv, 1140);

  // نموذج السنة القادمة: يبدأ من نهاية هذه السنة
  fa = netFixedAssets(YEAR + 1);
  assert.equal(row('shelters').costOpen, 1200);
  assert.equal(row('shelters').dep, 120);
  assert.equal(row('furniture').accumOpen, 49000);
  assert.equal(row('cars').dep, 6000);

  // تعديل إهلاك سنة يدوياً، ثم إرجاعه للتلقائي
  await req('GET', `/admin/assets?year=${YEAR}`);
  await req('POST', '/admin/assets/settings', { year: String(YEAR), dep_cars: '5500' });
  fa = netFixedAssets(YEAR);
  assert.deepEqual([row('cars').dep, row('cars').overridden, row('cars').depCalc], [5500, true, 6000]);
  await req('POST', '/admin/assets/settings', { year: String(YEAR), dep_cars: '' });
  fa = netFixedAssets(YEAR);
  assert.equal(row('cars').dep, 6000);

  // الصفحة والتنزيل
  r = await req('GET', `/admin/assets?year=${YEAR}`);
  assert.match(r.text, /صافي الأصول الثابتة — السنة المنتهية في 31 ديسمبر/);
  assert.match(r.text, /سجل الأصول الثابتة/);
  r = await req('GET', `/admin/assets/net.xlsx?year=${YEAR}`);
  const x = XLSX.read(r.buf, { type: 'buffer' });
  assert.deepEqual(x.SheetNames, ['صافي الأصول الثابتة', String(YEAR), 'سجل الأصول']);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'fixed_asset_import'").get());
});
