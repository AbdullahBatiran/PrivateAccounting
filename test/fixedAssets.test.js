process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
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
  // نهاية «سجل الأصول الثابتة»: صف إجمالي التكلفة والإهلاك وصافي القيمة للأصول المعروضة
  {
    const page = (await req('GET', `/admin/assets?year=${YEAR}`)).text;
    const feet = [...page.matchAll(/<tr class="fa-reg-total">([\s\S]*?)<\/tr>/g)].map((f) => [...f[1].matchAll(/<b dir="ltr">([\d,.-]+)<\/b>/g)].map((m) => Number(m[1].replace(/,/g, ''))));
    const nums = feet[0];
    const foot = page.match(/<tr class="fa-reg-total">([\s\S]*?)<\/tr>/)[1];
    assert.match(foot, /ولا يدخل فيه 1 أصل مستبعد تكلفتها 2,000\.00/);
    // الإجمالي الأخير = النموذج بالهللة (بعد سطور الفرق الذي لا يُعرف أصله)
    assert.deepEqual(feet.at(-1), [fa.total.costEnd, Math.round((fa.total.accumEnd - fa.total.dep) * 100) / 100, fa.total.dep, fa.total.accumEnd, fa.total.nbvEnd]);
    const reg = db.prepare('SELECT id, cost FROM fixed_assets WHERE deleted_at IS NULL AND disposed_date IS NULL').all();
    const sum = (k) => Math.round(reg.reduce((s, a) => s + (fa.perAsset.get(a.id)?.[k] || 0), 0) * 100) / 100;
    assert.equal(nums.length, 5, foot);
    assert.deepEqual(nums, [Math.round(reg.reduce((s, a) => s + a.cost, 0) * 100) / 100, sum('prior'), sum('dep'), sum('accum'), Math.round((reg.reduce((s, a) => s + a.cost, 0) - sum('accum')) * 100) / 100]);
  }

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

test('إهلاك الأصول القديمة من "تقرير الأصول" في قيود: مطابقة بالتكلفة والاسم ثم إكمال القسط الثابت', async () => {
  // أصلان قديمان (بلا تاريخ شراء = ضمن الرصيد المعتمد) بنفس التكلفة واسمين مختلفين، وثالث لا يوجد في التقرير
  const add = (name, cost) => db.prepare("INSERT INTO fixed_assets (name, category, grp, cost) VALUES (?, 'تجهيزات الدور', 'shelters', ?)").run(name, cost);
  add('ثلاجة دار تجريبية', 4000); add('كاميرات دار تجريبية', 4000); add('سرير تجريبي', 1000);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['تقرير الأصول - اجمالى'],
    ['م', 'كود الأصل', 'اسم الأصل', 'المجموعة', 'تاريخ التشغيل', 'القيمة الأولية', 'الإهلاك الأولي', 'الإهلاك', 'الإضافة', 'الاستبعاد', 'القيمة الحالية'],
    [1, 901, 'كاميرات دار تجريبيه', 'تجهيزات الدور', `${YEAR - 1}/09/01`, '4,000.00', '', '200.00', '', '', '3,800.00'],
    [2, 902, 'ثلجة دار تجريبية', 'تجهيزات الدور', `${YEAR - 1}/10/01`, 4000, '', 150, '', '', 3850],
    [3, 903, 'أصل غير موجود', 'تجهيزات الدور', `${YEAR - 1}/10/01`, 777, '', 10, '', '', 767],
  ]), 'Sheet1');
  await req('GET', `/admin/assets?year=${YEAR}`);
  const fd = new FormData(); fd.append('_csrf', csrf); fd.append('year', String(YEAR)); fd.append('acc_year', String(YEAR - 1));
  fd.append('file', new Blob([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })]), 'تقرير الأصول.xlsx');
  const res = await fetch(`${base}/admin/assets/fixed/dep-report`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  assert.equal(res.status, 302);
  const get = (name) => db.prepare('SELECT * FROM fixed_assets WHERE name = ?').get(name);
  assert.deepEqual([get('كاميرات دار تجريبية').asset_code, get('كاميرات دار تجريبية').open_accum, get('كاميرات دار تجريبية').dep_start], ['901', 200, `${YEAR - 1}-09-01`]);
  assert.deepEqual([get('ثلاجة دار تجريبية').asset_code, get('ثلاجة دار تجريبية').open_accum, get('ثلاجة دار تجريبية').open_year], ['902', 150, YEAR - 1]);
  assert.equal(get('سرير تجريبي').open_accum, null);
  // السنة: سنة كاملة بنسبة المجموعة (10% × 4000 = 400)، والسنة التالية كذلك
  let fa = netFixedAssets(YEAR);
  assert.deepEqual(fa.perAsset.get(get('كاميرات دار تجريبية').id), { dep: 400, accum: 600, nbv: 3400, prior: 200, old: true });
  assert.equal(fa.perAsset.get(get('سرير تجريبي').id), undefined);
  fa = netFixedAssets(YEAR + 1);
  assert.deepEqual(fa.perAsset.get(get('ثلاجة دار تجريبية').id), { dep: 400, accum: 950, nbv: 3050, prior: 550, old: true });
  const log = db.prepare("SELECT summary, details FROM audit_log WHERE action = 'fixed_asset_import' ORDER BY id DESC").get();
  assert.match(log.summary, /2 أصل مطابق/);
  assert.match(log.details, /أصل غير موجود/);
  const r = await req('GET', `/admin/assets?year=${YEAR}`);
  assert.match(r.text, /أصول قديمة لها مجمع إهلاك من قيود: <b>2<\/b>/);
  // عمود إهلاك الأعوام السابقة قبل إهلاك السنة، ثم مجمع الإهلاك = مجموعهما
  assert.match(r.text, new RegExp(`<th>إهلاك الأعوام السابقة</th><th>إهلاك ${YEAR}</th><th>مجمع الإهلاك</th>`));
  const x = await req('GET', `/admin/assets/net.xlsx?year=${YEAR}`);
  assert.equal(x.status, 200);
  const reg = XLSX.read(x.buf, { type: 'buffer' }).Sheets['سجل الأصول'];
  assert.equal(reg.I2.v, 'إهلاك الأعوام السابقة');
  const camRow = Object.keys(reg).find((k) => /^D\d+$/.test(k) && reg[k].v === 'كاميرات دار تجريبية').slice(1);
  assert.deepEqual([reg[`I${camRow}`].v, reg[`J${camRow}`].v, reg[`K${camRow}`].v], [200, 400, 600]);
});

test('أصل قديم مجمعه = التكلفة − 1 بقرار المشرفة: يبقى بقيمة ريال ولا يُهلك، ولا يستبدله استيراد قيود', async () => {
  const { KEEP_ACCUM_NOTE, matchAssetReport, applyAssetReport } = await import('../src/fixedAssets.js');
  const id = Number(db.prepare(`INSERT INTO fixed_assets (name, category, grp, cost, asset_code, open_accum, open_year, notes)
    VALUES ('طابعة قديمة تجريبية', 'أجهزة', 'equipment', 300, '9301', 299, ?, ?)`).run(YEAR - 1, `${KEEP_ACCUM_NOTE} مستبعد في قيود`).lastInsertRowid);
  for (const y of [YEAR, YEAR + 3]) assert.deepEqual(netFixedAssets(y).perAsset.get(id), { dep: 0, accum: 299, nbv: 1, prior: 299, old: true });
  const { matched } = matchAssetReport([{ code: '9301', name: 'طابعة قديمة تجريبية', cost: 300, accum: 120, start: null }]);
  assert.equal(matched.length, 1);
  assert.equal(applyAssetReport(matched, YEAR - 1), 0);
  assert.equal(db.prepare('SELECT open_accum FROM fixed_assets WHERE id = ?').get(id).open_accum, 299);
});

test('أصل جديد مجمعه في نهاية سنة بقرار المشرفة: إهلاك تلك السنة = المجمع المحدد، ثم يكمل بالقسط الثابت', async () => {
  const { KEEP_ACCUM_NOTE } = await import('../src/fixedAssets.js');
  const add = (notes) => Number(db.prepare(`INSERT INTO fixed_assets (name, category, grp, cost, purchase_date, open_accum, open_year, notes)
    VALUES ('أثاث دار جديد تجريبي', 'أثاث', 'furniture', 1000, ?, 50.18, ?, ?)`).run(`${YEAR}-07-08`, YEAR, notes).lastInsertRowid);
  const kept = add(KEEP_ACCUM_NOTE); const auto = add(null);
  assert.deepEqual(netFixedAssets(YEAR).perAsset.get(kept), { prior: 0, dep: 50.18, accum: 50.18, nbv: 949.82 });
  assert.equal(netFixedAssets(YEAR).perAsset.get(auto).dep, 50); // بلا علامة المشرفة: من شهر الشراء كالمعتاد
  assert.deepEqual(netFixedAssets(YEAR + 1).perAsset.get(kept), { prior: 50.18, dep: 100, accum: 150.18, nbv: 849.82 });
  db.prepare('UPDATE fixed_assets SET deleted_at = created_at WHERE id IN (?, ?)').run(kept, auto);
});

test('مطابقة السجل مع القوائم المالية: المستبعد قبل الرصيد المعتمد لا يدخل، والفرق الباقي سطر مستقل، والمستبعد لاحقاً بمجمعه الفعلي', async () => {
  const { registerMatch, importRegister } = await import('../src/fixedAssets.js');
  db.exec('UPDATE fixed_assets SET deleted_at = created_at WHERE deleted_at IS NULL; DELETE FROM fixed_asset_opening; DELETE FROM fixed_asset_dep_override');
  db.prepare("UPDATE fixed_asset_groups SET full_dep_cost = 0").run();
  db.prepare('INSERT INTO fixed_asset_opening (year, grp, cost, accum) VALUES (?,?,?,?)').run(YEAR - 1, 'furniture', 2900, 700);
  const add = (ref, name, cost, accum, gone = null) => db.prepare(`INSERT INTO fixed_assets (ref, name, category, grp, cost, purchase_date, open_accum, open_year, disposed_date)
    VALUES (?, ?, 'آلات ومعدات', 'furniture', ?, ?, ?, ?, ?)`).run(ref, name, cost, `${YEAR - 5}-01-01`, accum, YEAR - 1, gone);
  add('m1', 'طاولة أ', 1000, 300); add('m2', 'طاولة ب', 2000, 410, `${YEAR}-06-30`); add('m3', 'كرسي مستبعد', 5000, 4999, `${YEAR - 4}-12-31`);
  const fa = netFixedAssets(YEAR);
  const row = fa.rows.find((x) => x.key === 'furniture');
  const m = registerMatch(fa).rows.find((x) => x.key === 'furniture');
  assert.deepEqual([m.base.reg.cost, m.base.reg.accum, m.base.diff.cost, m.base.diff.accum], [3000, 710, -100, -10]);
  // استبعاد السنة بمجمع الأصل نفسه (410) لا بنسبة المجموعة، فيبقى الفرق ثابتاً
  assert.deepEqual([row.disposals, row.dispAccum, row.dep], [2000, 410, 100]);
  assert.deepEqual([m.end.diff.cost, m.end.diff.accum, m.end.diff.dep], [-100, -10, 0]);
  assert.equal(registerMatch(netFixedAssets(YEAR + 2)).rows.find((x) => x.key === 'furniture').end.diff.nbv, -90);
  let r = await req('GET', `/admin/assets?year=${YEAR}`);
  assert.match(r.text, /فرق عن القوائم المالية لا يُعرف أصله: <b>أثاث مكتبي<\/b>/);
  assert.match(r.text, /id="fa-match"/);
  r = await req('GET', `/admin/assets/net.xlsx?year=${YEAR}`);
  const sh = XLSX.utils.sheet_to_json(XLSX.read(r.buf, { type: 'buffer' }).Sheets['سجل الأصول'], { header: 1, defval: '' });
  const last = sh.at(-1).filter((x) => x !== '');
  assert.equal(last[0], 'الإجمالي المطابق لنموذج صافي الأصول الثابتة');
  assert.deepEqual(last.slice(1), [fa.total.costEnd, Math.round((fa.total.accumEnd - fa.total.dep) * 100) / 100, fa.total.dep, fa.total.accumEnd, fa.total.nbvEnd]);
  // إعادة استيراد السجل بنفس التصنيف لا تغيّر المجموعة المختارة
  importRegister([{ ref: 'm1', name: 'طاولة أ', category: 'آلات ومعدات', grp: 'equipment', depreciable: 1, cost: 1000 }].map((x) => ({ barcode: null, purchase_date: null, dep_start: null, location: null, ...x })), null);
  assert.equal(db.prepare("SELECT grp FROM fixed_assets WHERE ref = 'm1' AND deleted_at IS NULL").get().grp, 'furniture');
});
