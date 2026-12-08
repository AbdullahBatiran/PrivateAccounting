// نموذج جرد المخزون: إضافة/حذف سطور، تلوين الفرق، وحفظ مسودة على الجهاز حتى الإرسال
(function () {
  'use strict';
  const form = document.querySelector('[data-inventory-form]');
  if (!form) return;
  const tbody = form.querySelector('[data-inv-rows]');
  const counter = form.querySelector('[data-inv-count]');
  const draftKey = form.getAttribute('data-draft-key');
  const FIELDS = ['l_grp', 'l_name', 'l_unit', 'l_open', 'l_buy', 'l_used', 'l_rem', 'l_notes'];
  const HEAD = ['count_date', 'employee_name', 'cases_count', 'notes'];

  function qty(v) {
    let s = String(v || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[٫,،]/g, '.').replace(/\s+/g, ' ').trim();
    if (s === '') return null;
    let m;
    if ((m = s.match(/^(\d+(?:\.\d+)?)$/))) return Number(m[1]);
    if ((m = s.match(/^(\d+)\s*\/\s*(\d+)$/)) && +m[2] > 0) return +m[1] / +m[2];
    if ((m = s.match(/^(\d+) (\d+)\s*\/\s*(\d+)$/)) && +m[3] > 0) return +m[1] + +m[2] / +m[3];
    return NaN;
  }

  function rows() { return Array.from(tbody.querySelectorAll('[data-inv-row]')); }

  function checkRow(tr) {
    const get = (n) => tr.querySelector(`[name="${n}"]`);
    const vals = ['l_open', 'l_buy', 'l_used', 'l_rem'].map((n) => qty(get(n).value));
    ['l_open', 'l_buy', 'l_used', 'l_rem'].forEach((n, i) => get(n).classList.toggle('bad', Number.isNaN(vals[i])));
    const ok = vals.every((v) => v !== null && Number.isFinite(v));
    const mismatch = ok && Math.abs(vals[3] - (vals[0] + vals[1] - vals[2])) > 0.0001;
    get('l_rem').classList.toggle('mismatch', mismatch);
    get('l_rem').title = mismatch ? `المتوقع ${+(vals[0] + vals[1] - vals[2]).toFixed(3)}` : '';
  }

  function renumber() {
    const list = rows();
    list.forEach((tr, i) => { tr.querySelector('[data-inv-n]').textContent = i + 1; });
    const filled = list.filter((tr) => tr.querySelector('[name="l_name"]').value.trim()).length;
    if (counter) counter.textContent = `${filled} صنف`;
  }

  function addRow(values) {
    const tpl = rows()[0];
    const tr = tpl.cloneNode(true);
    tr.querySelectorAll('input').forEach((inp) => { inp.value = ''; inp.className = inp.className.replace(/\b(bad|mismatch)\b/g, '').trim(); });
    // صنف جديد: بدايته تُكتب (ليست مرحّلة)
    tr.querySelectorAll('input[readonly]').forEach((inp) => { inp.readOnly = false; inp.removeAttribute('title'); inp.classList.remove('carried'); });
    if (values) FIELDS.forEach((f, i) => { tr.querySelector(`[name="${f}"]`).value = values[i] || ''; });
    tbody.appendChild(tr);
    checkRow(tr);
    return tr;
  }

  // ---------- المسودة ----------
  function saveDraft() {
    if (!draftKey) return;
    const data = {
      head: Object.fromEntries(HEAD.map((n) => [n, form.elements[n] ? form.elements[n].value : ''])),
      rows: rows().map((tr) => FIELDS.map((f) => tr.querySelector(`[name="${f}"]`).value)),
    };
    try { localStorage.setItem(draftKey, JSON.stringify(data)); } catch (e) { /* التخزين غير متاح */ }
  }
  function loadDraft() {
    let data = null;
    try { data = JSON.parse(localStorage.getItem(draftKey) || 'null'); } catch (e) { data = null; }
    return data && Array.isArray(data.rows) && data.rows.length ? data : null;
  }
  function clearDraft() { try { localStorage.removeItem(draftKey); } catch (e) { /* */ } }

  // عند وجود أخطاء من الخادم، النموذج يعرض ما أُرسل؛ وإلا نعرض المسودة إن وُجدت
  const serverErrors = !!document.querySelector('.alert-error');
  const draft = !serverErrors && loadDraft();
  if (draft) {
    const bar = document.createElement('div');
    bar.className = 'alert alert-info';
    bar.innerHTML = '<span>توجد مسودة محفوظة لهذا الجرد على هذا الجهاز.</span> ';
    const use = document.createElement('button'); use.type = 'button'; use.className = 'btn btn-sm btn-primary'; use.textContent = 'استرجاع المسودة';
    const drop = document.createElement('button'); drop.type = 'button'; drop.className = 'btn btn-sm btn-ghost'; drop.textContent = 'تجاهلها';
    bar.append(use, ' ', drop);
    form.prepend(bar);
    use.addEventListener('click', () => {
      HEAD.forEach((n) => { if (form.elements[n] && draft.head[n] != null) form.elements[n].value = draft.head[n]; });
      const first = rows()[0];
      rows().slice(1).forEach((tr) => tr.remove());
      draft.rows.forEach((vals, i) => {
        if (i === 0) { FIELDS.forEach((f, j) => { first.querySelector(`[name="${f}"]`).value = vals[j] || ''; }); checkRow(first); } else addRow(vals);
      });
      renumber(); bar.remove();
    });
    drop.addEventListener('click', () => { clearDraft(); bar.remove(); });
  }

  // ---------- الأحداث ----------
  let t = null;
  form.addEventListener('input', (e) => {
    const tr = e.target.closest('[data-inv-row]');
    if (tr) checkRow(tr);
    if (e.target.name === 'l_name') renumber();
    clearTimeout(t); t = setTimeout(saveDraft, 400);
  });
  form.querySelector('[data-inv-add]').addEventListener('click', () => {
    const tr = addRow(); renumber(); tr.querySelector('[name="l_name"]').focus();
  });
  tbody.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-inv-del]');
    if (!btn) return;
    const tr = btn.closest('[data-inv-row]');
    if (rows().length === 1) { tr.querySelectorAll('input').forEach((i) => { i.value = ''; }); } else tr.remove();
    renumber(); saveDraft();
  });
  // Enter في خانة لا يرسل النموذج بالخطأ
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'submit') e.preventDefault();
  });
  form.addEventListener('submit', () => { saveDraft(); });

  rows().forEach(checkRow);
  renumber();
  // بعد الإرسال الناجح تُفتح صفحة الجرد؛ نحذف المسودة هناك
})();

// في صفحة عرض الجرد بعد الإرسال: حذف المسودة المحفوظة لنفس الدار والشهر
(function () {
  const el = document.querySelector('[data-inv-clear-draft]');
  if (!el) return;
  try { localStorage.removeItem(el.getAttribute('data-inv-clear-draft')); } catch (e) { /* */ }
})();
