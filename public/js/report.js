// التقرير المالي: حفظ كل خلية فور تعديلها، ورفع المرفقات بمجرد اختيارها
(function () {
  'use strict';
  const sheet = document.querySelector('[data-report-sheet]');
  if (!sheet) return;
  const csrf = document.querySelector('[data-report-csrf]').value;
  const state = document.querySelector('[data-save-state]');
  let pending = 0;
  const OVERRIDABLE = ['type', 'name', 'amount', 'date', 'month', 'city'];

  function setState(msg, bad) {
    if (!state) return;
    state.textContent = msg;
    state.classList.toggle('bad', !!bad);
  }

  async function save(input) {
    const tr = input.closest('tr[data-entity]');
    if (!tr) return;
    const field = input.getAttribute('data-cell');
    const value = input.type === 'checkbox' ? (input.checked ? '1' : '0') : input.value;
    const body = new URLSearchParams({ _csrf: csrf, field, value });
    pending += 1;
    setState('جارٍ الحفظ…');
    input.classList.remove('err');
    try {
      const res = await fetch(`/admin/report/${tr.dataset.entity}/${tr.dataset.id}/update`, {
        method: 'POST', body, headers: { Accept: 'application/json' }, credentials: 'same-origin',
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'تعذّر الحفظ' }));
      if (!data.ok) {
        input.classList.add('err');
        input.title = data.error || 'تعذّر الحفظ';
        setState(`لم يُحفظ: ${data.error || 'خطأ'}`, true);
        return;
      }
      input.title = '';
      input.classList.add('saved');
      setTimeout(() => input.classList.remove('saved'), 900);
      if ((tr.dataset.entity === 'expense' || tr.hasAttribute('data-bank')) && input.type !== 'checkbox') {
        // القيمة المعروضة: ما كُتب يدوياً، أو القيمة التلقائية إن مُسحت الخانة
        // القائمة (النوع) تبقى على الاختيار نفسه، و«تلقائي» يبقى «تلقائي»
        if (input.tagName !== 'SELECT') input.value = data.value == null ? '' : String(data.value);
        if (OVERRIDABLE.includes(field)) input.closest('td').classList.toggle('edited', !!data.edited);
      } else if (input.type !== 'checkbox' && input.type !== 'date' && data.value != null && String(data.value) !== input.value && !/amount|return|hours/.test(field)) {
        input.value = data.value;
      }
      const month = tr.querySelector('[data-month]');
      if (month && field === 'date') {
        if (month.tagName === 'INPUT') month.value = data.month || ''; else month.textContent = data.month || '';
      }
      const st = tr.querySelector('[data-status]');
      if (st && data.status) { st.className = `st ${data.status.key}`; st.textContent = data.status.label; }
      setState('تم الحفظ ✓');
    } catch (e) {
      input.classList.add('err');
      setState('انقطع الاتصال، لم يُحفظ التعديل', true);
    } finally {
      pending -= 1;
    }
  }

  // نموذجان مشتركان (الإرفاق، والحذف) بدل نموذج داخل كل خلية — الصفحة أخف بكثير
  const attachForm = document.querySelector('[data-attach-form]');
  const actionForm = document.querySelector('[data-action-form]');
  const ROW_LABEL = { expense: 'المصروفات', revenue: 'الإيرادات', volunteer: 'الخدمات التطوعية' };

  function postAction(action, confirmMsg) {
    actionForm.action = action;
    actionForm.setAttribute('data-confirm', confirmMsg);
    actionForm.requestSubmit(); // يمر على رسالة التأكيد في app.js
  }

  sheet.addEventListener('change', (e) => {
    const input = e.target;
    if (input.matches('[data-cell]')) save(input);
    if (input.matches('[data-attach]') && input.files.length) {
      const tr = input.closest('tr[data-entity]');
      attachForm.elements.entity.value = tr.dataset.entity;
      attachForm.elements.id.value = tr.dataset.id;
      attachForm.elements.field.value = input.getAttribute('data-attach');
      input.name = 'file';
      attachForm.appendChild(input); // ينقل الملف المختار إلى النموذج المشترك
      setState('جارٍ رفع المرفق…');
      attachForm.submit();
    }
  });

  // ---------- الإرسال إلى قيود: "قيد يدوي جديد" بنفس شكل قيود ----------
  const dlg = document.querySelector('[data-qoyod-dialog]');
  let qRow = null;
  const money = (n) => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const num = (v) => Number(String(v || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[,،\s]/g, '')) || 0;

  function qyLines() { return dlg.querySelector('[data-qy-lines]'); }
  function addLine(l) {
    const tpl = dlg.querySelector('[data-qy-line]');
    const tr = tpl.content.firstElementChild.cloneNode(true);
    if (l) {
      if (window.QyAcc) window.QyAcc.set(tr.querySelector('input.qy-acc'), l.account);
      tr.querySelector('[name=line_debit]').value = l.debit || 0;
      tr.querySelector('[name=line_credit]').value = l.credit || 0;
      tr.querySelector('[name=line_comment]').value = l.comment || '';
      tr.querySelector('[name=line_inventory]').value = l.inventory || '';
      tr.querySelector('[name=line_project]').value = l.project || '';
    }
    qyLines().appendChild(tr);
    return tr;
  }
  function totals() {
    let d = 0; let c = 0;
    qyLines().querySelectorAll('tr').forEach((tr) => { d += num(tr.querySelector('[name=line_debit]').value); c += num(tr.querySelector('[name=line_credit]').value); });
    dlg.querySelector('[data-qy-total=debit]').textContent = money(d);
    dlg.querySelector('[data-qy-total=credit]').textContent = money(c);
    const bal = dlg.querySelector('[data-qy-balance]');
    const ok = d > 0 && Math.abs(d - c) < 0.005;
    bal.textContent = ok ? 'القيد متوازن ✓' : d || c ? 'الفرق: ' + money(Math.abs(d - c)) : '';
    bal.classList.toggle('bad', !ok && !!(d || c));
  }

  let qMode = 'new';
  const SEND_LABEL = { new: 'إرسال القيد إلى قيود', edit: 'حفظ التعديل في قيود' };
  function setMode(mode, title, editable = true) {
    qMode = mode;
    dlg.querySelector('[data-qy-title]').textContent = title;
    const btn = dlg.querySelector('[data-qoyod-send]');
    btn.textContent = SEND_LABEL[mode];
    btn.hidden = !editable;
    dlg.querySelector('[data-qy-add]').hidden = !editable;
    dlg.querySelector('[data-split-open]').hidden = !editable;
    dlg.querySelectorAll('[data-qoyod-form] input, [data-qoyod-form] select').forEach((el) => {
      if (el.closest('.qy-split') || el.matches('select[disabled]:not([name])')) return;
      el.readOnly = !editable; if (el.tagName === 'SELECT') el.disabled = !editable;
    });
  }
  function fillFiles(list) {
    const files = dlg.querySelector('[data-qy-files]');
    files.innerHTML = '';
    if (!list.length) files.innerHTML = '<li class="muted">لا توجد ملفات لهذه العملية</li>';
    list.forEach((fl) => {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = fl.url; a.target = '_blank'; a.rel = 'noopener';
      a.textContent = fl.label + ': ' + fl.name;
      li.appendChild(a);
      files.appendChild(li);
    });
  }
  function resetSplit() {
    splitPanel().hidden = true;
    splitSource = null;
    dlg.querySelectorAll('[data-split-on]').forEach((c) => { c.checked = false; });
    dlg.querySelectorAll('[data-split-amount]').forEach((i) => { i.value = ''; });
  }

  /** عرض قيد أُرسل إلى قيود (يُقرأ من قيود مباشرة) وتعديله */
  async function openSaved(tr) {
    qRow = tr;
    const form = dlg.querySelector('[data-qoyod-form]');
    dlg.querySelector('[data-qoyod-error]').hidden = true;
    setState('جارٍ قراءة القيد من قيود…');
    const res = await fetch('/admin/qoyod/entry/' + tr.dataset.id + '/saved', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    const data = await res.json().catch(() => ({ ok: false, error: 'تعذّر الاتصال بقيود' }));
    setState('');
    if (!data.ok) { setState(data.error || 'تعذّر القراءة', true); if (res.status === 410) setTimeout(() => location.reload(), 2000); return; }
    const en = data.entry;
    setMode('edit', 'قيد يدوي رقم ' + data.qoyodId, true);
    dlg.querySelector('[data-qy-template]').textContent = data.editable ? 'محفوظ في قيود — عدّلي ثم احفظي' : 'محفوظ في قيود (للاطلاع فقط: الربط متوقف)';
    form.elements.date.value = en.date || '';
    form.elements.description.value = en.description || '';
    qyLines().innerHTML = '';
    en.lines.forEach(addLine);
    totals();
    fillFiles(data.files);
    resetSplit();
    if (!data.editable) setMode('edit', 'قيد يدوي رقم ' + data.qoyodId, false);
    dlg.showModal();
  }

  async function openQoyod(tr) {
    qRow = tr;
    setMode('new', 'قيد يدوي جديد', true);
    const form = dlg.querySelector('[data-qoyod-form]');
    dlg.querySelector('[data-qoyod-error]').hidden = true;
    setState('جارٍ تجهيز القيد…');
    const res = await fetch('/admin/qoyod/entry/' + tr.dataset.id, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    const data = await res.json().catch(() => ({ ok: false, error: 'تعذّر التحميل' }));
    setState('');
    if (!data.ok) { setState(data.error || 'تعذّر التحميل', true); return; }
    const d = data.draft;
    dlg.querySelector('[data-qy-template]').textContent = 'من قالب: ' + d.templateTitle;
    form.elements.date.value = d.date || '';
    form.elements.description.value = d.description || '';
    qyLines().innerHTML = '';
    d.lines.forEach(addLine);
    totals();
    fillFiles(data.files);
    resetSplit();
    dlg.showModal();
    if (d.splitSuggested) openSplit();
  }

  // ---------- تقسيم المبلغ على الدور ----------
  let splitSource = null;
  const splitPanel = () => dlg.querySelector('[data-qy-split]');
  function splitError(msg) { const e = dlg.querySelector('[data-split-error]'); e.textContent = msg || ''; e.hidden = !msg; }
  function splitSum() {
    let sum = 0;
    dlg.querySelectorAll('[data-split-amount]').forEach((i) => { if (i.closest('label').querySelector('[data-split-on]').checked) sum += num(i.value); });
    const total = splitSource ? num(splitSource.querySelector('[name=line_debit]').value) : 0;
    const out = dlg.querySelector('[data-split-sum]');
    const ok = total > 0 && Math.abs(sum - total) < 0.005;
    out.textContent = 'الموزَّع: ' + money(sum) + (ok ? ' ✓' : ' — المتبقي: ' + money(total - sum));
    out.classList.toggle('bad', !ok);
    return { sum, total };
  }
  function openSplit() {
    splitError('');
    splitSource = Array.from(qyLines().querySelectorAll('tr')).find((tr) => num(tr.querySelector('[name=line_debit]').value) > 0);
    if (!splitSource) { dlg.querySelector('[data-qoyod-error]').textContent = 'اكتبي مبلغ بند المدين أولاً ثم قسّميه على الدور'; dlg.querySelector('[data-qoyod-error]').hidden = false; return; }
    dlg.querySelector('[data-split-total]').textContent = money(num(splitSource.querySelector('[name=line_debit]').value));
    splitPanel().hidden = false;
    splitSum();
    splitPanel().scrollIntoView({ block: 'nearest' });
  }
  function equalSplit() {
    const rows = Array.from(dlg.querySelectorAll('.qy-split-row')).filter((r) => r.querySelector('[data-split-on]').checked);
    if (!rows.length) { splitError('حدّدي الدور أولاً'); return; }
    const cents = Math.round(num(splitSource.querySelector('[name=line_debit]').value) * 100);
    const base = Math.floor(cents / rows.length); let rest = cents - base * rows.length;
    dlg.querySelectorAll('[data-split-amount]').forEach((i) => { i.value = ''; });
    rows.forEach((r) => { const c = base + (rest > 0 ? 1 : 0); rest -= 1; r.querySelector('[data-split-amount]').value = (c / 100).toFixed(2); });
    splitError(''); splitSum();
  }
  function applySplit() {
    const { sum, total } = splitSum();
    const rows = Array.from(dlg.querySelectorAll('.qy-split-row')).filter((r) => r.querySelector('[data-split-on]').checked && num(r.querySelector('[data-split-amount]').value) > 0);
    if (rows.length < 1) { splitError('حدّدي داراً واحدة على الأقل واكتبي مبلغها'); return; }
    if (Math.abs(sum - total) >= 0.005) { splitError('مجموع مبالغ الدور (' + money(sum) + ') لا يساوي مبلغ البند (' + money(total) + ')'); return; }
    const src = splitSource;
    const account = src.querySelector('[data-acc-id]').value;
    const inventory = src.querySelector('[name=line_inventory]').value;
    rows.forEach((r) => {
      const amt = r.querySelector('[data-split-amount]');
      const tr = addLine({ account, debit: num(amt.value).toFixed(2), credit: 0, inventory, project: amt.dataset.project, comment: amt.dataset.name });
      src.before(tr);
    });
    src.remove();
    splitPanel().hidden = true;
    splitSource = null;
    totals();
  }

  if (dlg) {
    dlg.querySelector('[data-split-open]').addEventListener('click', openSplit);
    dlg.querySelector('[data-split-equal]').addEventListener('click', equalSplit);
    dlg.querySelector('[data-split-all]').addEventListener('click', () => { dlg.querySelectorAll('[data-split-on]').forEach((c) => { c.checked = true; }); splitSum(); });
    dlg.querySelector('[data-split-apply]').addEventListener('click', applySplit);
    dlg.querySelector('[data-split-cancel]').addEventListener('click', () => { splitPanel().hidden = true; splitSource = null; });
    dlg.querySelector('[data-qy-split]').addEventListener('input', () => { if (splitSource) splitSum(); });
    dlg.querySelector('[data-qy-split]').addEventListener('change', (e) => {
      if (!e.target.matches('[data-split-on]')) return;
      const amt = e.target.closest('label').querySelector('[data-split-amount]');
      if (!e.target.checked) amt.value = '';
      if (splitSource) splitSum();
    });
    dlg.querySelector('[data-qoyod-cancel]').addEventListener('click', () => dlg.close());
    dlg.querySelector('[data-qy-add]').addEventListener('click', () => { addLine().querySelector('input.qy-acc').focus(); });
    dlg.addEventListener('click', (e) => {
      const rm = e.target.closest('[data-qy-remove]');
      if (rm) { rm.closest('tr').remove(); totals(); }
    });
    dlg.addEventListener('input', (e) => {
      if (!e.target.matches('[name=line_debit], [name=line_credit]')) return;
      // كما في قيود: المبلغ في المدين أو الدائن، لا الاثنين
      const tr = e.target.closest('tr');
      if (num(e.target.value)) tr.querySelector(e.target.name === 'line_debit' ? '[name=line_credit]' : '[name=line_debit]').value = 0;
      totals();
    });
    dlg.querySelector('[data-qoyod-form]').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      const btn = dlg.querySelector('[data-qoyod-send]');
      const badAcc = Array.from(form.querySelectorAll('input.qy-acc')).find((i) => i.value.trim() && !i.parentElement.querySelector('[data-acc-id]').value);
      if (badAcc) {
        const er = dlg.querySelector('[data-qoyod-error]');
        er.textContent = 'الحساب «' + badAcc.value + '» غير موجود في قيود: اكتبي رقم الحساب أو اختاريه من الاقتراحات';
        er.hidden = false; badAcc.focus(); return;
      }
      const err = dlg.querySelector('[data-qoyod-error]');
      btn.disabled = true;
      btn.textContent = qMode === 'edit' ? 'جارٍ حفظ التعديل في قيود…' : 'جارٍ إرسال القيد إلى قيود…';
      err.hidden = true;
      try {
        const body = new URLSearchParams(new FormData(form));
        body.set('_csrf', csrf);
        const url = '/admin/qoyod/entry/' + qRow.dataset.id + (qMode === 'edit' ? '/update' : '');
        const res = await fetch(url, { method: 'POST', body, headers: { Accept: 'application/json' }, credentials: 'same-origin' });
        const data = await res.json().catch(() => ({ ok: false, error: 'تعذّر الإرسال' }));
        if (!data.ok) { err.textContent = data.error || 'تعذّر الإرسال'; err.hidden = false; return; }
        if (qMode === 'edit') {
          dlg.close();
          const w = (data.warnings || []).join('، ');
          setState('حُفظ تعديل القيد رقم ' + data.reference + ' في قيود ✓' + (w ? ' — تنبيه: ' + w : ''), !!w);
          return;
        }
        qRow.querySelector('[data-cell="posted"]').checked = true;
        qRow.querySelector('[data-cell="posted_ref"]').value = data.reference;
        const st = qRow.querySelector('[data-status]');
        if (st) { st.className = 'st ' + data.status.key; st.textContent = data.status.label; }
        const qb = qRow.querySelector('[data-qoyod]');
        if (qb) { qb.removeAttribute('data-qoyod'); qb.setAttribute('data-qoyod-view', ''); qb.className = 'btn btn-ghost qoyod-btn'; qb.textContent = 'عرض القيد وتعديله'; }
        dlg.close();
        const warn = (data.warnings || []).join('، ');
        setState('حُفظ القيد في قيود ✓ رقمه ' + data.reference + (warn ? ' — تنبيه: ' + warn : ''), !!warn);
      } catch (x) {
        err.textContent = 'انقطع الاتصال، لم يُحفظ القيد';
        err.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = SEND_LABEL[qMode];
      }
    });
  }

  sheet.addEventListener('click', (e) => {
    const qb = e.target.closest('[data-qoyod]');
    if (qb && dlg) { openQoyod(qb.closest('tr[data-entity]')); return; }
    const qv = e.target.closest('[data-qoyod-view]');
    if (qv && dlg) { openSaved(qv.closest('tr[data-entity]')); return; }
    const delFile = e.target.closest('[data-del-file]');
    if (delFile) {
      postAction(`/admin/report/files/${delFile.getAttribute('data-del-file')}/delete`,
        `إزالة المرفق «${delFile.getAttribute('data-name')}»؟ يبقى محفوظاً في السجل.`);
      return;
    }
    const delRow = e.target.closest('[data-del-row]');
    if (delRow) {
      const tr = delRow.closest('tr[data-entity]');
      postAction(`/admin/report/${tr.dataset.entity}/${tr.dataset.id}/delete`,
        `حذف هذا السطر من ${ROW_LABEL[tr.dataset.entity]}؟ ينتقل إلى سلة المحذوفات ويمكن استرجاعه.`);
    }
  });
  // Enter ينتقل للخانة التالية كما في Excel
  sheet.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !e.target.matches('input[data-cell]')) return;
    e.preventDefault();
    const inputs = Array.from(sheet.querySelectorAll('input[data-cell]:not([type=checkbox])'));
    const i = inputs.indexOf(e.target);
    e.target.blur();
    if (inputs[i + 1]) inputs[i + 1].focus();
  });
  // المزامنة مع قيود: إن حُذف قيد من برنامج قيود ترجع العملية "بانتظار التقييد" هنا فوراً
  if (document.querySelector('[data-qoyod-sync]')) {
    fetch('/admin/qoyod/sync', { method: 'POST', body: new URLSearchParams({ _csrf: csrf, gap: '1' }), headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then((r) => r.json())
      .then((d) => {
        if (!d.ok || !d.removed || !d.removed.length) return;
        setState('حُذف من برنامج قيود ' + d.removed.length + ' قيد (' + d.removed.map((x) => x.ref).join('، ') + ')، فرجعت عملياته "بانتظار التقييد". جارٍ التحديث…', true);
        setTimeout(() => location.reload(), 1500);
      })
      .catch(() => {});
  }
  window.addEventListener('beforeunload', (e) => { if (pending > 0) { e.preventDefault(); e.returnValue = ''; } });
  // إبراز السطر المضاف/المعدّل عند فتح الصفحة على رابط #revenue-12
  if (location.hash) {
    const row = document.getElementById(location.hash.slice(1));
    if (row) { row.classList.add('flash-row'); row.scrollIntoView({ block: 'center' }); const first = row.querySelector('input[data-cell]'); if (first && !first.value) first.focus(); }
  }
})();
