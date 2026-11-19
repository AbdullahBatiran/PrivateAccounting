// خانة "الحساب" في قيود: تكتبين رقم الحساب أو اسمه (أو تختارين من القائمة المقترحة)،
// ويُحفظ رقم الحساب في قيود في الخانة المخفية المجاورة.
(function () {
  'use strict';
  const list = document.getElementById('qy-accounts');
  if (!list) return;
  const byLabel = new Map(); const byCode = new Map(); const byName = new Map(); const labelOf = new Map();
  Array.from(list.options).forEach((o) => {
    const id = o.getAttribute('data-id');
    const code = o.getAttribute('data-code') || '';
    const name = o.getAttribute('data-name') || '';
    byLabel.set(o.value, id);
    if (code) byCode.set(code, id);
    if (name && !byName.has(name)) byName.set(name, id);
    labelOf.set(id, o.value);
  });
  const latin = (s) => String(s || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));

  function resolve(text) {
    const t = latin(text).trim();
    if (!t) return null;
    if (byLabel.has(t)) return byLabel.get(t);
    if (/^\d+$/.test(t) && byCode.has(t)) return byCode.get(t);
    const m = t.match(/^(\d+)\s*-/);
    if (m && byCode.has(m[1])) return byCode.get(m[1]);
    if (byName.has(t)) return byName.get(t);
    return null;
  }
  const hiddenOf = (input) => input.parentElement.querySelector('input[type=hidden][data-acc-id]');

  function check(input, final) {
    const id = resolve(input.value);
    const hidden = hiddenOf(input);
    if (hidden) hidden.value = id || '';
    if (id && final) input.value = labelOf.get(id);
    const bad = !!input.value.trim() && !id;
    input.classList.toggle('acc-bad', final && bad);
    input.title = final && bad ? 'لا يوجد حساب بهذا الرقم أو الاسم في قيود' : '';
    if (hidden) hidden.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // قوالب القيود: إضافة بند وحذفه
  document.addEventListener('click', (e) => {
    const add = e.target.closest('[data-tpl-add]');
    if (add) {
      const k = add.getAttribute('data-tpl-add');
      const row = document.querySelector('[data-tpl-line="' + k + '"]').content.firstElementChild.cloneNode(true);
      document.querySelector('[data-tpl-lines="' + k + '"]').appendChild(row);
      row.querySelector('input.qy-acc').focus();
      return;
    }
    const rm = e.target.closest('[data-tpl-remove]');
    if (rm && rm.closest('tbody').children.length > 1) rm.closest('tr').remove();
  });

  document.addEventListener('input', (e) => { if (e.target.matches('input.qy-acc')) check(e.target, false); });
  document.addEventListener('change', (e) => { if (e.target.matches('input.qy-acc')) check(e.target, true); });

  // ---------- التنقل بين خانات القيد بالأسهم و Enter (مثل Excel) ----------
  // Enter: الخانة التالية (Shift+Enter: السابقة)، وفي آخر بند يُضاف بند جديد.
  // ←/→: الخانة المجاورة (في النص: عند وصول المؤشر لطرف النص). ↑/↓: نفس العمود في البند السابق/التالي.
  const focusables = (root) => Array.from(root.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([disabled]), select:not([disabled])'))
    .filter((el) => el.offsetParent !== null);
  function go(el) {
    if (!el) return false;
    el.focus();
    if (el.select && el.tagName === 'INPUT' && el.type !== 'date') { try { el.select(); } catch { /* */ } }
    return true;
  }
  function atEdge(el, toVisualLeft) {
    if (el.tagName !== 'INPUT' || el.type === 'date') return el.tagName === 'SELECT';
    const v = el.value || '';
    if (!v || (el.selectionStart === 0 && el.selectionEnd === v.length)) return true; // فارغة أو كلها محددة
    if (el.selectionStart !== el.selectionEnd) return false;
    const rtl = getComputedStyle(el).direction === 'rtl';
    const towardEnd = rtl ? toVisualLeft : !toVisualLeft;
    return towardEnd ? el.selectionStart >= v.length : el.selectionStart <= 0;
  }
  document.addEventListener('keydown', (e) => {
    const el = e.target;
    if (!el || !el.closest || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    const entry = el.closest('.qy-entry');
    if (!entry || !el.matches('input, select')) return;
    const key = e.key;
    if (!['Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)) return;
    const table = el.closest('table.qy-lines');
    const row = el.closest('tr');
    const all = focusables(entry);
    const i = all.indexOf(el);

    if (key === 'Enter') {
      e.preventDefault(); // لا يُرسل القيد بالخطأ
      if (el.matches('input.qy-acc')) check(el, true);
      if (e.shiftKey) { go(all[i - 1]); return; }
      const next = all[i + 1];
      const lastCellOfTable = table && row && row === table.tBodies[0].lastElementChild
        && focusables(row).at(-1) === el;
      if (lastCellOfTable) {
        const add = entry.querySelector('[data-qy-add], [data-tpl-add]');
        if (add) { add.click(); const newRow = table.tBodies[0].lastElementChild; go(focusables(newRow)[0]); return; }
      }
      go(next);
      return;
    }
    if (e.shiftKey) return;
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      if (el.type === 'date' || !atEdge(el, key === 'ArrowLeft')) return;
      if (!row || !table) return;
      const cells = focusables(row);
      const k = cells.indexOf(el);
      // الجدول من اليمين لليسار: الخانة التالية في الترتيب هي التي على اليسار
      const target = key === 'ArrowLeft' ? cells[k + 1] : cells[k - 1];
      if (target) { e.preventDefault(); go(target); }
      return;
    }
    // ↑/↓ داخل جدول البنود فقط
    if (!table || !row || el.type === 'date') return;
    if (el.matches('input.qy-acc')) {
      const hidden = hiddenOf(el);
      if (el.value.trim() && !(hidden && hidden.value)) return; // أثناء الكتابة: الأسهم لاختيار الاقتراحات
    }
    const rows = Array.from(table.tBodies[0].rows);
    const r = rows.indexOf(row);
    const other = rows[key === 'ArrowUp' ? r - 1 : r + 1];
    if (!other) return;
    e.preventDefault();
    const col = focusables(row).indexOf(el);
    const cells = focusables(other);
    go(cells[Math.min(col, cells.length - 1)]);
  });

  window.QyAcc = {
    /** يضع حساباً في الخانة (عند تعبئة القيد من القالب) */
    set(input, id) {
      input.value = id ? labelOf.get(String(id)) || '' : '';
      const hidden = hiddenOf(input);
      if (hidden) hidden.value = id && labelOf.has(String(id)) ? id : '';
    },
    labelOf: (id) => labelOf.get(String(id)) || '',
  };
})();
