// التقرير المالي مثل Excel: تحديد الخلايا، وشريط التنسيق (غامق، لون الخط، التظليل، المحاذاة)، وتغيير عرض الأعمدة.
// التنسيق يُحفظ في النظام لكل خلية فيراه كل المشرفين، وعرض الأعمدة يُحفظ في هذا المتصفح لكل ورقة.
(function () {
  'use strict';
  const bar = document.querySelector('[data-fx-bar]');
  const table = document.querySelector('table.xl[data-filterable]');
  if (!bar || !table) return;
  const body = table.tBodies[0];
  const ths = Array.from(table.tHead.rows[0].cells);
  const colOf = ths.map((th) => th.dataset.col || null);
  const csrf = document.querySelector('[data-report-csrf]').value;
  const stateEl = document.querySelector('[data-save-state]');
  const tab = new URLSearchParams(location.search).get('tab') || 'expenses';
  const rowsShown = () => Array.from(body.rows).filter((tr) => tr.hasAttribute('data-id') && !tr.hidden);
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(`xf:${location.pathname}:${k}`)); } catch { return null; } },
    set(k, v) { try { if (v == null) localStorage.removeItem(`xf:${location.pathname}:${k}`); else localStorage.setItem(`xf:${location.pathname}:${k}`, JSON.stringify(v)); } catch { /* التخزين ممنوع */ } },
  };
  function setState(msg, bad) { if (stateEl) { stateEl.textContent = msg; stateEl.classList.toggle('bad', !!bad); } }

  // ---------- رسم التنسيق ----------
  const formats = new Map(); // الخلية ← تنسيقها
  function paint(td, fmt) {
    if (fmt) formats.set(td, fmt); else formats.delete(td);
    const x = fmt || {};
    for (const k of ['b', 'i', 'u']) td.classList.toggle(`fx-${k}`, !!x[k]);
    for (const a of ['right', 'center', 'left']) td.classList.toggle(`fx-${a}`, x.a === a);
    td.classList.toggle('fx-fill', !!x.f);
    td.classList.toggle('fx-ink-on', !!x.c);
    td.style.backgroundColor = x.f ? `#${x.f}` : '';
    td.style.color = x.c ? `#${x.c}` : '';
  }
  body.querySelectorAll('tr[data-fmt]').forEach((tr) => {
    for (const [col, fmt] of Object.entries(JSON.parse(tr.dataset.fmt))) {
      const i = colOf.indexOf(col);
      if (i >= 0) paint(tr.cells[i], fmt);
    }
  });

  // ---------- التحديد ----------
  const sel = new Set();
  let anchor = null; // أول خلية في التحديد
  const usable = (td) => !!td && td.parentElement.hasAttribute('data-id') && !!colOf[td.cellIndex];
  function setSel(cells, keep) {
    if (!keep) { sel.forEach((td) => td.classList.remove('fx-sel')); sel.clear(); }
    cells.forEach((td) => { if (usable(td)) { sel.add(td); td.classList.add('fx-sel'); } });
    refresh();
  }
  function between(a, b) {
    const rows = rowsShown();
    const r = [rows.indexOf(a.parentElement), rows.indexOf(b.parentElement)].sort((x, y) => x - y);
    const c = [a.cellIndex, b.cellIndex].sort((x, y) => x - y);
    if (r[0] < 0) return [b];
    return rows.slice(r[0], r[1] + 1).flatMap((tr) => Array.from(tr.cells).slice(c[0], c[1] + 1));
  }
  const wholeRows = (a, b) => { const l = a.parentElement.cells.length - 1; return between(a.parentElement.cells[0], b.parentElement.cells[l]); };
  const wholeCols = (i, j) => rowsShown().flatMap((tr) => Array.from(tr.cells).slice(Math.min(i, j), Math.max(i, j) + 1));
  function leaveInput() {
    if (table.contains(document.activeElement)) document.activeElement.blur(); // يحفظ ما كُتب في الخانة
    window.getSelection().removeAllRanges();
  }

  let drag = null; // { from, rows } أثناء السحب
  let colAnchor = null;
  body.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const td = e.target.closest('td');
    if (!td || !td.parentElement.hasAttribute('data-id')) return;
    const isRow = td.classList.contains('rn');
    if (!isRow && !usable(td)) return;
    const multi = e.ctrlKey || e.metaKey;
    if (e.shiftKey && anchor && anchor.isConnected && anchor !== td) {
      e.preventDefault(); leaveInput();
      setSel(isRow ? wholeRows(anchor, td) : between(anchor, td));
      return;
    }
    if (isRow || multi) { e.preventDefault(); leaveInput(); }
    if (multi && !isRow && sel.has(td)) { sel.delete(td); td.classList.remove('fx-sel'); refresh(); return; }
    anchor = td; colAnchor = null;
    setSel(isRow ? wholeRows(td, td) : [td], multi);
    if (e.pointerType !== 'touch') drag = { from: td, rows: isRow, last: td }; // باللمس السحب للتمرير
  });
  // بعض المتصفحات تنقل التركيز مع mousedown لا pointerdown
  body.addEventListener('mousedown', (e) => {
    const td = e.target.closest('td');
    if (td && (td.classList.contains('rn') || e.ctrlKey || e.metaKey || (e.shiftKey && sel.size > 1))) e.preventDefault();
  });
  document.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!(e.buttons & 1)) { drag = null; return; }
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const td = hit && hit.closest('td');
    if (!td || td.parentElement.parentElement !== body || td === drag.last || !td.parentElement.hasAttribute('data-id')) return;
    drag.last = td;
    leaveInput();
    table.classList.add('fx-dragging');
    setSel(drag.rows ? wholeRows(drag.from, td) : between(drag.from, td));
  });
  document.addEventListener('pointerup', () => { drag = null; table.classList.remove('fx-dragging'); });
  // الانتقال بلوحة المفاتيح (Tab أو Enter) يحدد الخلية الجديدة
  body.addEventListener('focusin', (e) => {
    const td = e.target.closest('td');
    if (drag || !usable(td) || sel.has(td)) return;
    anchor = td; setSel([td]);
  });
  // رأس العمود يحدد العمود كله
  table.tHead.addEventListener('click', (e) => {
    const th = e.target.closest('th');
    if (!th || !th.dataset.col || e.target.closest('button, .fx-grip')) return;
    const from = e.shiftKey && colAnchor != null ? colAnchor : th.cellIndex;
    if (!e.shiftKey) colAnchor = th.cellIndex;
    leaveInput();
    setSel(wholeCols(from, th.cellIndex), e.ctrlKey || e.metaKey);
    anchor = [...sel][0] || null;
  });

  // ---------- تطبيق التنسيق وحفظه ----------
  const undo = [];
  let queue = Promise.resolve(); // الطلبات بالترتيب: آخر ضغطة هي التي تبقى
  const FIELDS = ['b', 'i', 'u', 'c', 'f', 'a'];
  function send(list) { // list: [{ td, before, after }]
    list.forEach((x) => paint(x.td, x.after));
    refresh();
    const byRow = new Map();
    list.forEach((x) => {
      const id = Number(x.td.parentElement.dataset.id);
      if (!byRow.has(id)) byRow.set(id, {});
      byRow.get(id)[colOf[x.td.cellIndex]] = x.after;
    });
    const entity = list[0].td.parentElement.dataset.entity;
    const data = new URLSearchParams({ _csrf: csrf, changes: JSON.stringify([...byRow].map(([id, cells]) => ({ id, cells }))) });
    setState('جارٍ حفظ التنسيق…');
    queue = queue.then(async () => {
      let error = 'انقطع الاتصال';
      try {
        const res = await fetch(`/admin/report/${entity}/format`, { method: 'POST', body: data, headers: { Accept: 'application/json' }, credentials: 'same-origin' });
        const out = await res.json().catch(() => ({ ok: false, error: 'تعذّر الحفظ' }));
        if (out.ok) { setState('تم حفظ التنسيق ✓'); return; }
        error = out.error || 'تعذّر الحفظ';
      } catch { /* يُعاد الشكل السابق أدناه */ }
      list.forEach((x) => paint(x.td, x.before));
      const i = undo.indexOf(list);
      if (i >= 0) undo.splice(i, 1);
      refresh();
      setState(`لم يُحفظ التنسيق: ${error}`, true);
    });
  }
  function change(patch) { // null = إزالة كل التنسيق
    if (!sel.size) { setState('حدّدي خلية أو أكثر أولاً', true); return; }
    const list = [];
    sel.forEach((td) => {
      if (td.parentElement.hidden) return; // أخفاه الفلتر بعد التحديد
      const before = formats.get(td) || null;
      const next = {};
      if (patch) for (const k of FIELDS) { const v = k in patch ? patch[k] : before && before[k]; if (v) next[k] = v; }
      const after = Object.keys(next).length ? next : null;
      if (JSON.stringify(before) !== JSON.stringify(after)) list.push({ td, before, after });
    });
    if (!list.length) return;
    undo.push(list);
    send(list);
  }
  const every = (k, v) => sel.size > 0 && [...sel].every((td) => { const x = formats.get(td); return !!x && (v ? x[k] === v : !!x[k]); });
  const toggle = (k) => change({ [k]: every(k) ? null : 1 });
  function undoLast() {
    const last = undo.pop();
    if (last) send(last.map((x) => ({ td: x.td, before: x.after, after: x.before })));
  }

  const countEl = bar.querySelector('[data-fx-count]');
  const undoBtn = bar.querySelector('[data-fx-undo]');
  function refresh() {
    bar.querySelectorAll('[data-fx-toggle]').forEach((b) => b.setAttribute('aria-pressed', String(every(b.dataset.fxToggle))));
    bar.querySelectorAll('[data-fx-align]').forEach((b) => b.setAttribute('aria-pressed', String(every('a', b.dataset.fxAlign))));
    undoBtn.disabled = !undo.length;
    countEl.textContent = sel.size > 1 ? `محدد: ${sel.size} خلية` : sel.size ? '' : 'اضغطي على خلية، أو اسحبي لتحديد أكثر من خلية';
  }

  // ---------- لوحة الألوان ----------
  const SHADES = [' فاتح جداً', ' فاتح', ' متوسط', '', ' غامق'];
  const HUES = [
    ['رمادي', 'F2F2F2', 'D9D9D9', 'A6A6A6', '595959', '000000'],
    ['أحمر', 'FDE0DD', 'F8B4AD', 'EF6C60', 'C00000', '7F0000'],
    ['برتقالي', 'FCE4D6', 'F8CBAD', 'F4A26B', 'D9660B', '843C0C'],
    ['أصفر', 'FFF9D6', 'FFF2A8', 'FFE14D', 'FFC000', '7F6000'],
    ['أخضر', 'E2F0D9', 'C6E0B4', '8CC168', '2E7D32', '1B4D1F'],
    ['فيروزي', 'D9F2EF', 'A8E0DA', '4DB8AC', '0F766E', '0B4A45'],
    ['أزرق', 'DDEBF7', 'BDD7EE', '6AA5DC', '1F6FBF', '1F3864'],
    ['بنفسجي', 'E9DDF3', 'D3BDE6', 'A779CC', '7030A0', '3F1A5C'],
    ['وردي', 'FBE0EC', 'F5B8D3', 'E86FA6', 'C2185B', '6D0E34'],
  ];
  let pop = null;
  function closePop() {
    if (!pop) return;
    pop.parentElement.querySelector('[data-fx-open]').setAttribute('aria-expanded', 'false');
    pop.remove(); pop = null;
  }
  bar.querySelectorAll('[data-fx-color]').forEach((box) => {
    const key = box.dataset.fxColor;
    const ink = box.querySelector('.fx-ink');
    let last = store.get(`ink:${key}`) || box.dataset.default;
    const show = () => { ink.style.backgroundColor = `#${last}`; };
    show();
    const pick = (hex) => {
      if (hex) { last = hex; store.set(`ink:${key}`, hex); show(); }
      closePop();
      change({ [key]: hex });
    };
    box.querySelector('[data-fx-apply]').addEventListener('click', () => pick(last));
    const opener = box.querySelector('[data-fx-open]');
    opener.addEventListener('click', () => {
      const wasOpen = pop && pop.parentElement === box;
      closePop();
      if (wasOpen) return;
      pop = document.createElement('div');
      pop.className = 'fx-pop';
      const none = document.createElement('button');
      none.type = 'button'; none.className = 'fx-none';
      none.textContent = key === 'f' ? 'بدون تظليل' : 'لون الخط الأصلي';
      none.addEventListener('click', () => pick(null));
      const grid = document.createElement('div');
      grid.className = 'fx-grid';
      SHADES.forEach((shade, s) => HUES.forEach((h) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'fx-swatch';
        b.title = h[0] === 'رمادي' && s === 4 ? 'أسود' : h[0] + shade;
        b.setAttribute('aria-label', b.title);
        b.style.backgroundColor = `#${h[s + 1]}`;
        b.addEventListener('click', () => pick(h[s + 1]));
        grid.append(b);
      }));
      const more = document.createElement('label');
      more.className = 'fx-more';
      const inp = document.createElement('input');
      inp.type = 'color'; inp.value = `#${last}`;
      inp.addEventListener('change', () => pick(inp.value.slice(1).toUpperCase()));
      more.append(inp, document.createTextNode('ألوان أخرى…'));
      pop.append(none, grid, more);
      box.append(pop);
      opener.setAttribute('aria-expanded', 'true');
    });
  });

  // الضغط على الشريط لا يُفقد الخانة تركيزها
  bar.addEventListener('mousedown', (e) => { if (!e.target.closest('input')) e.preventDefault(); });
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.fxToggle) toggle(b.dataset.fxToggle);
    else if (b.dataset.fxAlign) change({ a: every('a', b.dataset.fxAlign) ? null : b.dataset.fxAlign });
    else if (b.hasAttribute('data-fx-clear')) change(null);
    else if (b === undoBtn) undoLast();
    else if (b.hasAttribute('data-fx-fit')) fitAll();
    else if (b.hasAttribute('data-fx-width-reset')) resetWidths();
  });
  document.addEventListener('click', (e) => { if (pop && e.target.isConnected && !pop.parentElement.contains(e.target)) closePop(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pop) { closePop(); return; }
    const at = document.activeElement;
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || !sel.size || !(at === document.body || table.contains(at) || bar.contains(at))) return;
    const k = { KeyB: 'b', KeyI: 'i', KeyU: 'u' }[e.code]; // بحسب المفتاح لا الحرف، فيعمل مع لوحة المفاتيح العربية
    if (k) { e.preventDefault(); toggle(k); }
  });

  // ---------- عرض الأعمدة ----------
  const W_KEY = `width:${tab}`;
  const MIN = 36; const MAX_FIT = 700;
  const resetBtn = bar.querySelector('[data-fx-width-reset]');
  let cols = null; // عناصر <col> بعد تثبيت العرض
  const widths = ths.map(() => 0);
  const setWidth = (i, w) => { widths[i] = Math.max(colOf[i] ? MIN : 0, Math.ceil(w)); cols[i].style.width = `${widths[i]}px`; };
  const total = () => { table.style.width = `${widths.reduce((s, w) => s + w, 0)}px`; };
  /** يثبّت العرض الحالي لكل الأعمدة حتى يتغير عمود واحد دون أن تتحرك البقية */
  function freeze() {
    if (cols) return;
    const now = ths.map((th) => th.getBoundingClientRect().width);
    const group = document.createElement('colgroup');
    cols = ths.map(() => group.appendChild(document.createElement('col')));
    table.prepend(group);
    now.forEach((w, i) => setWidth(i, w));
    table.classList.add('fx-sized');
    total();
    resetBtn.hidden = false;
  }
  const saveWidths = () => store.set(W_KEY, Object.fromEntries(colOf.map((c, i) => [c, widths[i]]).filter(([c]) => c)));
  function resetWidths() {
    if (!cols) return;
    cols[0].parentElement.remove(); cols = null;
    table.classList.remove('fx-sized');
    table.style.width = '';
    resetBtn.hidden = true;
    store.set(W_KEY, null);
  }
  const ctx = document.createElement('canvas').getContext('2d');
  /** العرض الذي يُظهر محتوى العمود كاملاً */
  function contentWidth(i) {
    const measure = (text, el) => { const s = getComputedStyle(el); ctx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`; return ctx.measureText(text).width; };
    const th = ths[i];
    let w = measure(th.firstChild ? th.firstChild.textContent.trim() : '', th) + 48; // مكان سهم الفلتر
    rowsShown().forEach((tr) => {
      const td = tr.cells[i];
      if (td.classList.contains('post-cell')) { // مربع «مقيّد» ورقم القيد والزر على سطر واحد
        w = Math.max(w, 150 + [...td.querySelectorAll('label, button')].reduce((s, el) => s + measure(el.textContent.trim(), el) + 24, 0));
        return;
      }
      td.querySelectorAll('input[data-cell]:not([type=checkbox]), select').forEach((f) => {
        const text = f.tagName === 'SELECT' ? (f.selectedOptions[0] || {}).textContent || '' : f.value || f.placeholder;
        w = Math.max(w, measure(text, f) + (f.tagName === 'SELECT' ? 40 : f.type === 'date' ? 52 : f.list ? 42 : 22)); // سهم القائمة أو التقويم
      });
      td.querySelectorAll('a, label, button:not(.x), .st, .muted').forEach((el) => { if (!el.closest('.cell-alert')) w = Math.max(w, measure(el.textContent.trim(), el) + 36); });
      if (!td.children.length) w = Math.max(w, measure(td.textContent.trim(), td) + 20);
    });
    return Math.min(MAX_FIT, w);
  }
  function fit(list) {
    freeze();
    list.forEach((i) => setWidth(i, contentWidth(i)));
    total(); saveWidths();
  }
  function fitAll() { fit(colOf.map((c, i) => (c ? i : -1)).filter((i) => i >= 0)); }

  ths.forEach((th, i) => {
    if (!colOf[i]) return;
    const grip = document.createElement('span');
    grip.className = 'fx-grip';
    grip.title = 'اسحبي لتغيير عرض العمود، أو اضغطي مرتين ليتسع لمحتواه';
    th.append(grip);
    let start = null;
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      freeze();
      start = { x: e.clientX, w: widths[i], moved: false };
      grip.setPointerCapture(e.pointerId);
      grip.classList.add('on');
    });
    grip.addEventListener('pointermove', (e) => {
      if (!start) return;
      start.moved = start.moved || e.clientX !== start.x;
      setWidth(i, start.w + (start.x - e.clientX)); // الجدول من اليمين لليسار: السحب لليسار يوسّع
      total();
    });
    const end = () => { if (start && start.moved) saveWidths(); start = null; grip.classList.remove('on'); };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    grip.addEventListener('dblclick', () => fit([i]));
  });

  const savedWidths = store.get(W_KEY);
  if (savedWidths) {
    freeze();
    colOf.forEach((c, i) => { if (c && Number(savedWidths[c]) > 0) setWidth(i, Number(savedWidths[c])); });
    total();
  }
  refresh();
})();
