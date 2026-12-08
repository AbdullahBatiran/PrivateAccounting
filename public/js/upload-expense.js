// حقول التحويل في نموذج الرفع: تتغير حسب الفرع (مشتريات / عهدة / أمر صرف)،
// وفي أوامر الصرف والفواتير تُقرأ البيانات من ملف PDF تلقائياً ليراجعها المستخدم قبل الرفع.
// أوامر الصرف بأكثر من ملف: جدول سطر لكل ملف، كل ملف يُقرأ وحده ويُرفع أمر صرف مستقلاً.
(function () {
  'use strict';
  const form = document.querySelector('[data-upload-form]');
  const box = form && form.querySelector('[data-expense-box]');
  if (!box) return;
  const branch = form.querySelector('[name="branch_id"]');
  const payeeLabel = box.querySelector('[data-payee-label]');
  const dateLabel = box.querySelector('[data-date-label]');
  const orderOnly = box.querySelector('[data-order-only]');
  const reason = form.querySelector('[name="expense_reason"]');
  const status = box.querySelector('[data-extract-status]');
  const ordersBox = box.querySelector('[data-orders]');
  const ordersBody = box.querySelector('[data-orders-body]');
  const ordersJson = form.querySelector('[name="orders_json"]');
  const dupConfirm = form.querySelector('[data-dup-confirm]');
  const csrf = form.querySelector('[name="_csrf"]').value;
  const REQ = ' <b class="req">*</b>';
  const LABELS = {
    purchase: ['اسم الشركة', 'تاريخ التحويل'],
    custody: ['اسم الشخص المحوَّل له', 'تاريخ التحويل'],
    aid: ['اسم المستفيد', 'تاريخ الصرف'],
    order: ['الجهة المحوَّل لها', 'تاريخ العملية'],
    donation_in: ['اسم الجهة المتبرعة', 'تاريخ الاستلام'],
    donation_out: ['اسم الجهة المستلمة', 'تاريخ التسليم'],
    volunteer: ['اسم المتطوع', 'تاريخ التطوع'],
  };
  const amountLabel = box.querySelector('[data-amount-label]');
  const isPdf = (f) => /\.pdf$/i.test(f.name);
  let files = []; // الملفات المختارة الآن بترتيبها
  const reads = new Map(); // ملف ← { state, fields, message, duplicate, values }

  function kind() {
    const el = branch.tagName === 'SELECT' ? branch.selectedOptions[0] : branch;
    return (el && el.getAttribute('data-kind')) || 'purchase';
  }
  const multi = () => kind() === 'order' && files.length > 1;

  function apply() {
    const k = kind();
    // الخدمات التطوعية: يكفي رفع العقد (الاسم من اسم الملف، والعائد المالي يُكمَّل في التقرير)
    const vol = k === 'volunteer';
    payeeLabel.innerHTML = LABELS[k][0] + (vol ? ' <small class="muted">(اختياري: يؤخذ من اسم الملف)</small>' : REQ);
    form.querySelector('[name="payee"]').required = !vol;
    const amt = form.querySelector('[name="amount"]'); if (amt) amt.required = !vol;
    dateLabel.innerHTML = LABELS[k][1] + REQ;
    orderOnly.hidden = k !== 'order';
    // التبرع: القيمة حسب محضر التسعير
    const donation = /^donation_/.test(k);
    if (amountLabel) amountLabel.innerHTML = (donation ? 'قيمة التبرع (حسب محضر التسعير)' : k === 'volunteer' ? 'العائد المالي التقديري' : 'مبلغ التحويل') + (vol ? ' <small class="muted">(اختياري)</small>' : REQ);
    const volOnly = box.querySelector('[data-volunteer-only]');
    if (volOnly) volOnly.hidden = k !== 'volunteer';
    reason.required = k === 'order';
    box.querySelectorAll('[data-kind-help]').forEach((p) => { p.hidden = p.getAttribute('data-kind-help') !== k; });
    if (!['order', 'purchase'].includes(k)) status.hidden = true;
    // أمر الصرف PDF فقط
    form.querySelectorAll('[data-file-input]').forEach((inp) => {
      if (!inp.dataset.acceptAll) inp.dataset.acceptAll = inp.getAttribute('accept') || '';
      if (inp.getAttribute('capture')) inp.closest('label').hidden = k === 'order';
      inp.setAttribute('accept', k === 'order' ? '.pdf,application/pdf' : inp.dataset.acceptAll);
    });
    applyMulti();
  }

  /** وضع عدة أوامر صرف: تُخفى الحقول المفردة ويظهر جدول الملفات */
  function applyMulti() {
    const on = multi();
    ordersBox.hidden = !on;
    box.querySelectorAll('[data-single-only]').forEach((el) => {
      el.hidden = on;
      el.querySelectorAll('input').forEach((i) => { i.disabled = on; });
    });
    if (on) { status.hidden = true; renderOrders(); readAll(); return; }
    ordersJson.value = '';
    // رجع لملف واحد: تُعبأ الحقول من قراءته إن كانت جاهزة
    const r = files.length === 1 && reads.get(files[0]);
    if (r && r.state !== 'reading' && ['order', 'purchase'].includes(kind()) && !form.querySelector('[name="payee"]').value) fillSingle(r);
  }

  function showStatus(msg, ok) {
    status.hidden = !msg;
    status.className = 'alert small ' + (ok ? 'alert-success' : 'alert-warn');
    status.querySelector('span').textContent = msg || '';
  }

  /** قراءة ملف واحد (مرة واحدة لكل ملف) */
  function readFile(file) {
    let r = reads.get(file);
    if (r && r.promise) return r.promise;
    if (!r) { r = { state: 'reading', fields: {}, values: null }; reads.set(file, r); }
    const k = kind();
    if (!isPdf(file)) {
      r.state = 'error'; r.message = 'ليس PDF؛ اكتب البيانات يدوياً.';
      r.promise = Promise.resolve(r).then((res) => { afterRead(res); return res; });
      return r.promise;
    }
    const fd = new FormData();
    fd.append('_csrf', csrf);
    fd.append('kind', k);
    fd.append('file', file, file.name);
    r.promise = fetch('/upload/extract', { method: 'POST', body: fd, headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then((res) => res.json())
      .then((data) => {
        if (!data.ok) { r.state = 'error'; r.message = data.error || 'تعذّرت القراءة'; return r; }
        r.state = 'done';
        r.fields = data.fields || {};
        r.message = data.message || '';
        r.duplicate = data.duplicate || '';
        return r;
      })
      .catch(() => { r.state = 'error'; r.message = 'تعذّر الاتصال لقراءة الملف؛ اكتب البيانات يدوياً.'; return r; })
      .then((res) => { afterRead(res); return res; });
    return r.promise;
  }

  /** بعد قراءة ملف: تُعبأ قيم سطره (دون مسح ما كتبه المستخدم) ويُحدّث الجدول */
  function afterRead(r) {
    const v = valuesOf(r);
    r.autoKeys = [];
    for (const [key] of FIELDS) if (r.fields[key] != null && !v[key]) { v[key] = String(r.fields[key]); r.autoKeys.push(key); }
    if (r.duplicate && dupConfirm) dupConfirm.hidden = false;
    if (multi()) renderOrders();
  }

  // ---------- ملف واحد: تعبئة الحقول ----------
  function fillSingle(r) {
    const what = kind() === 'order' ? 'أمر الصرف' : 'الفاتورة';
    if (r.state === 'error') { showStatus(r.message, false); return; }
    const map = { expense_reason: 'expense_reason', payee: 'payee', amount: 'amount', expense_date: 'expense_date' };
    const filled = [];
    for (const [k, name] of Object.entries(map)) {
      if (r.fields[k] == null) continue;
      const input = form.querySelector(`[name="${name}"]`);
      if (!input || input.closest('[hidden]')) continue;
      input.value = r.fields[k];
      input.classList.add('auto-filled');
      filled.push(input.closest('label').querySelector('span').textContent.replace('*', '').trim());
    }
    let msg = filled.length ? `تمت قراءة: ${filled.join('، ')} من ${what}. راجعها وصحّح أي خطأ قبل الرفع.`
      : (r.message || `لم أجد بيانات ${what} في الملف؛ اكتبها يدوياً.`);
    if (r.duplicate) msg = `⚠ ${r.duplicate} ` + msg;
    showStatus(msg, filled.length > 0 && !r.duplicate);
    if (r.duplicate && dupConfirm) dupConfirm.hidden = false;
  }

  function extractSingle(file) {
    const k = kind();
    if (!['order', 'purchase'].includes(k) || !file || multi()) return;
    const what = k === 'order' ? 'أمر الصرف' : 'الفاتورة';
    if (!isPdf(file)) { showStatus('قراءة البيانات من الملف تعمل مع ملفات PDF فقط. اكتب البيانات يدوياً.', false); return; }
    showStatus(`جارٍ قراءة بيانات ${what} من الملف…`, true);
    readFile(file).then((r) => { if (!multi()) fillSingle(r); });
  }

  // ---------- عدة أوامر صرف: جدول سطر لكل ملف ----------
  const FIELDS = [
    ['expense_reason', 'text', 200], ['payee', 'text', 200], ['amount', 'text', 20], ['expense_date', 'date', 10],
  ];
  function valuesOf(r) {
    if (!r.values) r.values = { expense_reason: '', payee: '', amount: '', expense_date: '' };
    return r.values;
  }

  function syncJson() {
    ordersJson.value = JSON.stringify(files.map((f) => {
      const v = valuesOf(reads.get(f) || { values: null });
      return { expense_reason: v.expense_reason, payee: v.payee, amount: v.amount, expense_date: v.expense_date };
    }));
  }

  function statusText(r) {
    if (!r || r.state === 'reading') return ['جارٍ القراءة…', ''];
    if (r.state === 'error') return [r.message, 'warn'];
    if (r.duplicate) return ['⚠ ' + r.duplicate, 'dup'];
    const n = Object.keys(r.fields).length;
    return n ? [`قُرئ ${n} من 4 — راجعه`, 'ok'] : [r.message || 'لم تُقرأ بيانات؛ اكتبها يدوياً', 'warn'];
  }

  function renderOrders() {
    // يبقى المؤشر في الخانة التي يكتب فيها المستخدم عند تحديث الجدول
    const act = document.activeElement;
    const focus = act && ordersBody.contains(act) ? { row: act.closest('tr').rowIndex, key: act.getAttribute('aria-label'), pos: act.selectionStart } : null;
    ordersBody.replaceChildren();
    files.forEach((f, i) => {
      const r = reads.get(f) || { state: 'reading', fields: {} };
      if (!reads.has(f)) reads.set(f, r);
      const v = valuesOf(r);
      const tr = document.createElement('tr');
      const num = document.createElement('td'); num.textContent = String(i + 1);
      const name = document.createElement('td'); name.className = 'small'; name.textContent = f.name; name.title = f.name;
      tr.append(num, name);
      for (const [key, type, max] of FIELDS) {
        const td = document.createElement('td');
        const inp = document.createElement('input');
        inp.type = type; inp.maxLength = max; inp.value = v[key] || '';
        if (key === 'amount' || key === 'expense_date') inp.dir = 'ltr';
        if (key === 'amount') inp.inputMode = 'decimal';
        if (key === 'payee') inp.setAttribute('list', 'exp-payees');
        if (key === 'expense_reason') inp.setAttribute('list', 'exp-reasons');
        inp.setAttribute('aria-label', key);
        if (r.autoKeys && r.autoKeys.includes(key)) inp.classList.add('auto-filled');
        inp.addEventListener('input', () => {
          v[key] = inp.value; inp.classList.remove('auto-filled');
          if (r.autoKeys) r.autoKeys = r.autoKeys.filter((x) => x !== key);
          syncJson();
        });
        td.append(inp);
        tr.append(td);
      }
      const st = document.createElement('td');
      const [txt, cls] = statusText(r);
      st.className = 'small order-st' + (cls ? ' st-' + cls : '');
      st.textContent = txt;
      tr.append(st);
      ordersBody.append(tr);
    });
    if (focus) {
      const el = ordersBody.closest('table').rows[focus.row]?.querySelector(`[aria-label="${focus.key}"]`);
      if (el) { el.focus(); try { if (focus.pos != null) el.setSelectionRange(focus.pos, focus.pos); } catch (_) { /* حقل تاريخ */ } }
    }
    syncJson();
  }

  /** يقرأ الملفات واحداً بعد الآخر ويملأ سطر كل ملف عند انتهاء قراءته */
  let reading = false;
  async function readAll() {
    if (reading) return;
    reading = true;
    try {
      for (let next; (next = files.find((f) => { const r = reads.get(f); return !r || !r.promise; }));) await readFile(next);
    } finally { reading = false; }
  }

  if (branch.tagName === 'SELECT') branch.addEventListener('change', apply);
  form.addEventListener('files-changed', (e) => {
    files = e.detail || [];
    applyMulti();
  });
  form.addEventListener('files-added', (e) => {
    if (multi()) return;
    const pdf = (e.detail || []).find(isPdf) || (e.detail || [])[0];
    extractSingle(pdf);
  });
  // التحقق قبل الرفع: كل سطر مكتمل (يعمل قبل مستمع الرفع العام لأنه في مرحلة الالتقاط)
  form.addEventListener('submit', (e) => {
    if (!multi()) return;
    syncJson();
    const rows = JSON.parse(ordersJson.value || '[]');
    const bad = rows.findIndex((o) => !o.expense_reason || !o.payee || !(Number(String(o.amount).replace(/,/g, '')) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(o.expense_date));
    if (bad >= 0) {
      e.preventDefault();
      e.stopImmediatePropagation();
      showStatus(`أكمل بيانات أمر الصرف رقم ${bad + 1} (سبب الصرف، الجهة، المبلغ، التاريخ) قبل الرفع.`, false);
      status.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, true);
  form.addEventListener('input', (e) => e.target.classList && e.target.classList.remove('auto-filled'));
  apply();
})();
