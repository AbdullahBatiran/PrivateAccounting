// ترحيل إهلاك السنة من نموذج صافي الأصول إلى قيود، مقسّماً على قيود لا تتجاوز 100 سطر، بعد مراجعته في الصفحة
import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, flash } from '../auth.js';
import { audit } from '../audit.js';
import { toInt, str, fmtAmount, fmtDateTime, currentPeriod, parseAmount } from '../util.js';
import { hasKey, isEnabled, accountBalances, createJournalEntry, findPostedEntry, getJournalEntry, QoyodError, QOYOD_APP_ENTRIES } from '../qoyod.js';
import { prepareDepreciation, postedStamp, currentEntry, unfinishedBefore, saveAccounts, entryParts, entryLines, debitTotal } from '../depreciationEntry.js';

export const router = Router();
const PATH = '/admin/assets/depreciation';
router.use(PATH, requireLogin, requireAdmin);

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pickYear = (v) => { const y = toInt(v); return y >= 2020 && y <= 2100 ? y : Number(currentPeriod().slice(0, 4)); };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: process.env.APP_TZ || 'Asia/Riyadh' });
const label = (a) => (a ? `${a.code ? `${a.code} - ` : ''}${a.name}` : '');
const now = () => new Date().toISOString();

const save = (e, status) => {
  const refs = e.parts.filter((p) => p.state === 'done');
  q.run('UPDATE qoyod_dep_entries SET parts = ?, status = ?, qoyod_entry_id = ?, reference = ? WHERE id = ?',
    JSON.stringify(e.parts), status, refs[0]?.id ?? null, refs.map((p) => p.reference).join('، ') || null, e.id);
};

/** ما حُذف من قيود بعد إرساله: إن حُذف كله يُتاح إرسال جديد للسنة، وإن حُذف بعضه يُتاح إرسال المحذوف فقط */
async function dropIfDeleted(entry) {
  if (!entry || (entry.status !== 'done' && !entry.partial)) return entry;
  const gone = [];
  for (const p of entry.parts) if (p.state === 'done' && !(await getJournalEntry(p.id))) gone.push(p);
  if (!gone.length) return entry;
  const refs = gone.map((p) => p.reference).join('، ');
  for (const p of gone) p.state = 'deleted';
  const left = entry.parts.some((p) => p.state === 'done');
  tx(() => {
    if (left && entry.parts.every((p) => p.segs)) save(entry, 'created');
    else q.run(`UPDATE qoyod_dep_entries SET status = 'deleted', parts = ?, finished_at = ? WHERE id = ?`, JSON.stringify(entry.parts), now(), entry.id);
    audit(null, { username: 'برنامج قيود', action: 'qoyod_dep_deleted', entityType: 'qoyod_dep', entityId: entry.id, summary: `قيد إهلاك ${entry.year} رقم ${refs} حُذف من برنامج قيود${left ? '، وبقية قيود السنة موجودة' : '، فصار الإهلاك غير مرحّل'}` });
  });
  return currentEntry(entry.year);
}

async function show(req, res, year, { form = null, error = null, code = 200 } = {}) {
  const view = { title: 'ترحيل الإهلاك إلى قيود', year, form, error, enabled: isEnabled(), prep: null, entry: null, accounts: [], label, fmtAmount, fmtDateTime, stamp: '', extra: 0, debitTotal, yearEnded: today() > `${year}-12-31`, entriesUrl: QOYOD_APP_ENTRIES };
  if (!hasKey()) return res.status(code).render('admin/depreciation', { ...view, error: error || 'مفتاح قيود غير موجود في ملف .env' });
  try {
    view.entry = await dropIfDeleted(currentEntry(year));
    view.accounts = await accountBalances();
    view.prep = prepareDepreciation(year, view.accounts);
  } catch (e) {
    if (!(e instanceof QoyodError)) throw e;
    view.error = [error, `تعذّرت قراءة الأرصدة من قيود: ${e.message}`].filter(Boolean).join(' — ');
    view.prep = null;
  }
  if (view.prep) {
    view.stamp = postedStamp(view.prep);
    // بعد الإرسال: ما زاد في حسابات الإهلاك في قيود عن وقت الإرسال (إهلاك تلقائي لاحق أو قيد يدوي)
    if (view.entry?.status === 'done') {
      const at = new Map(view.entry.lines.map((l) => [l.key, l.posted + l.amount]));
      view.extra = r2(view.prep.lines.reduce((s, l) => s + (at.has(l.key) ? l.posted - at.get(l.key) : 0), 0));
    }
  }
  res.status(code).render('admin/depreciation', view);
}

router.get(PATH, (req, res) => show(req, res, pickYear(req.query.year)));

/** يغلق الإرسال بعد وصول كل القيود */
function finish(req, attempt, note = '') {
  tx(() => {
    save(attempt, 'done');
    q.run('UPDATE qoyod_dep_entries SET error = NULL, finished_at = ? WHERE id = ?', now(), attempt.id);
    saveAccounts(attempt.lines);
    audit(req, {
      action: 'qoyod_dep_post', entityType: 'qoyod_dep', entityId: attempt.id,
      summary: `إرسال إهلاك ${attempt.year} إلى قيود: ${attempt.parts.length > 1 ? `${attempt.parts.length} قيود` : 'قيد'} ${refsOf(attempt)} بمبلغ ${fmtAmount(attempt.total)}${note}`,
      details: { الوصف: attempt.description, التاريخ: attempt.date, 'أرقام القيود في قيود': refsOf(attempt), البنود: attempt.lines.map((l) => `${l.name}: ${fmtAmount(l.amount)}${l.amount && l.items ? ` (${l.items.length} أصل)` : ''}`).join(' | ') },
    });
  });
}
const refsOf = (e) => e.parts.map((p) => p.reference).join('، ');

/** يرسل القيود التي لم تصل بعد، واحداً تلو الآخر، ويتوقف عند أول تعثر. يُرجع { error } أو { warnings } */
async function sendParts(req, attempt) {
  const warnings = [];
  for (const [i, p] of attempt.parts.entries()) {
    if (p.state === 'done') continue;
    const name = attempt.parts.length > 1 ? `القيد ${i + 1} من ${attempt.parts.length}` : 'القيد';
    p.state = 'sending'; p.id = null; p.reference = null; save(attempt, 'pending');
    try {
      const out = await createJournalEntry({
        date: attempt.date, description: p.description, lines: entryLines(attempt.year, attempt.lines, p), strict: true,
        onCreated: (id, ref) => { Object.assign(p, { state: 'done', id, reference: ref }); save(attempt, 'pending'); },
      });
      warnings.push(...(out.warnings || []).map((w) => `${name}: ${w}`));
    } catch (e) {
      if (!(e instanceof QoyodError)) throw e;
      p.state = e.ambiguous ? 'unknown' : 'failed';
      const done = attempt.parts.filter((x) => x.state === 'done').length;
      save(attempt, e.ambiguous ? 'unknown' : done ? 'created' : 'failed');
      q.run('UPDATE qoyod_dep_entries SET error = ?, finished_at = ? WHERE id = ?', e.message, now(), attempt.id);
      if (done) audit(req, { action: 'qoyod_dep_post', entityType: 'qoyod_dep', entityId: attempt.id, summary: `إرسال إهلاك ${attempt.year} إلى قيود توقف: وصل ${done} من ${attempt.parts.length} قيود` });
      const tail = e.ambiguous ? '. لا نعرف هل وصل القيد إلى قيود؛ اضغطي «التحقق من قيود» بعد عودة الاتصال' : done ? `. وصل ${done} من ${attempt.parts.length} قيود، وتستطيعين إكمال الباقي من هذه الصفحة` : '';
      return { error: `${attempt.parts.length > 1 ? `${name}: ` : ''}${e.message}${tail}` };
    }
  }
  finish(req, attempt);
  return { warnings };
}
function flashSent(req, attempt, warnings) {
  flash(req, 'success', attempt.parts.length > 1
    ? `أُرسل إهلاك ${attempt.year} إلى قيود في ${attempt.parts.length} قيود (${refsOf(attempt)}) بمبلغ ${fmtAmount(attempt.total)}`
    : `أُرسل قيد إهلاك ${attempt.year} إلى قيود برقم ${refsOf(attempt)} بمبلغ ${fmtAmount(attempt.total)}`);
  if (warnings.length) flash(req, 'error', warnings.join(' — '));
}

const sending = new Set();

router.post(PATH, async (req, res) => {
  const year = pickYear(req.body.year);
  // amount: مبلغ كل أصل، وdeduct: المطروح لكل بند، وuse: البنود الداخلة في القيد
  const form = { date: str(req.body.date, 10), description: str(req.body.description, 300), amount: {}, deduct: {}, expense: {}, accum: {}, use: [].concat(req.body.use ?? []).map(String) };
  for (const [name, v] of Object.entries(req.body)) {
    const m = name.match(/^(amount|deduct|expense|accum)_(\w{1,30})$/);
    if (m) form[m[1]][m[2]] = str(v, 20);
  }
  const again = (error, code = 400) => show(req, res, year, { form, error, code });
  if (!isEnabled()) return again('الربط مع قيود متوقف. شغّليه من صفحة «الربط مع قيود»');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date) || Number.isNaN(Date.parse(form.date)) || form.date.slice(0, 4) !== String(year)) return again(`تاريخ القيد يجب أن يكون في سنة ${year}`);
  if (!form.description) return again('اكتبي وصف القيد');
  if (sending.has(year)) return again('جارٍ إرسال قيد هذه السنة');
  sending.add(year);
  try {
    const existing = await dropIfDeleted(currentEntry(year));
    if (existing) return await again(existing.status === 'done' ? `قيد إهلاك ${year} مرسل مسبقاً برقم ${existing.reference}` : existing.partial ? `أُرسل ${existing.done} من ${existing.parts.length} من قيود إهلاك ${year}. أكملي إرسال الباقي` : 'توجد محاولة إرسال سابقة لم نتأكد منها. اضغطي «التحقق من قيود» أولاً');
    const before = unfinishedBefore(year);
    if (before) return await again(`إرسال إهلاك ${before} لم يكتمل. أكمليه أولاً`);
    const balances = await accountBalances(); // أرصدة لحظة الإرسال
    const prep = prepareDepreciation(year, balances);
    if (!prep) return await again('أدخلي الرصيد المعتمد للأصول أولاً');
    if (req.body.stamp !== postedStamp(prep)) return await show(req, res, year, { code: 409, error: 'تغيّر الإهلاك في النظام أو المسجّل في قيود بعد فتح الصفحة، فحُدّثت المبالغ. راجعيها ثم أرسلي.' });
    const byId = new Map(balances.map((a) => [String(a.id), a]));
    const lines = [];
    const read = (raw) => { const n = !raw ? 0 : parseAmount(raw); return n == null || !Number.isFinite(n) || n < 0 ? null : r2(n); };
    for (const l of prep.lines) {
      if (!form.use.includes(l.key)) continue;
      const items = [];
      for (const x of l.items) {
        const amount = read(form.amount[x.id]);
        const what = `${l.name} — ${x.name}${x.ref ? ` (مرجع ${x.ref})` : ''}`;
        if (amount === null) return await again(`${what}: المبلغ غير صحيح`);
        if (amount > x.dep + 0.005) return await again(`${what}: المبلغ أكبر من إهلاك السنة في النظام (${fmtAmount(x.dep)})`);
        if (amount) items.push({ id: x.id, ref: x.ref, name: x.name, amount });
      }
      if (!items.length) continue;
      const deduct = read(form.deduct[l.key]);
      if (deduct === null) return await again(`${l.name}: المبلغ المطروح غير صحيح`);
      if (deduct > l.posted + 0.005) return await again(`${l.name}: المطروح أكبر من المسجّل في قيود (${fmtAmount(l.posted)})`);
      const amount = r2(items.reduce((t, x) => t + x.amount, 0) - deduct);
      if (amount <= 0) return await again(`${l.name}: المطروح يساوي مبالغ الأصول أو يزيد عنها، فلا يبقى مبلغ للترحيل. استبعدي البند أو عدّلي المبالغ`);
      const expense = byId.get(form.expense[l.key]); const accum = byId.get(form.accum[l.key]);
      if (!expense || expense.type !== 'Expense') return await again(`${l.name}: اختاري حساب مصروف الإهلاك (من المصروفات)`);
      if (!accum || accum.type === 'Expense' || accum.type === 'Revenue') return await again(`${l.name}: اختاري حساب مجمع الإهلاك`);
      lines.push({ key: l.key, name: l.name, sys: l.sys, posted: l.posted, amount, deduct, expense: expense.id, accum: accum.id, items });
    }
    // البنود المستبعدة (مبلغها صفر) تُحفظ أيضاً ليُعرف المسجّل منها في السنوات التالية
    const skipped = prep.lines.filter((l) => !lines.some((x) => x.key === l.key));
    if (!lines.length) return await again('لا توجد مبالغ للإرسال');
    const total = r2(lines.reduce((s, l) => s + l.amount, 0));
    const stored = [...lines, ...skipped.map((l) => ({ key: l.key, name: l.name, sys: l.sys, posted: l.posted, amount: 0, expense: l.expense?.id ?? null, accum: l.accum?.id ?? null }))];
    const attempt = { year, date: form.date, description: form.description, total, lines: stored, parts: entryParts(stored, form.description) };
    attempt.id = Number(q.run('INSERT INTO qoyod_dep_entries (year, date, description, total, lines, parts, user_id) VALUES (?,?,?,?,?,?,?)', year, form.date, form.description, total, JSON.stringify(stored), JSON.stringify(attempt.parts), req.user.id).lastInsertRowid);
    const out = await sendParts(req, attempt);
    if (out.error) return await again(out.error, 502);
    flashSent(req, attempt, out.warnings);
    res.redirect(`${PATH}?year=${year}`);
  } catch (e) {
    if (!(e instanceof QoyodError)) throw e;
    return await again(e.message, 502);
  } finally {
    sending.delete(year);
  }
});

/** يكمل إرسال القيود الباقية بنفس المبالغ التي رُوجعت أول مرة */
router.post(`${PATH}/resume`, async (req, res) => {
  const year = pickYear(req.body.year);
  const again = (error, code = 400) => show(req, res, year, { error, code });
  if (!isEnabled()) return again('الربط مع قيود متوقف. شغّليه من صفحة «الربط مع قيود»');
  if (sending.has(year)) return again('جارٍ إرسال قيد هذه السنة');
  sending.add(year);
  try {
    const e = await dropIfDeleted(currentEntry(year));
    if (!e?.partial) return res.redirect(`${PATH}?year=${year}`);
    const out = await sendParts(req, e);
    if (out.error) return await again(out.error, 502);
    flashSent(req, e, out.warnings);
    res.redirect(`${PATH}?year=${year}`);
  } catch (err) {
    if (!(err instanceof QoyodError)) throw err;
    return await again(err.message, 502);
  } finally {
    sending.delete(year);
  }
});

/** محاولة لم يُعرف مصيرها: يبحث عن كل قيد منها في قيود، فيربط الموجود ويسمح بإرسال الباقي */
router.post(`${PATH}/verify`, async (req, res) => {
  const year = pickYear(req.body.year);
  const e = currentEntry(year);
  if (!e || e.status === 'done' || e.partial || sending.has(year)) return res.redirect(`${PATH}?year=${year}`);
  sending.add(year);
  try {
    const linked = new Set(q.all('SELECT qoyod_entry_id AS i FROM expense_entries WHERE qoyod_entry_id IS NOT NULL').map((r) => String(r.i)));
    for (const p of e.parts) if (p.id) linked.add(String(p.id));
    for (const p of e.parts) {
      if (p.state === 'done') { if (!(await getJournalEntry(p.id))) p.state = 'deleted'; continue; }
      if (!['sending', 'unknown'].includes(p.state)) continue; // لم يُرسل أصلاً
      const found = await findPostedEntry({ date: e.date, description: p.description, total: p.debit, exclude: linked });
      Object.assign(p, found ? { state: 'done', id: found.id, reference: found.reference } : { state: 'failed', id: null, reference: null });
      if (found) linked.add(String(found.id));
    }
    const done = e.parts.filter((p) => p.state === 'done').length;
    if (done === e.parts.length) {
      finish(req, e, ' (وُجد بعد انقطاع الاتصال)');
      flash(req, 'success', done > 1 ? `القيود كلها موجودة في قيود بالأرقام ${refsOf(e)}، ورُبطت بالنظام` : `القيد موجود في قيود برقم ${refsOf(e)}، ورُبط بالنظام`);
    } else if (done) {
      save(e, 'created');
      flash(req, 'success', `وُجد في قيود ${done} من ${e.parts.length} قيود. أكملي إرسال الباقي من هذه الصفحة`);
    } else {
      save(e, 'failed');
      q.run(`UPDATE qoyod_dep_entries SET error = 'لم يُنشأ في قيود (تم التحقق)', finished_at = ? WHERE id = ?`, now(), e.id);
      flash(req, 'success', 'تأكدنا أن القيد لم يُنشأ في قيود. يمكنك إرساله من جديد');
    }
  } catch (err) {
    if (!(err instanceof QoyodError)) throw err;
    flash(req, 'error', `تعذّر التحقق من قيود: ${err.message}`);
  } finally {
    sending.delete(year);
  }
  res.redirect(`${PATH}?year=${year}`);
});
