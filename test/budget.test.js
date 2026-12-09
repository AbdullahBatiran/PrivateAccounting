process.env.XLSX_BRAND ??= '0'; // أماكن الخلايا تُفحص بدون ترويسة الجمعية (للترويسة اختبارها الخاص: xlsxBrand.test.js)
// اختبار الموازنة التقديرية: البنود لكل برنامج، والمقارنة بالفعلي من التقرير المالي، والتنزيل
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-budget-test-'));
process.env.DATA_DIR = dataDir;
process.env.MONTHLY_DIR = path.join(dataDir, 'desktop'); // لا يُكتب على سطح المكتب الحقيقي
process.env.APP_TZ = 'UTC';
const YEAR = new Date().getUTCFullYear();
process.env.APP_START_YEAR = String(YEAR);
process.env.APP_END_YEAR = String(YEAR + 3);

const { createApp } = await import('../server.js');
const authMod = await import('../src/routes/auth.js');
const { db } = await import('../src/db.js');
const { budgetSummary } = await import('../src/budget.js');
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

test('الموازنة: بنود لكل برنامج، ومقارنة بالفعلي، ونسخ للسنة التالية', async () => {
  await req('GET', '/setup');
  await req('POST', '/setup', { code: authMod.setupCode, full_name: 'المشرفة', username: 'admin', password: 'Admin12345', password2: 'Admin12345' });
  await req('GET', '/admin/settings');
  await req('POST', '/admin/cities', { name: 'دار جدة' });
  const cityId = db.prepare(`SELECT id FROM cities WHERE name = 'دار جدة'`).get().id;
  await req('POST', '/admin/branches', { city_id: cityId, name: 'العهد' });
  const branchId = db.prepare('SELECT id FROM branches WHERE city_id = ?').get(cityId).id;
  const uid = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  // مصروف فعلي في التقرير المالي (رفع عهدة) في الربع الثاني
  const s = db.prepare(`INSERT INTO submissions (branch_id, period, amount, uploaded_by, expense_type, expense_reason, payee, expense_date) VALUES (?,?,?,?,?,?,?,?)`)
    .run(branchId, `${YEAR}-05`, 900, uid, 'قيود يومية', 'عهدة دار جدة', 'منى', `${YEAR}-05-10`);
  db.prepare('INSERT INTO expense_entries (invoice_submission_id) VALUES (?)').run(s.lastInsertRowid);

  let r = await req('GET', `/admin/budget?year=${YEAR}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /الموازنة التقديرية — \d{4}/);
  assert.match(r.text, /دار جدة/);
  r = await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(cityId), category: 'الإعاشة والكسوة', item: 'إعاشة الدار', amount: '1,000', notes: '' });
  assert.equal(r.status, 302);
  await req('GET', `/admin/budget?year=${YEAR}`);
  r = await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'revenue', category: 'تبرعات', item: 'تبرعات عامة', amount: '5000' });
  const sum = budgetSummary(YEAR);
  const p = sum.programs.find((x) => x.id === cityId);
  assert.deepEqual([p.budget, p.actual, p.remaining, p.pct, p.near], [1000, 900, 100, 90, true]);
  assert.deepEqual(p.q, [0, 900, 0, 0]);
  assert.equal(sum.totals.revBudget, 5000);
  // نافذة الملخص: الدور مجموعة في سطر واحد، وكل دار تحته في تفاصيل مطوية
  await req('POST', '/admin/cities', { name: 'دار تبوك' });
  const tabuk = db.prepare(`SELECT id FROM cities WHERE name = 'دار تبوك'`).get().id;
  await req('GET', `/admin/budget?year=${YEAR}`);
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(tabuk), category: 'الإعاشة والكسوة', item: 'إعاشة تبوك', amount: '3000', notes: '' });
  const g = budgetSummary(YEAR).summaryRows.find((x) => x.isGroup);
  assert.deepEqual([g.name, g.members.length, g.budget, g.actual, g.remaining, g.pct], ['الدور', 2, 4000, 900, 3100, 22.5]);
  assert.deepEqual(g.q, [0, 900, 0, 0]);
  assert.equal(budgetSummary(YEAR).summaryRows.filter((x) => /^دار /.test(x.name)).length, 0);
  r = await req('GET', `/admin/budget?year=${YEAR}`);
  assert.match(r.text, /<b>الدور<\/b> <span class="muted small">\(2 دار\)<\/span>/);
  assert.match(r.text, /<tbody class="budget-group-items" hidden>[\s\S]*?دار جدة[\s\S]*?دار تبوك[\s\S]*?<\/tbody>/);
  // تُزال الدار الإضافية حتى لا تتغير بقية الاختبار
  db.prepare("DELETE FROM budget_lines WHERE item = 'إعاشة تبوك'").run();
  db.prepare('UPDATE cities SET is_active = 0 WHERE id = ?').run(tabuk);

  r = await req('GET', `/admin/budget/excel?year=${YEAR}`);
  const wb = XLSX.read(r.buf, { type: 'buffer' });
  // نفس أوراق نموذج الجمعية، ثم تفصيل الدور والملخص والبنود
  assert.deepEqual(wb.SheetNames, ['مصروفات المشاريع', 'المصروفات العمومية', 'مصروفات المساعدات الإجتماعية', 'مصروفات دار الايواء', 'جدول التدفق النقدي', 'الايرادات', 'تفصيل دور الإيواء', 'الملخص والفعلي', 'البنود']);
  const shl = wb.Sheets['مصروفات دار الايواء'];
  assert.match(shl.B2.v, new RegExp(`نموذج  مصروفات دار الايواء التقديرية للعام المالي ${YEAR}م`));
  assert.deepEqual([shl.B4.v, shl.C4.v, shl.D4.v, shl.E3.v, shl.G3.v], ['التقدير', 'الفعلي', 'الإنحراف', 'البيــــــــــــــــــــــان', 'الإجمالي']);
  assert.deepEqual([shl.E6.v, shl.G6.v, shl.G7.f], ['إعاشة الدار', 1000, 'SUM(G6:G6)']);
  assert.equal(wb.Sheets['جدول التدفق النقدي'].D8.f, `'مصروفات دار الايواء'!G7`);
  assert.equal(wb.Sheets['الايرادات'].B5.v, 'تبرعات');
  assert.deepEqual([wb.Sheets['البنود'].E3.v, wb.Sheets['البنود'].F3.v, wb.Sheets['البنود'].E4.v, wb.Sheets['البنود'].F4.v], ['تبرعات عامة', 5000, 'إعاشة الدار', 1000]);

  await req('GET', `/admin/budget?year=${YEAR + 1}`);
  r = await req('POST', '/admin/budget/copy', { year: String(YEAR + 1), pct: '10' });
  assert.equal(r.status, 302);
  const next = budgetSummary(YEAR + 1);
  assert.equal(next.programs.find((x) => x.id === cityId).budget, 1100);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'budget_update'").get());
});

test('الموازنة: برامج وأنشطة المقر الرئيسي كل واحد سطر مستقل', async () => {
  await req('GET', '/admin/settings');
  await req('POST', '/admin/cities', { name: 'المقر الرئيسي' });
  const hq = db.prepare("SELECT id FROM cities WHERE name = 'المقر الرئيسي'").get().id;
  let r = await req('GET', `/admin/budget?year=${YEAR}`);
  assert.match(r.text, /<h3 class="budget-sub">إضافة بند للمقر<\/h3>/);
  assert.ok(r.text.includes('>الإدارة</option>') && r.text.includes('>البرامج والأنشطة</option>'));
  assert.doesNotMatch(r.text, /بنود عامة للمقر|أول بند/);
  // قسما المقر ظاهران دائماً، ونموذج الإضافة واحد فقط (بلا صف إضافة داخل كل قسم)
  assert.match(r.text, /الإدارة — 0\.00<\/h3>/);
  assert.match(r.text, /البرامج والأنشطة — 0\.00<\/h3>/);
  assert.equal((r.text.match(new RegExp(`id="bnexpense${hq}"`, 'g')) || []).length, 0);
  assert.match(r.text, new RegExp(`<select form="hqadd${hq}" name="category"`)); // خانة التصنيف في نموذج الإضافة
  // الإضافة بدون "أول بند": سطر باسم البرنامج أو الإدارة وتصنيفها
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), sub_kind: 'برامج وأنشطة', sub: 'برنامج التوعية', amount: '2000' });
  const first = db.prepare("SELECT item, category FROM budget_lines WHERE sub = 'برنامج التوعية'").get();
  assert.deepEqual([first.item, first.category], ['برنامج التوعية', '']);
  await req('GET', `/admin/budget?year=${YEAR}`);
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), sub_kind: 'إدارة', sub: 'إدارة الموارد البشرية', category: 'الرواتب والأجور', amount: '500' });
  assert.ok(db.prepare("SELECT 1 FROM budget_lines WHERE sub = 'إدارة الموارد البشرية' AND sub_kind = 'إدارة' AND category = 'الرواتب والأجور'").get());
  await req('GET', `/admin/budget?year=${YEAR}`);
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), sub_kind: 'برامج وأنشطة', sub: 'برنامج التوعية', item: 'إعلانات', amount: '1000' });
  await req('GET', `/admin/budget?year=${YEAR}`);
  // القسم يُحفظ ولو بلا اسم برنامج/إدارة
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), sub_kind: 'إدارة', category: 'التأمين الطبي', amount: '700' });
  assert.equal(db.prepare("SELECT sub_kind FROM budget_lines WHERE category = 'التأمين الطبي'").get().sub_kind, 'إدارة');
  await req('GET', `/admin/budget?year=${YEAR}`);
  // بند قديم بلا قسم يظهر في «بنود لم يُحدَّد قسمها» حتى تُحدِّده
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), item: 'قرطاسية المقر', amount: '300' });
  let p = budgetSummary(YEAR).programs.find((x) => x.id === hq);
  assert.equal(p.budget, 4500);
  // بترتيب الإدخال داخل كل قسم
  assert.deepEqual(p.kinds.map((k) => [k.kind, k.budget, k.lines.map((l) => l.item || l.category)]), [
    ['إدارة', 1200, ['إدارة الموارد البشرية', 'التأمين الطبي']],
    ['برامج وأنشطة', 3000, ['برنامج التوعية', 'إعلانات']],
    ['', 300, ['قرطاسية المقر']],
  ]);
  assert.deepEqual(p.kinds[1].names, [{ name: 'برنامج التوعية', budget: 3000 }]);
  r = await req('GET', `/admin/budget?year=${YEAR}`);
  assert.match(r.text, /بنود لم يُحدَّد قسمها — 300\.00/);
  assert.match(r.text, /— <b>البرامج والأنشطة<\/b><\/td><td>3,000\.00/);
  // نقل البند القديم إلى «الإدارة» من التعديل
  const old = db.prepare("SELECT id FROM budget_lines WHERE item = 'قرطاسية المقر'").get().id;
  await req('POST', '/admin/budget/line', { year: String(YEAR), id: String(old), section: 'expense', city_id: String(hq), sub_kind: 'إدارة', sub: '', item: 'قرطاسية المقر', amount: '300' });
  p = budgetSummary(YEAR).programs.find((x) => x.id === hq);
  assert.deepEqual(p.kinds.map((k) => [k.kind, k.budget]), [['إدارة', 1500], ['برامج وأنشطة', 3000]]);
  r = await req('GET', `/admin/budget?year=${YEAR}`);
  assert.doesNotMatch(r.text, /بنود لم يُحدَّد قسمها/);
  await req('POST', '/admin/budget/line', { year: String(YEAR), section: 'expense', city_id: String(hq), sub_kind: 'إدارة', item: 'تعديل', amount: '-700' }); // مبلغ خاطئ لا يُحفظ
  r = await req('GET', `/admin/budget?year=${YEAR}`);
  assert.match(r.text, /إجمالي مصروفات المقر الرئيسي<\/span>\s*<b>4,500\.00<\/b>/);
  r = await req('GET', `/admin/budget/excel?year=${YEAR}`);
  const ls = XLSX.read(r.buf, { type: 'buffer' }).Sheets['البنود'];
  const progCol = Object.keys(ls).filter((k) => /^C\d+$/.test(k)).map((k) => ls[k].v);
  assert.ok(progCol.includes('المقر الرئيسي — إدارة: إدارة الموارد البشرية'));
});

test('الموازنة: استيراد ملف Excel (نموذج الجمعية) بمعاينة ثم حفظ، واستبدال البنود، وقراءة ملف النظام نفسه', async () => {
  await req('GET', '/admin/settings');
  await req('POST', '/admin/cities', { name: 'مساعدات اجتماعية' });
  await req('GET', '/admin/settings');
  await req('POST', '/admin/cities', { name: 'دور الإيواء' });
  const id = (n) => db.prepare('SELECT id FROM cities WHERE name = ?').get(n).id;
  const Y = YEAR + 2;
  // ملف تجريبي بنفس شكل نموذج الجمعية: عنوان، ثم البيان والإجمالي، ثم البنود، ثم الإجمالي
  const sheet = (title, rows, total) => XLSX.utils.aoa_to_sheet([
    [], ['', title], ['', `مــــوازنــــة عام ${Y}م`, '', '', 'البيــــــــان', '', 'الإجمالي'], ['', 'التقدير ', 'الفعلي'], ['', Y, Y],
    ...rows.map(([l, a]) => ['', 0, 0, '', l, '', a]), ['', 'الإجمـــــالي', '', '', '', '', total],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet(`نموذج مصروفات المشاريع التقديرية للعام المالي ${Y}م`, [['رواتب قسم الانشطه', 1000], ['برنامج تجريبي', 500.255]], 1500.255), 'مصروفات المشاريع');
  XLSX.utils.book_append_sheet(wb, sheet('نموذج المصروفات العمومية', [['الايجار ', 300], ['هاتف وكهرباء ومياه', 200]], 500), 'المصروفات العمومية');
  XLSX.utils.book_append_sheet(wb, sheet('نموذج مصروفات الخدمة الإجتماعية', [['المساعدات النقديه', 700], ['مساعدات الايجارات', 100]], 800), 'مصروفات المساعدات الإجتماعية ');
  XLSX.utils.book_append_sheet(wb, sheet('نموذج مصروفات دار الايواء', [['رواتب قسم الدار ', 4000], ['كسوة ', 600]], 4600), 'مصروفات دار الايواء');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[], ['', 'البيـــان', '', 'الإجمالي'], [], [], ['', 'مصروفات المشاريع', '', 1500]]), 'جدول التدفق النقدي');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[], ['البيـــان', '', 'الإجمالي'], [], [], ['تبرعات افراد ', '', 6000], ['إيرادات عضويات ', '', 400], ['إيرادات اسناد حكومي ', '', 9000], ['الإجمالي ', '', 15400]]), 'الايرادات ');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  // موازنة 2026 فقط: ورقة دار الإيواء تدخل المقر الرئيسي كمجموعة «دور الإيواء»
  const { parseBudgetWorkbook } = await import('../src/budgetImport.js');
  const p26 = parseBudgetWorkbook(buf, { year: 2026 });
  const g26 = p26.groups.find((g) => /دور الإيواء/.test(g.label));
  assert.deepEqual([g26?.label, g26?.total, p26.warnings.length], ['المقر الرئيسي — برامج وأنشطة: دور الإيواء', 4600, 0]);
  assert.ok(g26.lines.every((l) => l.progId === id('المقر الرئيسي') && l.sub === 'دور الإيواء'));
  assert.ok(!parseBudgetWorkbook(buf, { year: Y }).groups.some((g) => /دور الإيواء/.test(g.label)), 'السنوات الأخرى لا تتأثر');

  const upload = async (data, name) => {
    await req('GET', `/admin/budget?year=${Y}`);
    const fd = new FormData(); fd.append('_csrf', csrf); fd.append('year', String(Y)); fd.append('file', new Blob([data]), name);
    const res = await fetch(`${base}/admin/budget/import`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
    return res.headers.get('location');
  };
  let loc = await upload(buf, `الموازنة التقديرية لعام ${Y}.xlsx`);
  assert.match(loc, /^\/admin\/budget\/import\/\d+$/);
  let r = await req('GET', loc);
  assert.equal(r.status, 200);
  assert.match(r.text, /مطابق/);
  assert.match(r.text, /المقر الرئيسي — برامج وأنشطة: المشاريع/);
  assert.match(r.text, /المقر الرئيسي — إدارة: المصروفات العمومية/);
  assert.match(r.text, /جدول التدفق النقدي/); // لم يُستورد
  assert.match(r.text, /مصروفات دار الايواء/); // تنبيه: لا برنامج مقابل لها
  assert.equal(db.prepare('SELECT COUNT(*) n FROM budget_lines WHERE year = ? AND deleted_at IS NULL').get(Y).n, 0, 'لا يُحفظ شيء قبل التأكيد');
  r = await req('POST', `${loc}/apply`, { mode: 'add' });
  assert.equal(r.status, 302);
  let sum = budgetSummary(Y);
  assert.equal(sum.totals.revBudget, 15400);
  assert.equal(sum.totals.expBudget, 2800.26); // غير 2026: ورقة دار الإيواء لا تُستورد ("دور الإيواء" ليست في الموازنة)
  assert.ok(!sum.programs.some((x) => /الإيواء|مخزون الجمعية|الخدمات التطوعية/.test(x.name)));
  const hq = sum.programs.find((x) => x.id === id('المقر الرئيسي'));
  assert.deepEqual(hq.kinds.map((k) => [k.kind, k.names.map((g) => [g.name, g.budget])]), [['إدارة', [['المصروفات العمومية', 500]]], ['برامج وأنشطة', [['المشاريع', 1500.26]]]]);
  assert.equal(sum.programs.find((x) => x.id === id('مساعدات اجتماعية')).budget, 800);
  const cat = (item) => db.prepare('SELECT category FROM budget_lines WHERE year = ? AND item = ? AND deleted_at IS NULL').get(Y, item).category;
  assert.equal(cat('مساعدات الايجارات'), 'المساعدات النقدية غير المقيدة');
  assert.equal(cat('برنامج تجريبي'), 'مصروفات محملة على النشاط');
  assert.equal(cat('هاتف وكهرباء ومياه'), 'كهرباء وهاتف ومياه');
  assert.equal(cat('إيرادات اسناد حكومي'), 'إسناد حكومي (عقد الوزارة)');
  assert.equal(cat('إيرادات عضويات'), 'اشتراكات');
  // نفس المعاينة لا تُحفظ مرتين
  await req('GET', loc);
  await req('POST', `${loc}/apply`, { mode: 'add' });
  assert.equal(budgetSummary(Y).totals.revBudget, 15400);

  // ملف النظام نفسه (بعد التنزيل، بترويسة الجمعية: الشعار والشريط وسطر التواصل) يُستورد باستبدال البنود: نفس المجاميع
  process.env.XLSX_BRAND = '1';
  r = await req('GET', `/admin/budget/excel?year=${Y}`);
  process.env.XLSX_BRAND = '0';
  assert.ok(XLSX.read(r.buf, { type: 'buffer', bookFiles: true }).keys.some((k) => /brand-logo\.png$/.test(k)), 'الملف بترويسة الجمعية');
  loc = await upload(r.buf, `الموازنة التقديرية ${Y}.xlsx`);
  r = await req('GET', loc);
  assert.match(r.text, /استبدال بنود/);
  await req('POST', `${loc}/apply`, { mode: 'replace' });
  sum = budgetSummary(Y);
  assert.equal(sum.totals.revBudget, 15400);
  assert.equal(sum.totals.expBudget, 2800.26);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE summary LIKE 'استيراد الموازنة التقديرية%استُبدلت%'").get());
  // كل أوراق النموذج فيها بنود النظام في مكانها، والتدفق النقدي يطابق المجاميع
  r = await req('GET', `/admin/budget/excel?year=${Y}`);
  const out = XLSX.read(r.buf, { type: 'buffer' });
  const rows = (n) => XLSX.utils.sheet_to_json(out.Sheets[n], { header: 'A', defval: '' }).filter((x) => x.E && typeof x.G === 'number' && !/الإجم/.test(x.E)).map((x) => [x.E, x.G]);
  assert.deepEqual(rows('مصروفات المشاريع'), [['رواتب قسم الانشطه', 1000], ['برنامج تجريبي', 500.26]]);
  assert.deepEqual(rows('المصروفات العمومية').map((x) => x[1]), [300, 200]);
  assert.deepEqual(rows('مصروفات المساعدات الإجتماعية').map((x) => x[1]), [700, 100]);
  assert.deepEqual(rows('مصروفات دار الايواء'), []); // مجلد «دور الإيواء» خارج الموازنة (مثل صفحة الموازنة)
  assert.equal(out.Sheets['جدول التدفق النقدي'].D11.v, Math.round((15400 - 2800.26) * 100) / 100);

  // ملف ليس Excel يُرفض
  loc = await upload(Buffer.from('x'), 'موازنة.pdf');
  assert.match(loc, /#import$/);
});

test('الموازنة: قائمة التصنيفات المعتمدة، وإضافة تصنيف جديد يبقى في القائمة', async () => {
  const cityId = db.prepare("SELECT id FROM cities WHERE name = 'دار جدة'").get().id;
  const Y = YEAR + 3;
  let r = await req('GET', `/admin/budget?year=${Y}`);
  for (const c of ['الرواتب والأجور', 'التأمين الطبي', 'عاملات وحراسات أمنية', 'دعم الايواء', 'مساعدات أثاث وأجهزة (ليست أصول)', 'مساعدات القضايا القانونية للحالات']) assert.ok(r.text.includes(`<option >${c}</option>`) || r.text.includes(`<option>${c}</option>`), c);
  assert.match(r.text, /<option value="__new">\+ إضافة تصنيف…<\/option>/);
  assert.match(r.text, /data-cat-select/);
  // تصنيف جديد تكتبه المشرفة يُحفظ ويظهر في كل القوائم
  r = await req('POST', '/admin/budget/line', { year: String(Y), section: 'expense', city_id: String(cityId), category: 'تصنيف تجريبي جديد', item: 'بند', amount: '10' });
  r = await req('GET', `/admin/budget?year=${Y}`);
  assert.ok((r.text.match(/>تصنيف تجريبي جديد</g) || []).length >= 2, 'يظهر في قائمة كل بند');
  assert.ok(db.prepare("SELECT 1 FROM budget_categories WHERE name = 'تصنيف تجريبي جديد'").get());
  // "+ إضافة تصنيف…" نفسه لا يُحفظ تصنيفاً
  r = await req('POST', '/admin/budget/line', { year: String(Y), section: 'expense', city_id: String(cityId), category: '__new', item: 'بند ثان', amount: '5' });
  assert.equal(db.prepare("SELECT category FROM budget_lines WHERE item = 'بند ثان'").get().category, '');

  // البنود تُعرض للقراءة مع زر تعديل بجانب الحذف، والخانات غير إلزامية
  r = await req('GET', `/admin/budget?year=${Y}`);
  assert.match(r.text, /data-bl-edit/);
  assert.match(r.text, /data-bl-save hidden/);
  assert.doesNotMatch(r.text, /name="item"[^>]*required|name="amount"[^>]*required|name="sub"[^>]*required/);
  const before = db.prepare('SELECT COUNT(*) n FROM budget_lines WHERE year = ?').get(Y).n;
  r = await req('POST', '/admin/budget/line', { year: String(Y), section: 'expense', city_id: String(cityId), item: 'بند بلا مبلغ' });
  assert.equal(db.prepare("SELECT amount FROM budget_lines WHERE item = 'بند بلا مبلغ'").get().amount, 0);
  await req('GET', `/admin/budget?year=${Y}`);
  r = await req('POST', '/admin/budget/line', { year: String(Y), section: 'expense', city_id: String(cityId), amount: '75' });
  assert.ok(db.prepare("SELECT 1 FROM budget_lines WHERE year = ? AND item = '' AND amount = 75").get(Y), 'بند بمبلغ فقط');
  await req('GET', `/admin/budget?year=${Y}`);
  await req('POST', '/admin/budget/line', { year: String(Y), section: 'expense', city_id: String(cityId) }); // صف فارغ تماماً لا يُضاف
  assert.equal(db.prepare('SELECT COUNT(*) n FROM budget_lines WHERE year = ?').get(Y).n, before + 2);
});
