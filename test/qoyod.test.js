process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// الربط مع قيود: يُختبر على خادم قيود وهمي (لا يتصل بحساب حقيقي). التشغيل: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// خادم قيود وهمي
const calls = [];
let failNext = null;
let lastEntry = null;
let deletedInQoyod = false;
let dropNextPost = false; // يُنشئ القيد ثم يقطع الاتصال قبل الرد (لاختبار منع القيد المكرر)
let dropped = null;
let lastPut = null;
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    calls.push({ method: req.method, url: req.url, key: req.headers['api-key'], body: body ? JSON.parse(body) : null });
    res.setHeader('content-type', 'application/json');
    if (req.headers['api-key'] !== 'test-key') { res.statusCode = 401; return res.end('{"message":"unauthorized"}'); }
    if (failNext) { res.statusCode = 422; res.end(JSON.stringify({ errors: failNext })); failNext = null; return; }
    if (req.method === 'GET' && req.url === '/2.0/accounts') {
      return res.end(JSON.stringify({ accounts: [
        { id: 7, code: '1111', name_ar: 'بنك البلاد', type: 'Asset' },
        { id: 21, code: '5101', name_ar: 'مصروف إعاشة', type: 'Expense' },
        { id: 33, code: '1301', name_ar: 'عهدة دار الرياض', type: 'Asset' },
      ] }));
    }
    if (req.method === 'GET' && req.url === '/2.0/inventories') return res.end(JSON.stringify({ inventories: [{ id: 1, ar_name: 'الإدارة' }, { id: 3, ar_name: 'المساعدات الاجتماعية' }] }));
    if (req.method === 'GET' && req.url === '/2.0/projects') return res.end(JSON.stringify({ projects: [{ id: 5, name: 'دار الرياض', reference: 'PRJ-5' }] }));
    if (req.method === 'POST' && req.url === '/2.0/journal_entries' && dropNextPost) {
      dropNextPost = false;
      dropped = { id: 9002, ...JSON.parse(body).journal_entry };
      return req.socket.destroy();
    }
    if (req.method === 'GET' && req.url === '/2.0/journal_entries') {
      const list = [lastEntry && { id: 9001, date: lastEntry.date, description: lastEntry.description }, dropped && { id: 9002, date: dropped.date, description: dropped.description }].filter(Boolean);
      return res.end(JSON.stringify({ journal_entries: list, pagination: { total_pages: 1 } }));
    }
    if (req.method === 'GET' && req.url === '/2.0/journal_entries/9002' && dropped) return res.end(JSON.stringify({ journal_entry: dropped }));
    if (req.method === 'POST' && req.url === '/2.0/journal_entries') {
      lastEntry = JSON.parse(body).journal_entry;
      return res.end(JSON.stringify({ id: 9001, ...lastEntry }));
    }
    if (req.method === 'PUT' && req.url === '/2.0/journal_entries/9001') {
      lastPut = JSON.parse(body).journal_entry;
      lastEntry = lastPut;
      return res.end(JSON.stringify({ id: 9001, ...lastPut }));
    }
    if (req.method === 'GET' && req.url === '/2.0/journal_entries/9001') {
      if (deletedInQoyod) { res.statusCode = 404; return res.end('{"message":"Invalid journal entry ID."}'); }
      // قيود يحفظ الموقع لكل بند ويتجاهل المشروع (لاختبار التنبيه)
      const strip = (l) => ({ ...l, project_id: null });
      return res.end(JSON.stringify({ journal_entry: { id: 9001, date: lastEntry.date, description: lastEntry.description, debit_amounts: lastEntry.debit_amounts.map(strip), credit_amounts: lastEntry.credit_amounts.map(strip) } }));
    }
    res.statusCode = 404; res.end('{}');
  });
});
await new Promise((r) => fake.listen(0, r));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-qoyod-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 1);
process.env.QOYOD_BASE_URL = `http://127.0.0.1:${fake.address().port}/2.0`;
process.env.QOYOD_API_KEY = 'test-key';

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');

let server;
let base;
before(async () => {
  authMod.initSetupCode();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close(); fake.close();
  try { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ويندوز */ }
});

let cookie = '';
let csrf = '';
async function req(method, url, form, accept) {
  const h = {};
  if (cookie) h.cookie = cookie;
  if (accept) h.accept = accept;
  let body;
  if (form) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries({ _csrf: csrf, ...form })) for (const item of [].concat(v)) sp.append(k, item);
    body = sp.toString();
  }
  const res = await fetch(base + url, { method, headers: h, body, redirect: 'manual' });
  for (const s of res.headers.getSetCookie?.() || []) {
    const [kv] = s.split(';');
    if (kv.startsWith('sid=')) cookie = kv.endsWith('=') ? '' : kv;
  }
  const text = await res.text();
  const m = text.match(/name="_csrf" value="([^"]+)"/);
  if (m) csrf = m[1];
  return { status: res.status, location: res.headers.get('location'), text, json: () => JSON.parse(text) };
}
const get = (u) => req('GET', u);
const post = (u, form) => req('POST', u, form);
const postJson = (u, form) => req('POST', u, form, 'application/json');
let rowId;

test('تجهيز مشرف وسطر مصروف', async () => {
  await get('/setup');
  const r = await post('/setup', { code: authMod.setupCode, full_name: 'المشرف', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(r.status, 302);
  db.prepare(`INSERT INTO cities (name) VALUES ('دار الرياض')`).run();
  rowId = Number(db.prepare(`INSERT INTO expense_entries (manual, m_name, m_amount, m_date, m_type) VALUES (1, 'إعاشة دار الرياض (شركة نودا)', 1092.5, ?, 'قيود يومية')`).run(`${YEAR}-01-05`).lastInsertRowid);
});

test('الربط متوقف افتراضياً: لا زر في التقرير، ولا يمكن الإرسال', async () => {
  let r = await get(`/admin/report?year=${YEAR}`);
  assert.doesNotMatch(r.text, /data-qoyod>/);
  r = await get('/admin/qoyod');
  assert.match(r.text, /متوقف/);
  assert.doesNotMatch(r.text, /test-key/, 'المفتاح لا يظهر في الصفحة');
  r = await postJson(`/admin/qoyod/entry/${rowId}`, {});
  assert.equal(r.status, 400);
  // لا يمكن التشغيل قبل جلب دليل الحسابات
  await get('/admin/qoyod');
  await post('/admin/qoyod/toggle', { on: '1' });
  assert.match((await get('/admin/qoyod')).text, /متوقف/);
});

test('اختبار الاتصال يجلب دليل الحسابات، ثم حفظ الحسابات الافتراضية والتشغيل', async () => {
  await get('/admin/qoyod');
  let r = await post('/admin/qoyod/accounts', {});
  assert.equal(r.status, 302);
  r = await get('/admin/qoyod');
  assert.match(r.text, /جلب 3 حساب و2 موقع و1 مشروع/);
  assert.match(r.text, /قالب قيد: مشتريات الدور وأوامر الصرف/);
  assert.match(r.text, /5101 - مصروف إعاشة/);
  assert.equal(calls.at(-1).key, 'test-key');
  // مشروع الدار رُبط تلقائياً بالاسم
  const city = db.prepare(`SELECT id FROM cities WHERE name = 'دار الرياض'`).get().id;
  assert.match(r.text, new RegExp(`name="project_${city}"><option value="">— بدون مشروع —</option><option value="5" selected`));
  // القالب: بنود (مدين/دائن، الحساب، الموقع والمشروع لكل بند). البند الثالث: موقع آخر وبدون مشروع
  await post('/admin/qoyod/map', {
    t_purchase_side: ['debit', 'credit', 'debit'], t_purchase_account: ['21', '7', '33'], t_purchase_inventory: ['1', '3', ''],
    t_purchase_project: ['', 'none', '5'], t_purchase_comment: ['', '', 'ضريبة'], [`project_${city}`]: '5',
  });
  // خانة الحساب تُكتب: النص الظاهر "رقم - اسم" ورقم قيود في الخانة المخفية
  r = await get('/admin/qoyod');
  assert.match(r.text, /class="qy-acc"[^>]*value="5101 - مصروف إعاشة"[^>]*><input type="hidden" data-acc-id name="t_purchase_account" value="21">/);
  assert.match(r.text, /<datalist id="qy-accounts">/);
  assert.match(r.text, /data-tpl-add="purchase"/);
  const tpl = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'qoyod_map'").get().value).templates.purchase.lines;
  assert.deepEqual(tpl.map((l) => [l.side, l.account, l.inventory, l.project]), [['debit', 21, 1, ''], ['credit', 7, 3, 'none'], ['debit', 33, null, 5]]);
  await get('/admin/qoyod');
  await post('/admin/qoyod/toggle', { on: '1' });
  r = await get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /data-qoyod>إرسال إلى قيود/);
});

test('القيد المقترح من القالب، والتحقق من التوازن، ثم الحفظ في قيود', async () => {
  let r = await get(`/admin/qoyod/entry/${rowId}`);
  const d = r.json().draft;
  assert.equal(d.template, 'purchase');
  assert.equal(d.date, `${YEAR}-01-05`);
  // أول مدين وأول دائن بمبلغ العملية، والبند الإضافي يبدأ بصفر؛ المشروع: مشروع الدار (السطر اليدوي بلا دار = بدون) / بدون / محدد
  assert.deepEqual(d.lines.map((l) => [l.account, l.debit, l.credit, l.inventory, l.project]),
    [[21, 1092.5, 0, 1, null], [7, 0, 1092.5, 3, null], [33, 0, 0, null, 5]]);
  await get(`/admin/report?year=${YEAR}`);
  const form = (extra = {}) => {
    const sp = new URLSearchParams({ _csrf: csrf, date: `${YEAR}-01-05`, description: 'إعاشة دار الرياض — يناير' });
    for (const [a, dr, cr, c, inv = '1', prj = '5'] of extra.lines || [['21', '1092.5', '0', 'نودا'], ['7', '0', '1092.5', 'نودا']]) {
      sp.append('line_account', a); sp.append('line_debit', dr); sp.append('line_credit', cr); sp.append('line_comment', c);
      sp.append('line_inventory', inv); sp.append('line_project', prj);
    }
    return sp.toString();
  };
  const send = async (body) => {
    const res = await fetch(`${base}/admin/qoyod/entry/${rowId}`, { method: 'POST', headers: { cookie, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body });
    return { status: res.status, json: await res.json() };
  };
  // غير متوازن
  let x = await send(form({ lines: [['21', '1000', '0', ''], ['7', '0', '1092.5', '']] }));
  assert.equal(x.status, 400);
  assert.match(x.json.error, /غير متوازن/);
  // خطأ من قيود يظهر ولا يقيّد العملية
  failNext = { date: ['is invalid'] };
  x = await send(form());
  assert.equal(x.status, 502);
  assert.match(x.json.error, /date: is invalid/);
  assert.equal(db.prepare('SELECT posted_at FROM expense_entries WHERE id = ?').get(rowId).posted_at, null);
  // ثلاثة بنود (مصروف + ضريبة، والبنك دائن)
  x = await send(form({ lines: [['21', '950', '0', 'نودا', '1', '5'], ['7', '0', '1092.5', 'نودا', '3', ''], ['33', '142.5', '0', 'ضريبة', '', '5']] }));
  assert.equal(x.status, 200, JSON.stringify(x.json));
  assert.equal(x.json.reference, '9001');
  assert.match(x.json.warnings.join(), /المشروع/, 'تنبيه: قيود لم يحفظ المشروع');
  const sent = lastEntry;
  assert.equal(sent.date, `${YEAR}-01-05`);
  // الموقع والمشروع لكل بند على حدة، لا للقيد كله
  assert.equal(sent.inventory_id, undefined);
  assert.equal(sent.project_id, undefined);
  assert.deepEqual(sent.debit_amounts.map((l) => [l.account_id, l.amount, l.comment, l.inventory_id, l.project_id]), [[21, 950, 'نودا', 1, 5], [33, 142.5, 'ضريبة', undefined, 5]]);
  assert.deepEqual(sent.credit_amounts.map((l) => [l.account_id, l.amount, l.inventory_id, l.project_id]), [[7, 1092.5, 3, undefined]]);
  const row = db.prepare('SELECT * FROM expense_entries WHERE id = ?').get(rowId);
  assert.ok(row.posted_at);
  assert.equal(row.posted_ref, '9001');
  assert.equal(row.qoyod_entry_id, 9001);
  assert.ok(db.prepare(`SELECT 1 FROM audit_log WHERE action = 'qoyod_post' AND entity_id = ?`).get(rowId));
  // لا يُرسل مرتين
  x = await send(form());
  assert.equal(x.status, 400);
  r = await get(`/admin/report?year=${YEAR}`);
  assert.doesNotMatch(r.text, /data-qoyod>/);
});

test('الإيقاف يرجع للتقييد اليدوي ويحتفظ بما أُرسل', async () => {
  await get('/admin/qoyod');
  await post('/admin/qoyod/toggle', { on: '0' });
  const r = await get('/admin/qoyod');
  assert.match(r.text, /متوقف/);
  assert.match(r.text, /من النظام: <b>1<\/b>/);
  assert.equal(db.prepare('SELECT posted_ref FROM expense_entries WHERE id = ?').get(rowId).posted_ref, '9001');
});

test('حذف القيد من برنامج قيود يُلغي تقييد العملية في التقرير المالي', async () => {
  let r = await get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /data-qoyod-sync/);
  // ما زال موجوداً في قيود: لا يتغير شيء
  r = await postJson('/admin/qoyod/sync', {});
  assert.deepEqual(r.json().removed, []);
  assert.equal(db.prepare('SELECT posted_ref FROM expense_entries WHERE id = ?').get(rowId).posted_ref, '9001');
  // حُذف من قيود
  deletedInQoyod = true;
  await get(`/admin/report?year=${YEAR}`);
  r = await postJson('/admin/qoyod/sync', {});
  assert.deepEqual(r.json().removed, [{ id: rowId, ref: '9001' }]);
  const row = db.prepare('SELECT * FROM expense_entries WHERE id = ?').get(rowId);
  assert.equal(row.posted_at, null);
  assert.equal(row.posted_ref, null);
  assert.equal(row.qoyod_entry_id, null);
  const log = db.prepare(`SELECT username, summary FROM audit_log WHERE action = 'qoyod_entry_deleted'`).get();
  assert.equal(log.username, 'برنامج قيود');
  assert.match(log.summary, /حُذف من برنامج قيود/);
  r = await get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /بانتظار/);
  assert.doesNotMatch(r.text, /data-qoyod-sync/);
});

test('فاتورة "دور الإيواء": تُقترح تقسيمها على الدور، وتُرسل بنداً لكل دار بمشروعها', async () => {
  await get('/admin/qoyod');
  await post('/admin/qoyod/toggle', { on: '1' });
  db.prepare(`INSERT INTO cities (name) VALUES ('دار جدة')`).run();
  const rowShelters = Number(db.prepare(`INSERT INTO expense_entries (manual, m_name, m_amount, m_date, m_type, m_city) VALUES (1, 'مواد تنظيف لكل الدور', 300, ?, 'قيود يومية', 'دور الإيواء')`).run(`${YEAR}-02-01`).lastInsertRowid);
  let r = await get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /تقسيم على الدور/);
  assert.match(r.text, /data-project="5" data-name="دار الرياض"/, 'الدار ومشروعها في لوحة التقسيم');
  r = await get(`/admin/qoyod/entry/${rowShelters}`);
  assert.equal(r.json().draft.splitSuggested, true);
  // بعد التقسيم في النافذة: بند مدين لكل دار بمشروعها، والبنك دائن بالمجموع
  await get(`/admin/report?year=${YEAR}`);
  deletedInQoyod = false;
  const sp = new URLSearchParams({ _csrf: csrf, date: `${YEAR}-02-01`, description: 'مواد تنظيف لكل الدور' });
  for (const [a, dr, cr, c, inv, prj] of [['21', '200', '0', 'دار الرياض', '1', '5'], ['21', '100', '0', 'دار جدة', '1', ''], ['7', '0', '300', '', '', '']]) {
    sp.append('line_account', a); sp.append('line_debit', dr); sp.append('line_credit', cr); sp.append('line_comment', c); sp.append('line_inventory', inv); sp.append('line_project', prj);
  }
  const res = await fetch(`${base}/admin/qoyod/entry/${rowShelters}`, { method: 'POST', headers: { cookie, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: sp.toString() });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(lastEntry.debit_amounts.map((l) => [l.amount, l.comment, l.project_id]), [[200, 'دار الرياض', 5], [100, 'دار جدة', undefined]]);
  assert.deepEqual(lastEntry.credit_amounts.map((l) => l.amount), [300]);
});

test('عرض القيد المرسل من داخل النظام وتعديله في قيود', async () => {
  const rowId2 = db.prepare("SELECT id FROM expense_entries WHERE m_name = 'مواد تنظيف لكل الدور'").get().id;
  let r = await get(`/admin/report?year=${YEAR}`);
  assert.match(r.text, /data-qoyod-view>عرض القيد وتعديله/);
  r = await get(`/admin/qoyod/entry/${rowId2}/saved`);
  const j = r.json();
  assert.equal(j.qoyodId, 9001);
  assert.equal(j.entry.description, 'مواد تنظيف لكل الدور');
  assert.deepEqual(j.entry.lines.map((l) => [l.account, l.debit, l.credit, l.comment]), [[21, 200, 0, 'دار الرياض'], [21, 100, 0, 'دار جدة'], [7, 0, 300, '']]);
  // التعديل: مبلغ جديد ووصف جديد
  await get(`/admin/report?year=${YEAR}`);
  const sp = new URLSearchParams({ _csrf: csrf, date: `${YEAR}-02-03`, description: 'مواد تنظيف — معدّل' });
  for (const [a, dr, cr, c, inv, prj] of [['21', '250', '0', 'دار الرياض', '1', '5'], ['21', '100', '0', 'دار جدة', '1', ''], ['7', '0', '350', '', '', '']]) {
    sp.append('line_account', a); sp.append('line_debit', dr); sp.append('line_credit', cr); sp.append('line_comment', c); sp.append('line_inventory', inv); sp.append('line_project', prj);
  }
  const res = await fetch(`${base}/admin/qoyod/entry/${rowId2}/update`, { method: 'POST', headers: { cookie, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: sp.toString() });
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(lastPut.description, 'مواد تنظيف — معدّل');
  assert.equal(lastPut.date, `${YEAR}-02-03`);
  assert.deepEqual(lastPut.credit_amounts.map((l) => l.amount), [350]);
  assert.doesNotMatch(out.warnings.join(), /لا تطابق/, 'البنود في قيود تطابق التعديل');
  const log = db.prepare(`SELECT details FROM audit_log WHERE action = 'qoyod_update'`).get();
  assert.match(log.details, /مواد تنظيف — معدّل/);
  // غير المتوازن يُرفض قبل الإرسال
  const bad = new URLSearchParams({ _csrf: csrf, date: `${YEAR}-02-03`, description: 'x' });
  for (const [a, dr, cr] of [['21', '10', '0'], ['7', '0', '9']]) { bad.append('line_account', a); bad.append('line_debit', dr); bad.append('line_credit', cr); bad.append('line_comment', ''); bad.append('line_inventory', ''); bad.append('line_project', ''); }
  const r2 = await fetch(`${base}/admin/qoyod/entry/${rowId2}/update`, { method: 'POST', headers: { cookie, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: bad.toString() });
  assert.equal(r2.status, 400);
});

test('انقطاع الاتصال بعد إنشاء القيد في قيود: إعادة الإرسال تربط القيد الموجود ولا تنشئ قيداً مكرراً', async () => {
  const row = Number(db.prepare(`INSERT INTO expense_entries (manual, m_name, m_amount, m_date, m_type) VALUES (1, 'صيانة مكيفات', 500, ?, 'قيود يومية')`).run(`${YEAR}-03-10`).lastInsertRowid);
  await get('/admin/qoyod');
  await post('/admin/qoyod/toggle', { on: '1' });
  await get(`/admin/report?year=${YEAR}`);
  const body = () => {
    const sp = new URLSearchParams({ _csrf: csrf, date: `${YEAR}-03-10`, description: 'صيانة مكيفات — مارس' });
    for (const [a, dr, cr] of [['21', '500', '0'], ['7', '0', '500']]) { sp.append('line_account', a); sp.append('line_debit', dr); sp.append('line_credit', cr); sp.append('line_comment', ''); sp.append('line_inventory', ''); sp.append('line_project', ''); }
    return sp.toString();
  };
  const send = async () => {
    const res = await fetch(`${base}/admin/qoyod/entry/${row}`, { method: 'POST', headers: { cookie, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: body() });
    return { status: res.status, json: await res.json() };
  };
  const posts = () => calls.filter((c) => c.method === 'POST' && c.url === '/2.0/journal_entries').length;
  dropNextPost = true;
  let x = await send();
  assert.equal(x.status, 502);
  assert.match(x.json.error, /لا نعرف هل وصل القيد/);
  assert.equal(db.prepare('SELECT posted_at FROM expense_entries WHERE id = ?').get(row).posted_at, null);
  assert.equal(db.prepare('SELECT status FROM qoyod_post_attempts WHERE expense_id = ? ORDER BY id DESC').get(row).status, 'unknown');
  const before = posts();
  x = await send();
  assert.equal(x.status, 200, JSON.stringify(x.json));
  assert.equal(posts(), before, 'لم يُرسل قيد جديد إلى قيود');
  assert.equal(x.json.reference, '9002');
  assert.match(x.json.warnings.join(), /محاولة سابقة/);
  assert.equal(db.prepare('SELECT qoyod_entry_id FROM expense_entries WHERE id = ?').get(row).qoyod_entry_id, 9002);
  assert.equal(db.prepare('SELECT status FROM qoyod_post_attempts WHERE expense_id = ? ORDER BY id DESC').get(row).status, 'done');
  // بعد التقييد لا يمكن الإرسال مرة ثالثة
  x = await send();
  assert.equal(x.status, 400);
});
