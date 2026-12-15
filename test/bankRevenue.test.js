// انعكاس إيرادات كشف البنك على ورقة الإيرادات في التقرير المالي. كل البيانات مخترعة
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import XLSX from 'xlsx';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-bankrev-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop');
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 1);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const { syncRevenues } = await import('../src/statements/bank/revenueSync.js');
const { yearIncomeTotals } = await import('../src/routes/report.js');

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
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  const m = text.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1];
  return { status: res.status, location: res.headers.get('location'), text, buf };
}

const day = (mm, d) => `${YEAR}-${mm}-${String(d).padStart(2, '0')}`;
let seq = 0;
/** كشف محفوظ كما يحفظه الرفع: [[تاريخ، مبلغ (سالب = مدين)، تفاصيل، مرجع]] */
function statement(bank, period, rows, { from = `${period}-01`, to = `${period}-28` } = {}) {
  const parsed = {
    meta: { from, to }, checks: {}, warnings: [],
    rows: rows.map(([date, amount, details, ref], i) => ({ i, date, amount, credit: amount > 0 ? amount : 0, debit: amount < 0 ? amount : 0, details, desc: '', name: details.replace(/^#/, ''), label: details.replace(/^#/, ''), ref, key: `${ref}|${date}|${amount.toFixed(2)}` })),
  };
  const id = Number(db.prepare("INSERT INTO bank_rec_uploads (period, kind, original_name, stored, parsed, bank) VALUES (?, 'bank', ?, 'x', ?, ?)").run(period, `كشف ${++seq}.pdf`, JSON.stringify(parsed), bank).lastInsertRowid);
  return { id, result: syncRevenues(null, bank, null) };
}
const live = (month, bank = 'albilad') => db.prepare('SELECT * FROM revenues WHERE deleted_at IS NULL AND bank_month = ? AND bank_key = ? ORDER BY id').all(month, bank);
const brief = (rows) => rows.map((r) => [r.name, r.amount, r.date]);
const upd = (id, field, value) => req('POST', `/admin/report/revenue/${id}/update`, { field, value }).then((r) => JSON.parse(r.text));
const MAR = `${YEAR}-03`;
const ROWS = [
  [day('03', 1), 1000, 'MOYASAR', 'A1'], [day('03', 9), 500.5, 'MOYASAR', 'A2'],
  [day('03', 4), 7000, '#شركة تجريبية', 'B1'], [day('03', 5), 20, '#متبرع أ', 'C1'], [day('03', 6), 30.25, '#سارة محمد التجريبية', 'C2'],
  [day('03', 2), -400, '#سارة محمد التجريبية', 'D1'],
];

test('كل بند في جدول التسوية سطر واحد، وإعادة الرفع تحدّث ولا تكرر', async () => {
  await req('GET', '/setup');
  await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  assert.equal(statement('albilad', MAR, ROWS).result.added, 3);
  assert.deepEqual(brief(live(MAR)), [['MOYASAR', 1500.5, day('03', 9)], ['شركة تجريبية', 7000, day('03', 4)], ['تبرعات عامة', 50.25, day('03', 6)]]);
  const [moy, big] = live(MAR);
  assert.deepEqual([moy.bank, moy.notes, big.receipt], ['البلاد', 'من كشف البنك: عمليتان', 'B1']);
  assert.equal(yearIncomeTotals(YEAR).revenue, 8550.75);
  // نفس الكشف مرة أخرى: لا شيء يتغير
  assert.deepEqual(statement('albilad', MAR, ROWS).result, { added: 0, updated: 0, removed: 0, skipped: 0 });
  // نسخة أكمل: يتحدث المبلغ والتاريخ، ويُضاف الإيراد الكبير الجديد
  const r = statement('albilad', MAR, [...ROWS, [day('03', 20), 99.5, 'MOYASAR', 'A3'], [day('03', 21), 6000, '#جهة ثانية', 'B2']]).result;
  assert.deepEqual([r.added, r.updated, r.removed], [1, 1, 0]);
  assert.deepEqual(brief(live(MAR))[0], ['MOYASAR', 1600, day('03', 20)]);
  assert.equal(live(MAR).length, 4);
});

test('تعديل المشرفة وتقييدها وحذفها لا يلمسه التحديث التلقائي', async () => {
  let r = await req('GET', `/admin/report?tab=revenues&year=${YEAR}`);
  assert.match(r.text, /كشف البنك \(3\)/);
  const id = (name) => live(MAR).find((x) => x.name === name).id;
  const moy = id('MOYASAR'); const gen = id('تبرعات عامة'); const big = id('شركة تجريبية'); const big2 = id('جهة ثانية');
  let u = await upd(moy, 'amount', '1700');
  assert.deepEqual([u.value, u.edited], [1700, true]);
  u = await upd(gen, 'posted', '1'); assert.equal(u.value, true);
  await upd(gen, 'posted_ref', '1234');
  assert.match(db.prepare("SELECT summary FROM audit_log WHERE entity_type = 'revenue' AND summary LIKE 'تقييد%'").get().summary, /تقييد الإيراد رقم/);
  await req('POST', `/admin/report/revenue/${big2}/delete`, { back: '/admin/report?tab=revenues' });
  const s = statement('albilad', MAR, [...ROWS, [day('03', 22), 400, 'MOYASAR', 'A4'], [day('03', 21), 6000, '#جهة ثانية', 'B2'], [day('03', 23), 10, '#متبرع ب', 'C3']]).result;
  assert.deepEqual([s.added, s.removed, s.skipped], [0, 0, 1]);
  const now = new Map(live(MAR).map((x) => [x.id, x]));
  assert.equal(now.get(moy).amount, 1700, 'المعدّل يبقى');
  assert.equal(now.get(moy).date, day('03', 22), 'والخانة غير المعدّلة تتحدث');
  assert.deepEqual([now.get(gen).amount, now.get(gen).date, now.get(gen).posted_ref], [50.25, day('03', 6), '1234'], 'المقيّد لا يتغير');
  assert.equal(now.has(big2), false, 'المحذوف لا يرجع');
  r = await req('GET', `/admin/report?tab=revenues&year=${YEAR}`);
  assert.match(r.text, /في الكشف: <span dir="ltr">1,900\.50/);
  assert.match(r.text, /في الكشف: <span dir="ltr">60\.25/);
  assert.match(r.text, /مقيّد: 1</);
  // مسح المبلغ يُرجع قيمة الكشف
  u = await upd(moy, 'amount', '');
  assert.deepEqual([u.value, u.edited], [1900.5, false]);
  // ويظهر المحذوف في السلة ويُسترجع
  assert.match((await req('GET', '/admin/trash')).text, /جهة ثانية/);
  await req('POST', `/admin/report/revenue/${big2}/restore`, {});
  assert.equal(live(MAR).some((x) => x.id === big2), true);
  assert.equal(live(MAR).find((x) => x.id === big).name, 'شركة تجريبية');
  // Excel: التقييد ورقم القيد
  const x = XLSX.read((await req('GET', `/admin/report/export.xlsx?year=${YEAR}`)).buf, { type: 'buffer' });
  const rows = XLSX.utils.sheet_to_json(x.Sheets['الإيرادات'], { header: 1 });
  assert.ok(rows.some((l) => l.includes('تبرعات عامة') && l.includes('مقيّد') && l.includes('1234')));
});

test('إرجاع العهدة ليس إيراداً، وحذف الكشف يزيل ما لم يُلمس ويُبقي المعدّل بتنبيه', async () => {
  const APR = `${YEAR}-04`;
  const a = [[day('04', 2), -400, '#سارة محمد التجريبية', 'D2'], [day('04', 3), 300, '#سارة محمد التجريبية', 'E1'], [day('04', 4), 50, '#متبرع ج', 'E2'], [day('04', 5), 9000, '#جهة ثالثة', 'E3']];
  const up = statement('albilad', APR, a);
  await req('GET', `/admin/statements/bank?period=${APR}`);
  await req('POST', '/admin/statements/bank/decision', { period: APR, bank: 'albilad', key: `E1|${day('04', 3)}|300.00`, decision: 'custody' });
  assert.equal(live(APR).find((x) => x.name === 'تبرعات عامة').amount, 50);
  await req('POST', '/admin/statements/bank/decision', { period: APR, bank: 'albilad', key: `E1|${day('04', 3)}|300.00`, decision: 'donation' });
  assert.equal(live(APR).find((x) => x.name === 'تبرعات عامة').amount, 350);
  await upd(live(APR).find((x) => x.name === 'جهة ثالثة').id, 'notes', 'ملاحظة المشرفة');
  await req('POST', `/admin/statements/bank/upload/${up.id}/delete`, {});
  assert.deepEqual(live(APR).map((x) => x.name), ['جهة ثالثة']);
  assert.match((await req('GET', `/admin/report?tab=revenues&year=${YEAR}&month=4`)).text, /لم يعد في كشف البنك/);
  assert.doesNotMatch((await req('GET', '/admin/trash')).text, /تبرعات عامة/); // أزاله النظام، ليس حذف المشرفة
  // رفع الكشف من جديد: يرجع بلا تكرار ويختفي التنبيه
  statement('albilad', APR, a);
  assert.deepEqual(live(APR).map((x) => x.name).sort(), ['تبرعات عامة', 'جهة ثالثة']);
  assert.doesNotMatch((await req('GET', `/admin/report?tab=revenues&year=${YEAR}&month=4`)).text, /لم يعد في كشف البنك/);
});

test('كشف يغطي أكثر من شهر يُقسم على الأشهر، ولا يُحسب شهر مرتين مع كشفه المستقل', () => {
  const total = (m) => live(m, 'ahli').reduce((s, r) => s + r.amount, 0);
  statement('ahli', `${YEAR}-05`, [[day('05', 3), 100, '#متبرع د', 'F1'], [day('06', 3), 200, '#متبرع هـ', 'F2']], { from: day('05', 1), to: day('06', 30) });
  assert.deepEqual([total(`${YEAR}-05`), total(`${YEAR}-06`)], [100, 200]);
  statement('ahli', `${YEAR}-06`, [[day('06', 3), 200, '#متبرع هـ', 'F2'], [day('06', 9), 40, '#متبرع و', 'F3']]);
  assert.deepEqual([total(`${YEAR}-05`), total(`${YEAR}-06`)], [100, 240]);
  assert.equal(live(`${YEAR}-06`, 'ahli')[0].bank, 'الأهلي');
});

test('سند عضوية يُطابق إيداع الأهلي ينقله إلى بند اشتراكات العضوية', async () => {
  const JUN = `${YEAR}-06`;
  await req('GET', '/membership/new');
  const r = await req('POST', '/membership/new', { number: '1', date: day('06', 9), method: 'transfer', amount: '40', member_name: 'عضوة تجريبية', bank_name: 'البنك الأهلي', pay_date: day('06', 9) });
  if (r.status !== 302) assert.fail(r.text.match(/alert-error[\s\S]{0,300}/)?.[0] || String(r.status));
  assert.deepEqual(live(JUN, 'ahli').map((x) => [x.name, x.amount]).sort(), [['اشتراكات العضوية', 40], ['تبرعات عامة', 200]].sort());
});
