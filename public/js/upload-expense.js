// حقول التحويل في نموذج الرفع: تتغير حسب الفرع (مشتريات / عهدة / أمر صرف)،
// وفي أوامر الصرف تُقرأ البيانات من ملف PDF تلقائياً ليراجعها المستخدم قبل الرفع.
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
  const amountInput = form.querySelector('[name="amount"]');

  function kind() {
    const el = branch.tagName === 'SELECT' ? branch.selectedOptions[0] : branch;
    return (el && el.getAttribute('data-kind')) || 'purchase';
  }

  function apply() {
    const k = kind();
    payeeLabel.innerHTML = LABELS[k][0] + REQ;
    dateLabel.innerHTML = LABELS[k][1] + REQ;
    orderOnly.hidden = k !== 'order';
    // التبرع: القيمة حسب محضر التسعير
    const donation = /^donation_/.test(k);
    if (amountLabel) amountLabel.innerHTML = (donation ? 'قيمة التبرع (حسب محضر التسعير)' : k === 'volunteer' ? 'العائد المالي التقديري' : 'مبلغ التحويل') + REQ;
    const volOnly = box.querySelector('[data-volunteer-only]');
    if (volOnly) volOnly.hidden = k !== 'volunteer';
    reason.required = k === 'order';
    box.querySelectorAll('[data-kind-help]').forEach((p) => { p.hidden = p.getAttribute('data-kind-help') !== k; });
    if (k !== 'order') status.hidden = true;
    // أمر الصرف PDF فقط
    form.querySelectorAll('[data-file-input]').forEach((inp) => {
      if (!inp.dataset.acceptAll) inp.dataset.acceptAll = inp.getAttribute('accept') || '';
      if (inp.getAttribute('capture')) inp.closest('label').hidden = k === 'order';
      inp.setAttribute('accept', k === 'order' ? '.pdf,application/pdf' : inp.dataset.acceptAll);
    });
  }

  function showStatus(msg, ok) {
    status.hidden = !msg;
    status.className = 'alert small ' + (ok ? 'alert-success' : 'alert-warn');
    status.querySelector('span').textContent = msg || '';
  }

  async function extract(file) {
    if (kind() !== 'order' || !file) return;
    if (!/\.pdf$/i.test(file.name)) { showStatus('اقرأ البيانات من أمر الصرف: يعمل مع ملفات PDF فقط. اكتب البيانات يدوياً.', false); return; }
    showStatus('جارٍ قراءة بيانات أمر الصرف من الملف…', true);
    const fd = new FormData();
    fd.append('_csrf', csrf);
    fd.append('file', file, file.name);
    try {
      const res = await fetch('/upload/extract', { method: 'POST', body: fd, headers: { Accept: 'application/json' }, credentials: 'same-origin' });
      const data = await res.json();
      if (!data.ok) { showStatus(data.error || 'تعذّرت القراءة', false); return; }
      const map = { expense_reason: 'expense_reason', payee: 'payee', amount: 'amount', expense_date: 'expense_date' };
      const filled = [];
      for (const [k, name] of Object.entries(map)) {
        if (data.fields[k] == null) continue;
        const input = form.querySelector(`[name="${name}"]`);
        input.value = data.fields[k];
        input.classList.add('auto-filled');
        filled.push(input.closest('label').querySelector('span').textContent.replace('*', '').trim());
      }
      if (filled.length) showStatus(`تمت قراءة: ${filled.join('، ')} من أمر الصرف. راجعها وصحّح أي خطأ قبل الرفع.`, true);
      else showStatus(data.message || 'لم أجد بيانات أمر الصرف في الملف؛ اكتبها يدوياً.', false);
    } catch (e) {
      showStatus('تعذّر الاتصال لقراءة الملف؛ اكتب البيانات يدوياً.', false);
    }
  }

  if (branch.tagName === 'SELECT') branch.addEventListener('change', apply);
  form.addEventListener('files-added', (e) => {
    const pdf = (e.detail || []).find((f) => /\.pdf$/i.test(f.name)) || (e.detail || [])[0];
    extract(pdf);
  });
  form.addEventListener('input', (e) => e.target.classList && e.target.classList.remove('auto-filled'));
  apply();
})();
