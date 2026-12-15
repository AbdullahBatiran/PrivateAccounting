// ترحيل الإهلاك إلى قيود: تطابق النموذج مع السجل، والقيد المقترح بعد طرح المسجّل في قيود، ومنع التكرار (خادم قيود وهمي)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const entries = new Map(); // القيود في قيود الوهمي
const posts = []; let nextId = 500; let drop = false; let refuse = 0; // refuse: يرفض القيد رقم n القادم
const ACC = [
  [249, '41305', 'مصاريف الاستهلاك - الأثاث المكتبي', 'Expense', 0], [485, '22501005', 'مجمع إهلاك - الأثاث المكتبي', 'Liability', 50],
  [679, '41303001', 'مصروف إهلاك - الات ومعدات', 'Expense', 0], [802, '2250100301', 'مجمع إهلاك - الات ومعدات.', 'Liability', 0],
  [254, '41310', 'مصاريف الاستهلاك - الحاسب', 'Expense', 25.5], [490, '22501010', 'مجمع إهلاك - الحاسب', 'Liability', 25.5],
  [7, '1111', 'بنك تجريبي', 'Asset', 1000],
].map(([id, code, name_ar, type, balance]) => ({ id, code, name_ar, type, balance: String(balance) }));
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/2.0/accounts') return res.end(JSON.stringify({ accounts: ACC }));
    if (req.method === 'GET' && req.url === '/2.0/journal_entries') return res.end(JSON.stringify({ journal_entries: [...entries.values()], pagination: { total_pages: 1 } }));
    const m = req.url.match(/^\/2\.0\/journal_entries\/(\d+)$/);
    if (req.method === 'GET' && m && entries.has(Number(m[1]))) return res.end(JSON.stringify({ journal_entry: entries.get(Number(m[1])) }));
    if (req.method === 'POST' && req.url === '/2.0/journal_entries') {
      const e = { id: nextId, ...JSON.parse(body).journal_entry };
      const sum = (l) => Math.round(l.reduce((t, x) => t + x.amount, 0) * 100);
      // كما في قيود: 100 سطر كحد أقصى، والقيد متوازن
      if (e.debit_amounts.length + e.credit_amounts.length > 100 || sum(e.debit_amounts) !== sum(e.credit_amounts) || (refuse && --refuse === 0)) { res.statusCode = 422; return res.end('{"error":"مرفوض"}'); }
      nextId++;
      posts.push(e); entries.set(e.id, e);
      // المصروف يزيد بالمدين وينقص بالدائن، والمجمع بالعكس
      for (const [side, list] of [[1, e.debit_amounts], [-1, e.credit_amounts]]) for (const l of list) { const a = ACC.find((x) => x.id === l.account_id); a.balance = String(Number(a.balance) + l.amount * (a.type === 'Expense' ? side : -side)); }
      if (drop) { drop = false; return req.socket.destroy(); }
      return res.end(JSON.stringify(e));
    }
    res.statusCode = 404; return res.end('{}');
  });
});
await new Promise((r) => fake.listen(0, r));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-dep-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop');
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 2);
process.env.QOYOD_BASE_URL = `http://127.0.0.1:${fake.address().port}/2.0`;
process.env.QOYOD_API_KEY = 'test-key';

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const { netFixedAssets } = await import('../src/fixedAssets.js');
const { setEnabled } = await import('../src/qoyod.js');
const { systemDepreciation, entryParts, entryLines, debitTotal } = await import('../src/depreciationEntry.js');
const { splitParts, segLines } = await import('../public/js/dep-split.mjs');

let server; let base; let cookie = ''; let csrf = '';
before(async () => {
  authMod.initSetupCode();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); fake.close(); try { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ويندوز */ } });
async function req(method, url, form) {
  const h = cookie ? { cookie } : {};
  let body;
  if (form) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries({ _csrf: csrf, ...form })) for (const x of [].concat(v)) sp.append(k, x);
    body = sp.toString();
  }
  const res = await fetch(base + url, { method, headers: h, body, redirect: 'manual' });
  for (const s of res.headers.getSetCookie?.() || []) { const [kv] = s.split(';'); if (kv.startsWith('sid=')) cookie = kv; }
  const text = await res.text();
  const m = text.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1];
  return { status: res.status, location: res.headers.get('location'), text };
}
const URL_ = '/admin/assets/depreciation';
const page = (y = YEAR) => req('GET', `${URL_}?year=${y}`);
const idOf = (name) => db.prepare('SELECT id FROM fixed_assets WHERE name = ? AND deleted_at IS NULL').get(name).id;
const A = (name) => `amount_${idOf(name)}`;
/** الحقول كما تظهر في الصفحة */
function formOf(text, y = YEAR) {
  const f = { year: String(y), use: [...text.matchAll(/name="use" value="([^"]+)" (checked)?/g)].filter((m) => m[2]).map((m) => m[1]) };
  for (const n of ['stamp', 'date']) f[n] = text.match(new RegExp(`name="${n}" value="([^"]*)"`))[1];
  f.description = `إهلاك تجريبي ${y}`;
  for (const m of text.matchAll(/name="((?:amount|deduct|expense|accum)_\w+)" value="([^"]*)"/g)) f[m[1]] = m[2];
  return f;
}

test('إهلاك الأصول القديمة في النموذج = إهلاكها في السجل، والمهلك بالكامل لا يُهلك مرة أخرى', async () => {
  await req('GET', '/setup');
  await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  const open = db.prepare('INSERT INTO fixed_asset_opening (year, grp, cost, accum) VALUES (?,?,?,?)');
  open.run(YEAR - 1, 'furniture', 1500, 649); open.run(YEAR - 1, 'equipment', 2000, 0);
  const add = db.prepare('INSERT INTO fixed_assets (name, category, grp, cost, purchase_date, open_accum, open_year) VALUES (?,?,?,?,?,?,?)');
  const old = `${YEAR - 3}-01-01`;
  add.run('مكتب تجريبي', 'الأثاث', 'furniture', 600, old, 90, YEAR - 1);
  add.run('خزانة تجريبية', 'الأثاث', 'furniture', 400, old, 60, YEAR - 1);
  db.prepare("UPDATE fixed_assets SET ref = '12' WHERE name = 'مكتب تجريبي'").run();
  add.run('كرسي مهلك', 'الأثاث', 'furniture', 500, old, 499, YEAR - 1);
  add.run('جهاز تجريبي', 'آلات ومعدات', 'equipment', 1200, old, 0, YEAR - 1);
  // السجل لا يغطي رصيد الأجهزة (1200 من 2000): تبقى بالنسبة
  let fa = netFixedAssets(YEAR); const row = (k) => fa.rows.find((r) => r.key === k);
  assert.deepEqual([row('furniture').dep, row('furniture').fromRegister], [100, true], '10% × 1000 فقط، لا 10% × 1500');
  assert.deepEqual([row('equipment').dep, row('equipment').fromRegister], [200, false]);
  let r = await req('GET', `/admin/assets?year=${YEAR}`);
  assert.match(r.text, /يختلف عن النموذج بمبلغ <b>80\.00<\/b>: أجهزة وآلات وعدد \(محسوب بالنسبة/);
  add.run('حاسب تجريبي', 'أجهزة الحاسب وملحقاته', 'equipment', 800, old, 0, YEAR - 1);
  fa = netFixedAssets(YEAR);
  assert.deepEqual([row('equipment').dep, row('equipment').fromRegister, fa.total.dep], [200, true, 300]);
  r = await req('GET', `/admin/assets?year=${YEAR}`);
  assert.match(r.text, /في سجل الأصول: <b>300\.00<\/b> — مطابق للنموذج/);
});

test('بنود القيد: الأجهزة حسب تصنيفها، والتعديل اليدوي للمجموعة يوزَّع، والمجموع = النموذج', () => {
  const of = (y = YEAR) => Object.fromEntries(systemDepreciation(y).lines.map((l) => [l.key, l.sys]));
  assert.deepEqual(of(), { furniture: 100, machines: 120, computers: 80 });
  db.prepare(`INSERT INTO fixed_asset_dep_override (year, grp, dep) VALUES (?, 'equipment', 100.01)`).run(YEAR);
  const o = of();
  assert.equal(Math.round((o.machines + o.computers) * 100) / 100, 100.01);
  // الأصول داخل كل بند: مجموعها = البند بالهللة حتى عند التوزيع بالنسبة
  for (const l of systemDepreciation(YEAR).lines) {
    assert.equal(Math.round(l.items.reduce((t, x) => t + x.dep, 0) * 100) / 100, l.sys, l.name);
    assert.equal(l.scaled, l.key !== 'furniture');
  }
  db.prepare('DELETE FROM fixed_asset_dep_override').run();
  // المهلك بالكامل لا يدخل، وكل أصل بإهلاكه في السجل
  assert.deepEqual(systemDepreciation(YEAR).lines[0].items.map((x) => [x.ref, x.name, x.dep]), [['12', 'مكتب تجريبي', 60], ['', 'خزانة تجريبية', 40]]);
});

test('سطور القيد: سطر مدين لكل أصل، والمجمع سطر لكل حساب، والمسجّل مسبقاً بسطر معاكس، والقيد متوازن', () => {
  const lines = [
    { key: 'a', name: 'بند', amount: 70, deduct: 30, expense: 1, accum: 2, items: [{ id: '1', ref: '5', name: 'س', amount: 60 }, { id: '2', ref: '', name: 'ص', amount: 40 }] },
    { key: 'b', name: 'مستبعد', amount: 0, expense: 3, accum: 4 },
  ];
  const parts = entryParts(lines, 'وصف');
  assert.deepEqual(parts.map((p) => [p.description, p.debit]), [['وصف', 130]]);
  const out = entryLines(2030, lines, parts[0]);
  assert.deepEqual(out.map((l) => [l.account, l.debit, l.credit]), [[1, 60, 0], [1, 40, 0], [2, 30, 0], [2, 0, 100], [1, 0, 30]]);
  assert.equal(out[0].comment, 'إهلاك 2030 - س (مرجع 5)');
  assert.equal(out[1].comment, 'إهلاك 2030 - ص');
  assert.equal(debitTotal(lines), 130);
});

test('التقسيم: لا قيد يتجاوز 100 سطر، وكل الأصول مرة واحدة، وبأقل عدد من القيود', () => {
  const size = (p) => p.reduce((t, s) => t + segLines(s), 0);
  // 258 أصلاً في 8 حسابات، ثلاثة منها فيها مسجّل مسبق: ثلاثة قيود
  const real = [58, 1, 13, 9, 7, 4, 1, 165].map((n, i) => ({ key: `k${i}`, n, deduct: [3, 4, 7].includes(i) }));
  assert.deepEqual(splitParts(real).map(size), [97, 100, 76]);
  for (const groups of [real, [{ key: 'a', n: 99 }], [{ key: 'a', n: 100 }], [{ key: 'a', n: 97, deduct: true }], [{ key: 'a', n: 98, deduct: true }], [{ key: 'a', n: 60 }, { key: 'b', n: 60 }, { key: 'c', n: 60 }], [{ key: 'a', n: 97 }, { key: 'b', n: 500, deduct: true }]]) {
    const parts = splitParts(groups);
    for (const p of parts) assert.ok(size(p) <= 100 && p.every((s) => s.to > s.from));
    for (const g of groups) {
      const segs = parts.flat().filter((s) => s.key === g.key);
      assert.deepEqual(segs.flatMap((s) => Array.from({ length: s.to - s.from }, (_, i) => s.from + i)), Array.from({ length: g.n }, (_, i) => i));
      assert.equal(segs.filter((s) => s.deduct).length, g.deduct ? 1 : 0);
    }
  }
  assert.equal(splitParts([{ key: 'a', n: 60 }, { key: 'b', n: 60 }, { key: 'c', n: 60 }]).length, 2, 'يُقسم البند إن وفّر قيداً');
});

test('القيد المقترح يطرح المسجّل في قيود، ولا يُرسل شيء إلا والربط يعمل', async () => {
  let r = await page();
  assert.equal(r.status, 200);
  assert.match(r.text, /الربط مع قيود متوقف/);
  const f = formOf(r.text);
  assert.deepEqual([f[A('مكتب تجريبي')], f[A('خزانة تجريبية')], f[A('جهاز تجريبي')], f[A('حاسب تجريبي')], f.deduct_computers], ['60.00', '40.00', '120.00', '80.00', '25.50']);
  assert.equal(f[A('كرسي مهلك')], undefined);
  assert.deepEqual(f.use, ['furniture', 'machines', 'computers']);
  assert.match(r.text, /data-dep-total>274\.50</);
  assert.deepEqual([f.expense_computers, f.accum_computers, f.date], ['254', '490', `${YEAR}-12-31`]);
  r = await req('POST', URL_, f);
  assert.equal(r.status, 400);
  assert.equal(posts.length, 0);
  setEnabled(true);
});

test('التحقق قبل الإرسال: التاريخ والمبلغ والحساب، وتغيّر الأرصدة بعد فتح الصفحة', async () => {
  const f = formOf((await page()).text);
  for (const [bad, msg] of [
    [{ date: `${YEAR + 1}-01-01` }, /تاريخ القيد يجب/], [{ [A('مكتب تجريبي')]: '60.50' }, /مكتب تجريبي \(مرجع 12\): المبلغ أكبر من إهلاك السنة/],
    [{ [A('مكتب تجريبي')]: 'abc' }, /المبلغ غير صحيح/], [{ deduct_computers: '25.60' }, /المطروح أكبر من المسجّل/],
    [{ [A('حاسب تجريبي')]: '25.50' }, /فلا يبقى مبلغ للترحيل/], [{ expense_furniture: '7' }, /اختاري حساب مصروف/],
    [{ use: [] }, /لا توجد مبالغ/], [{ use: 'machines', [A('جهاز تجريبي')]: '' }, /لا توجد مبالغ/],
  ]) { const r = await req('POST', URL_, { ...f, ...bad }); assert.equal(r.status, 400); assert.match(r.text, msg); }
  const a = ACC.find((x) => x.id === 254); a.balance = '30';
  const r = await req('POST', URL_, f);
  assert.equal(r.status, 409);
  assert.match(r.text, /حُدّثت المبالغ/);
  a.balance = '25.5';
  assert.equal(posts.length, 0);
});

test('انقطاع الاتصال بعد إنشاء القيد: لا يُرسل قيد ثانٍ، و«التحقق من قيود» يربط القيد الموجود', async () => {
  const f = formOf((await page()).text);
  drop = true;
  let r = await req('POST', URL_, f);
  assert.equal(r.status, 502);
  assert.equal(posts.length, 1);
  r = await req('POST', URL_, f);
  assert.equal(r.status, 400);
  assert.equal(posts.length, 1, 'لا قيد مكرر');
  r = await req('POST', `${URL_}/verify`, { year: String(YEAR) });
  assert.equal(r.status, 302);
  const e = posts[0];
  assert.deepEqual(e.debit_amounts.map((l) => [l.account_id, l.amount]), [[249, 60], [249, 40], [679, 120], [254, 80], [490, 25.5]]);
  assert.deepEqual(e.credit_amounts.map((l) => [l.account_id, l.amount]), [[485, 100], [802, 120], [490, 80], [254, 25.5]]);
  assert.equal(e.debit_amounts[0].comment, `إهلاك ${YEAR} - مكتب تجريبي (مرجع 12)`);
  const row = db.prepare('SELECT * FROM qoyod_dep_entries ORDER BY id DESC').get();
  assert.deepEqual([row.status, row.total], ['done', 274.5]);
  r = await page();
  assert.match(r.text, /أُرسل قيد إهلاك/);
  assert.match(r.text, /<b>500<\/b>/);
  assert.match(r.text, /خزانة تجريبية/);
  assert.doesNotMatch(r.text, /بعد إرسال القيد\. إن كان/);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'qoyod_dep_post'").get());
});

test('بعد الإرسال: إهلاك تلقائي لاحق يظهر تنبيهاً، والسنة التالية لا تطرح إهلاك السنة السابقة', async () => {
  ACC.find((x) => x.id === 254).balance = '90';
  assert.match((await page()).text, /بمبلغ <b>10\.00<\/b> بعد إرسال القيد/);
  ACC.find((x) => x.id === 254).balance = '80';
  const f = formOf((await page(YEAR + 1)).text, YEAR + 1);
  assert.deepEqual([f[A('مكتب تجريبي')], f[A('جهاز تجريبي')], f[A('حاسب تجريبي')], f.deduct_computers], ['60.00', '120.00', '80.00', undefined]);
});

test('حذف القيد من قيود يتيح إرسال قيد جديد، والصفحة للمشرفة فقط', async () => {
  entries.delete(500);
  for (const [id, b] of [[249, 0], [679, 0], [254, 25.5]]) ACC.find((x) => x.id === id).balance = String(b);
  const r = await page();
  assert.match(r.text, /القيد المقترح/);
  const f = formOf(r.text);
  const s = await req('POST', URL_, { ...f, use: ['machines', 'computers'] }); // استبعاد بند
  assert.equal(s.status, 302);
  assert.deepEqual(posts[1].debit_amounts.map((l) => l.account_id), [679, 254, 490]);
  assert.deepEqual(db.prepare('SELECT status FROM qoyod_dep_entries ORDER BY id').all().map((x) => x.status), ['deleted', 'done']);
});

test('أكثر من 100 سطر: عدة قيود، وعند التعثر يُكمل الباقي فقط بلا تكرار، والمحذوف وحده يُعاد', async () => {
  // 210 أصول جديدة في سنة تالية → ثلاثة قيود
  const add = db.prepare('INSERT INTO fixed_assets (name, category, grp, cost, purchase_date) VALUES (?,?,?,?,?)');
  for (let i = 1; i <= 210; i++) add.run(`طاولة ${i}`, 'الأثاث', 'furniture', 100, `${YEAR + 1}-01-01`);
  const Y = YEAR + 1; const n0 = posts.length;
  let f = formOf((await page(Y)).text, Y);
  refuse = 2; // الأول يصل، والثاني يُرفض
  let r = await req('POST', URL_, f);
  assert.equal(r.status, 502);
  assert.equal(posts.length, n0 + 1);
  assert.match(r.text, /وصل 1 من 3 قيود إلى قيود/);
  assert.match(r.text, /إرسال القيود الباقية/);
  assert.match((await req('POST', URL_, f)).text, /أكملي إرسال الباقي/);
  assert.equal(posts.length, n0 + 1, 'لا إرسال جديد قبل الإكمال');
  // الثاني يصل لكن ينقطع الاتصال: يلزم التحقق قبل الإكمال
  drop = true;
  r = await req('POST', `${URL_}/resume`, { year: String(Y) });
  assert.equal(r.status, 502);
  assert.equal(posts.length, n0 + 2);
  assert.match(r.text, /التحقق من قيود/);
  await req('POST', `${URL_}/resume`, { year: String(Y) });
  assert.equal(posts.length, n0 + 2, 'لا إكمال قبل التحقق');
  await req('POST', `${URL_}/verify`, { year: String(Y) });
  assert.match((await page(Y)).text, /وصل 2 من 3 قيود إلى قيود/);
  r = await req('POST', `${URL_}/resume`, { year: String(Y) });
  assert.equal(r.status, 302);
  const mine = posts.slice(n0);
  assert.deepEqual(mine.map((e) => e.description), [1, 2, 3].map((i) => `إهلاك تجريبي ${Y} (${i} من 3)`));
  const items = mine.flatMap((e) => e.debit_amounts.filter((l) => /طاولة/.test(l.comment)));
  assert.equal(new Set(items.map((l) => l.comment)).size, 210);
  assert.equal(items.length, 210, 'كل أصل مرة واحدة');
  const row = db.prepare('SELECT * FROM qoyod_dep_entries ORDER BY id DESC').get();
  assert.deepEqual([row.status, row.reference], ['done', mine.map((e) => e.id).join('، ')]);
  const net = mine.reduce((t, e) => t + [...e.debit_amounts.map((l) => [l, 1]), ...e.credit_amounts.map((l) => [l, -1])].reduce((u, [l, k]) => u + (ACC.find((a) => a.id === l.account_id).type === 'Expense' ? k * l.amount : 0), 0), 0);
  assert.equal(Math.round(net * 100), Math.round(row.total * 100), 'صافي المصروف = مبلغ الإهلاك');
  assert.match((await page(Y)).text, new RegExp(`أُرسل إهلاك ${Y} في 3 قيود`));
  // حذف قيد واحد من قيود: يُعاد وحده
  entries.delete(mine[1].id);
  assert.match((await page(Y)).text, /حُذف من قيود/);
  await req('POST', `${URL_}/resume`, { year: String(Y) });
  assert.equal(posts.length, n0 + 4);
  assert.deepEqual(posts.at(-1).debit_amounts, mine[1].debit_amounts);
  // حذف الكل: قيد جديد من الصفحة
  for (const e of posts.slice(n0)) entries.delete(e.id);
  assert.match((await page(Y)).text, /القيد المقترح/);
  cookie = '';
  assert.equal((await page()).status, 302);
});
