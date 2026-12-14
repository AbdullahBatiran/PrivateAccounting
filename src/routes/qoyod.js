// صفحة الربط مع قيود (قوالب القيود)، وإرسال "قيد يدوي جديد" لعملية صرف من التقرير المالي
import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireLogin, requireAdmin, flash } from '../auth.js';
import { audit } from '../audit.js';
import { toInt, str, fmtAmount, parseAmount } from '../util.js';
import { reportRows, ordersCityId, STATUS } from '../expenses.js';
import {
  hasKey, isEnabled, setEnabled, getMap, setMap, cachedAccounts, refreshAccounts, draftEntry, TEMPLATES, syncDeletedEntries,
  createJournalEntry, findPostedEntry, rememberDebit, QoyodError, QOYOD_BASE, QOYOD_APP_ENTRIES, accountGroups, getJournalEntry, updateJournalEntry, hasKey as qoyodHasKey,
} from '../qoyod.js';

export const router = Router();
router.use('/admin/qoyod', requireLogin, requireAdmin);

const asList = (v) => [].concat(v ?? []);
const accountLabel = (a) => (a ? `${a.code ? `${a.code} - ` : ''}${a.name}` : '—');
const findAccount = (id) => cachedAccounts().list.find((a) => String(a.id) === String(id)) || null;
const findIn = (key, id) => (id ? cachedAccounts()[key].find((x) => String(x.id) === String(id)) || null : null);

/** قوائم الاختيار في القوالب: كل خانة تعرض الحسابات المناسبة لها (الدليل فيه مئات الحسابات) */
function selectGroups(list) {
  const custody = list.filter((a) => /عهد/.test(a.name));
  return {
    all: accountGroups(list),
    expense: accountGroups(list.filter((a) => a.type === 'Expense')),
    asset: accountGroups(list.filter((a) => a.type === 'Asset')),
    custody: accountGroups(custody.length ? custody : list.filter((a) => a.type === 'Asset' || a.type === 'Liability')),
  };
}
// أي قائمة تظهر في المدين والدائن لكل قالب
const TEMPLATE_LISTS = {
  purchase: ['expense', 'asset'], custody: ['expense', 'custody'], aid: ['expense', 'asset'], asset: ['asset', 'asset'],
};

router.get('/admin/qoyod', (req, res) => {
  const accounts = cachedAccounts();
  const sent = q.get('SELECT COUNT(*) AS n FROM expense_entries WHERE qoyod_entry_id IS NOT NULL AND deleted_at IS NULL').n;
  res.render('admin/qoyod', {
    title: 'الربط مع قيود',
    keyPresent: hasKey(), enabled: isEnabled(), accounts, groups: selectGroups(accounts.list), map: getMap(),
    TEMPLATES, TEMPLATE_LISTS, sent, base: QOYOD_BASE,
    accountLabel: (id) => (id ? accountLabel(findAccount(id)).replace(/^—$/, '') : ''),
    dars: q.all('SELECT id, name FROM cities WHERE is_active = 1 AND id IS NOT ? ORDER BY name', ordersCityId()),
  });
});

router.post('/admin/qoyod/accounts', async (req, res) => {
  try {
    const a = await refreshAccounts();
    audit(req, { action: 'qoyod_accounts', summary: `تحديث دليل الحسابات من قيود (${a.list.length} حساب، ${a.inventories.length} موقع، ${a.projects.length} مشروع)` });
    flash(req, 'success', a.list.length
      ? `تم الاتصال بقيود وجلب ${a.list.length} حساب و${a.inventories.length} موقع و${a.projects.length} مشروع`
      : 'تم الاتصال بقيود لكن دليل الحسابات فارغ');
  } catch (e) {
    if (!(e instanceof QoyodError)) throw e;
    flash(req, 'error', e.message);
  }
  res.redirect('/admin/qoyod');
});

router.post('/admin/qoyod/map', (req, res) => {
  const acc = (v) => (v && findAccount(v) ? Number(v) : null);
  const templates = {};
  for (const k of Object.keys(TEMPLATES)) {
    // بنود القالب: الطرف، الحساب، الموقع، المشروع، التعليق (لكل بند على حدة)
    const side = asList(req.body[`t_${k}_side`]); const account = asList(req.body[`t_${k}_account`]);
    const inv = asList(req.body[`t_${k}_inventory`]); const prj = asList(req.body[`t_${k}_project`]); const cm = asList(req.body[`t_${k}_comment`]);
    const lines = side.map((sd, i) => ({
      side: sd === 'credit' ? 'credit' : 'debit',
      account: acc(account[i]),
      inventory: findIn('inventories', inv[i]) ? Number(inv[i]) : null,
      project: prj[i] === 'none' ? 'none' : findIn('projects', prj[i]) ? Number(prj[i]) : '',
      comment: str(cm[i], 200),
    })).slice(0, 20);
    templates[k] = { lines };
  }
  const projects = {};
  for (const c of q.all('SELECT id FROM cities')) {
    const v = req.body[`project_${c.id}`];
    if (findIn('projects', v)) projects[c.id] = Number(v);
  }
  tx(() => {
    setMap({ templates, projects });
    audit(req, {
      action: 'qoyod_map', summary: 'تعديل قوالب القيود للربط مع قيود',
      details: Object.fromEntries(Object.entries(templates).map(([k, t]) => [TEMPLATES[k].title, t.lines.map((l) => `${l.side === 'debit' ? 'مدين' : 'دائن'}: ${accountLabel(findAccount(l.account))}`).join(' / ')])),
    });
  });
  flash(req, 'success', 'تم حفظ قوالب القيود');
  res.redirect('/admin/qoyod');
});

router.post('/admin/qoyod/toggle', (req, res) => {
  const on = req.body.on === '1';
  if (on && !hasKey()) { flash(req, 'error', 'ضعي مفتاح قيود في ملف .env أولاً'); return res.redirect('/admin/qoyod'); }
  if (on && !cachedAccounts().list.length) { flash(req, 'error', 'اختبري الاتصال واجلبي دليل الحسابات أولاً'); return res.redirect('/admin/qoyod'); }
  tx(() => {
    setEnabled(on);
    audit(req, { action: 'qoyod_toggle', summary: on ? 'تشغيل الربط مع قيود' : 'إيقاف الربط مع قيود (الرجوع للتقييد اليدوي)' });
  });
  flash(req, 'success', on ? 'تم تشغيل الربط: يظهر زر "إرسال إلى قيود" في التقرير المالي' : 'تم إيقاف الربط. التقييد اليدوي يعمل كالمعتاد');
  res.redirect('/admin/qoyod');
});

/** ملفات العملية (الفاتورة وأمر الصرف والمرفقات) لعرضها في قسم "المرفقات" */
function rowFiles(row) {
  const out = [];
  for (const f of row.invoiceFiles) out.push({ label: 'فاتورة', name: f.original_name, url: `/files/${f.id}/view` });
  for (const f of row.orderFiles) out.push({ label: 'أمر صرف', name: f.original_name, url: `/files/${f.id}/view` });
  const L = { invoice: 'فاتورة', order: 'أمر صرف', receipt: 'إيصال', extra: 'مرفق' };
  for (const [field, files] of Object.entries(row.attachments || {})) {
    for (const f of files) out.push({ label: L[field] || 'مرفق', name: f.original_name, url: `/admin/report/files/${f.id}` });
  }
  return out;
}

/** بيانات نافذة "قيد يدوي جديد": القيد المقترح من القالب */
router.get('/admin/qoyod/entry/:id', (req, res) => {
  if (!isEnabled()) return res.status(400).json({ ok: false, error: 'الربط مع قيود متوقف' });
  const row = reportRows({}).find((r) => r.id === toInt(req.params.id));
  if (!row) return res.status(404).json({ ok: false, error: 'السطر غير موجود' });
  res.json({
    ok: true,
    row: { id: row.id, name: row.name, amount: row.amount, date: row.date, city: row.city, posted: !!row.postedAt, status: STATUS[row.status] },
    draft: draftEntry(row),
    files: rowFiles(row),
  });
});

const sending = new Set(); // يمنع إرسال نفس العملية مرتين في نفس الوقت

/** يقرأ نموذج "قيد يدوي" ويتحقق منه: { date, description, lines, totalD } أو { error } */
function readEntryForm(req) {
  const fail = (error) => ({ error });
  const date = str(req.body.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return fail('اكتبي التاريخ');
  const description = str(req.body.description, 300);
  if (!description) return fail('اكتبي الوصف');

  // البنود: الحساب، مدين، دائن، التعليقات
  const accs = asList(req.body.line_account); const dr = asList(req.body.line_debit); const cr = asList(req.body.line_credit); const cm = asList(req.body.line_comment);
  const invs = asList(req.body.line_inventory); const prjs = asList(req.body.line_project);
  const lines = [];
  for (let i = 0; i < accs.length; i++) {
    const debit = parseAmount(String(dr[i] ?? '')) || 0; const credit = parseAmount(String(cr[i] ?? '')) || 0;
    if (!accs[i] && !debit && !credit) continue; // سطر فارغ
    const account = findAccount(accs[i]);
    if (!account) return fail(`البند ${i + 1}: اختاري الحساب`);
    if (debit < 0 || credit < 0 || !Number.isFinite(debit) || !Number.isFinite(credit)) return fail(`البند ${i + 1}: المبلغ غير صحيح`);
    if (debit && credit) return fail(`البند ${i + 1}: اكتبي المبلغ في مدين أو دائن، لا في الاثنين`);
    if (!debit && !credit) return fail(`البند ${i + 1}: اكتبي المبلغ`);
    const inventory = invs[i] ? findIn('inventories', invs[i]) : null;
    if (invs[i] && !inventory) return fail(`البند ${i + 1}: الموقع غير موجود في قيود`);
    const project = prjs[i] ? findIn('projects', prjs[i]) : null;
    if (prjs[i] && !project) return fail(`البند ${i + 1}: المشروع غير موجود في قيود`);
    lines.push({ account: account.id, label: accountLabel(account), debit, credit, comment: str(cm[i], 200), inventory: inventory?.id || null, project: project?.id || null, where: [inventory?.name, project?.name].filter(Boolean).join(' / ') });
  }
  const totalD = Math.round(lines.reduce((s, l) => s + l.debit, 0) * 100) / 100;
  const totalC = Math.round(lines.reduce((s, l) => s + l.credit, 0) * 100) / 100;
  if (!lines.some((l) => l.debit) || !lines.some((l) => l.credit)) return fail('القيد يحتاج بنداً مديناً وبنداً دائناً على الأقل');
  if (totalD !== totalC) return fail(`القيد غير متوازن: المدين ${fmtAmount(totalD)} والدائن ${fmtAmount(totalC)}`);
  return { date, description, lines, totalD };
}
const linesText = (lines) => lines.map((l) => `${l.label}: ${l.debit ? `مدين ${fmtAmount(l.debit)}` : `دائن ${fmtAmount(l.credit)}`}${l.where ? ` (${l.where})` : ''}`).join(' | ');

router.post('/admin/qoyod/entry/:id', async (req, res) => {
  const id = toInt(req.params.id);
  const fail = (m, code = 400) => res.status(code).json({ ok: false, error: m });
  if (!isEnabled()) return fail('الربط مع قيود متوقف');
  const row = reportRows({}).find((r) => r.id === id);
  if (!row) return fail('السطر غير موجود', 404);
  if (row.postedAt) return fail('هذه العملية مقيّدة مسبقاً');
  const form = readEntryForm(req);
  if (form.error) return fail(form.error);
  const { date, description, lines, totalD } = form;

  if (sending.has(id)) return fail('جارٍ إرسال هذه العملية');
  sending.add(id);
  try {
    // منع القيد المكرر: محاولة سابقة انقطعت (أو توقف الخادم بعدها) ربما أنشأت القيد في قيود فعلاً
    let entry = null;
    let attemptId = null; // تُغلق المحاولة داخل نفس معاملة تقييد العملية
    const prev = q.get(`SELECT * FROM qoyod_post_attempts WHERE expense_id = ? AND status IN ('pending','created','unknown') ORDER BY id DESC LIMIT 1`, id);
    if (prev) {
      try {
        if (prev.qoyod_entry_id && (await getJournalEntry(prev.qoyod_entry_id))) {
          entry = { id: prev.qoyod_entry_id, reference: prev.reference || String(prev.qoyod_entry_id) };
        } else {
          const linked = new Set(q.all('SELECT qoyod_entry_id AS i FROM expense_entries WHERE qoyod_entry_id IS NOT NULL').map((r) => String(r.i)));
          entry = await findPostedEntry({ date: prev.date, description: prev.description, total: prev.total, exclude: linked });
        }
      } catch (e) {
        if (!(e instanceof QoyodError)) throw e;
        return fail(`انقطع الاتصال في محاولة سابقة لإرسال هذه العملية، ولم نتمكن الآن من التأكد هل أُنشئ القيد في قيود (${e.message}). أعيدي المحاولة بعد عودة الاتصال؛ لن يُنشأ قيد مكرر.`, 502);
      }
      if (entry) {
        entry.warnings = ['هذا القيد أُنشئ في قيود في محاولة سابقة انقطع اتصالها، فرُبط بالعملية بدل إنشاء قيد مكرر. راجعيه في قيود.'];
        q.run(`UPDATE qoyod_post_attempts SET status = 'created', qoyod_entry_id = ?, reference = ? WHERE id = ?`, entry.id, entry.reference, prev.id);
        attemptId = prev.id;
      } else {
        q.run(`UPDATE qoyod_post_attempts SET status = 'failed', error = 'لم يُنشأ في قيود (تم التحقق)', finished_at = ? WHERE id = ?`, new Date().toISOString(), prev.id);
      }
    }
    if (!entry) {
      attemptId = Number(q.run('INSERT INTO qoyod_post_attempts (expense_id, date, description, total, user_id) VALUES (?, ?, ?, ?, ?)', id, date, description, totalD, req.user.id).lastInsertRowid);
      try {
        entry = await createJournalEntry({
          date, description, lines,
          onCreated: (qid, ref) => q.run(`UPDATE qoyod_post_attempts SET status = 'created', qoyod_entry_id = ?, reference = ? WHERE id = ?`, qid, ref, attemptId),
        });
      } catch (e) {
        if (e instanceof QoyodError) {
          const st = q.get('SELECT status FROM qoyod_post_attempts WHERE id = ?', attemptId)?.status;
          if (st !== 'created') q.run('UPDATE qoyod_post_attempts SET status = ?, error = ?, finished_at = ? WHERE id = ?', e.ambiguous ? 'unknown' : 'failed', e.message, new Date().toISOString(), attemptId);
          if (e.ambiguous) e.message = `${e.message}. لا نعرف هل وصل القيد إلى قيود؛ أعيدي الضغط على «إرسال» بعد عودة الاتصال، وسيبحث النظام في قيود أولاً ولن يُنشئ قيداً مكرراً.`;
        }
        throw e;
      }
    }
    const now = new Date().toISOString();
    tx(() => {
      q.run(`UPDATE qoyod_post_attempts SET status = 'done', finished_at = ? WHERE id = ?`, now, attemptId);
      q.run('UPDATE expense_entries SET posted_at = ?, posted_by = ?, posted_ref = ?, qoyod_entry_id = ?, updated_at = ? WHERE id = ? AND posted_at IS NULL',
        now, req.user.id, entry.reference, entry.id, now, id);
      rememberDebit(row.name, lines.find((l) => l.debit).account);
      audit(req, {
        action: 'qoyod_post', entityType: 'expense', entityId: id,
        summary: `إرسال عملية الصرف رقم ${id} إلى قيود: قيد ${entry.reference} بمبلغ ${fmtAmount(totalD)}`,
        details: {
          الوصف: description, التاريخ: date, 'رقم القيد في قيود': entry.reference,
          البنود: linesText(lines),
        },
      });
    });
    res.json({ ok: true, reference: entry.reference, warnings: entry.warnings, qoyodUrl: QOYOD_APP_ENTRIES, status: { key: 'complete', label: STATUS.complete } });
  } catch (e) {
    if (!(e instanceof QoyodError)) throw e;
    fail(e.message, 502);
  } finally {
    sending.delete(id);
  }
});

/** المزامنة مع قيود: القيود المحذوفة في قيود يُلغى تقييدها هنا (تُستدعى عند فتح التقرير المالي وكل دقيقتين) */
export function syncNow(minGapMs = 0) {
  return syncDeletedEntries({
    minGapMs,
    audit: (r) => audit(null, {
      username: 'برنامج قيود', action: 'qoyod_entry_deleted', entityType: 'expense', entityId: r.id,
      summary: `القيد رقم ${r.posted_ref || r.qoyod_entry_id} حُذف من برنامج قيود، فرجعت عملية الصرف رقم ${r.id} "بانتظار التقييد" في التقرير المالي`,
    }),
  });
}

router.post('/admin/qoyod/sync', async (req, res) => {
  const out = await syncNow(Number(req.body.gap) > 0 ? 30_000 : 0);
  res.json({ ok: true, checked: out.checked, removed: out.removed.map((r) => ({ id: r.id, ref: r.posted_ref || String(r.qoyod_entry_id) })) });
});

// ---------- عرض القيد المرسل وتعديله من داخل النظام ----------
function postedRow(id) {
  const e = q.get('SELECT id, qoyod_entry_id FROM expense_entries WHERE id = ? AND deleted_at IS NULL', id);
  if (!e || !e.qoyod_entry_id) return null;
  return { ...reportRows({}).find((r) => r.id === id), qoyodId: e.qoyod_entry_id };
}

router.get('/admin/qoyod/entry/:id/saved', async (req, res) => {
  const fail = (m, code = 400) => res.status(code).json({ ok: false, error: m });
  if (!qoyodHasKey()) return fail('مفتاح قيود غير موجود');
  const row = postedRow(toInt(req.params.id));
  if (!row) return fail('هذه العملية لم تُرسل إلى قيود من النظام', 404);
  try {
    const entry = await getJournalEntry(row.qoyodId);
    if (!entry) {
      await syncNow(); // حُذف من قيود: يُلغى تقييده هنا
      return fail('هذا القيد حُذف من برنامج قيود، فرجعت العملية "بانتظار التقييد". حدّثي الصفحة.', 410);
    }
    res.json({ ok: true, qoyodId: row.qoyodId, entry, files: rowFiles(row), row: { id: row.id, name: row.name, amount: row.amount, city: row.city }, editable: isEnabled() });
  } catch (e) {
    if (!(e instanceof QoyodError)) throw e;
    fail(e.message, 502);
  }
});

router.post('/admin/qoyod/entry/:id/update', async (req, res) => {
  const id = toInt(req.params.id);
  const fail = (m, code = 400) => res.status(code).json({ ok: false, error: m });
  if (!isEnabled()) return fail('الربط مع قيود متوقف، لا يمكن التعديل');
  const row = postedRow(id);
  if (!row) return fail('هذه العملية لم تُرسل إلى قيود من النظام', 404);
  const form = readEntryForm(req);
  if (form.error) return fail(form.error);
  const { date, description, lines, totalD } = form;
  if (sending.has(id)) return fail('جارٍ حفظ هذا القيد');
  sending.add(id);
  try {
    const before = await getJournalEntry(row.qoyodId);
    if (!before) return fail('هذا القيد حُذف من برنامج قيود، لا يمكن تعديله', 410);
    const { warnings } = await updateJournalEntry(row.qoyodId, { date, description, lines });
    const label = (l) => accountLabel(findAccount(l.account));
    const beforeText = before.lines.map((l) => `${label(l)}: ${l.debit ? `مدين ${fmtAmount(l.debit)}` : `دائن ${fmtAmount(l.credit)}`}`).join(' | ');
    audit(req, {
      action: 'qoyod_update', entityType: 'expense', entityId: id,
      summary: `تعديل القيد رقم ${row.qoyodId} في قيود (عملية الصرف رقم ${id}) بمبلغ ${fmtAmount(totalD)}`,
      details: {
        الوصف: [before.description, description], التاريخ: [before.date, date], البنود: [beforeText, linesText(lines)],
        ...(warnings.length ? { تنبيه: warnings.join('، ') } : {}),
      },
    });
    res.json({ ok: true, reference: String(row.qoyodId), warnings });
  } catch (e) {
    if (!(e instanceof QoyodError)) throw e;
    fail(e.message, 502);
  } finally {
    sending.delete(id);
  }
});
