// فلترة جداول التقرير المالي مثل فلتر Excel: سهم في رأس كل عمود، قائمة قيمه بمربعات اختيار، بحث، وترتيب تصاعدي/تنازلي
(function () {
  'use strict';
  // الصفحة تبقى كما تركتها المشرفة: فلاتر الأعلى (السنة/الشهر/الدار/الصفحة) وفلاتر الأعمدة والترتيب وموضع التمرير
  const PAGE = location.pathname;
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(`xf:${PAGE}:${k}`)); } catch { return null; } },
    set(k, v) { try { if (v == null) localStorage.removeItem(`xf:${PAGE}:${k}`); else localStorage.setItem(`xf:${PAGE}:${k}`, JSON.stringify(v)); } catch { /* التخزين ممتلئ أو ممنوع */ } },
  };
  // (فلاتر الأعلى يتذكرها الخادم: فتح التقرير من القائمة يرجع لآخر فلاتر)

  const tables = document.querySelectorAll('table.xl[data-filterable]');
  if (!tables.length) return;
  const tab = new URLSearchParams(location.search).get('tab') || 'expenses';

  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const EMPTY = '(فارغ)';
  const num = (s) => { const t = String(s).replace(/[,٬\s]/g, '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)); return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null; };

  /** قيمة الخلية كما تراها المشرفة: الحقل المكتوب، أو حالة مربع الاختيار، أو النص */
  function cellValue(td) {
    if (!td) return EMPTY;
    const cb = td.querySelector('input[type=checkbox]');
    const inp = td.querySelector('input:not([type=checkbox]):not([type=hidden]):not([type=file]), select, textarea');
    let v;
    if (inp) v = inp.value || inp.placeholder || '';
    else if (cb && !td.textContent.trim()) v = cb.checked ? 'نعم' : 'لا';
    else v = td.innerText || td.textContent || '';
    if (cb && td.textContent.trim() && /مقيّد/.test(td.textContent)) v = (cb.checked ? 'مقيّد' : 'غير مقيّد') + (inp && inp.value ? ` — ${inp.value}` : '');
    v = norm(v);
    return v || EMPTY;
  }

  tables.forEach((table, ti) => {
    const KEY = `cols:${tab}:${ti}`;
    const headRow = table.tHead && table.tHead.rows[0];
    const body = table.tBodies[0];
    if (!headRow || !body) return;
    const ths = Array.from(headRow.cells);
    const dataRows = () => Array.from(body.rows).filter((tr) => tr.hasAttribute('data-id'));
    const filters = new Map(); // رقم العمود ← Set القيم المسموحة
    const amountCol = ths.findIndex((th) => /^المبلغ|العائد المالي/.test(th.textContent.trim()));

    // شريط الحالة فوق الجدول
    const bar = document.createElement('div');
    bar.className = 'xf-bar';
    bar.hidden = true;
    (table.closest('.sheet-scroll') || table).before(bar);

    let sorted = null; // [رقم العمود، الاتجاه]
    const save = () => store.set(KEY, filters.size || sorted ? { f: [...filters].map(([c, set]) => [c, [...set]]), s: sorted } : null);
    function apply() {
      save();
      let shown = 0; let total = 0; const all = dataRows();
      all.forEach((tr) => {
        let ok = true;
        for (const [ci, set] of filters) { if (!set.has(cellValue(tr.cells[ci]))) { ok = false; break; } }
        tr.hidden = !ok;
        if (ok) { shown++; if (amountCol >= 0) total += num(cellValue(tr.cells[amountCol])) || 0; }
      });
      ths.forEach((th, i) => th.classList.toggle('xf-on', filters.has(i)));
      bar.hidden = !filters.size;
      if (filters.size) {
        bar.innerHTML = '';
        const t = document.createElement('span');
        t.textContent = `مفلتر: ${shown} من ${all.length} سطر` + (amountCol >= 0 ? ` — الإجمالي المعروض: ${total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '');
        const clear = document.createElement('button');
        clear.type = 'button'; clear.className = 'btn btn-sm btn-ghost'; clear.textContent = 'مسح كل الفلاتر';
        clear.addEventListener('click', () => { filters.clear(); apply(); });
        bar.append(t, clear);
      }
    }

    function sortBy(ci, dir) {
      sorted = [ci, dir]; save();
      const rows = dataRows();
      const after = Array.from(body.rows).filter((tr) => !tr.hasAttribute('data-id')); // سطور الإضافة تبقى في الآخر
      rows.sort((a, b) => {
        const x = cellValue(a.cells[ci]); const y = cellValue(b.cells[ci]);
        const nx = num(x); const ny = num(y);
        const c = nx != null && ny != null ? nx - ny : x.localeCompare(y, 'ar', { numeric: true });
        return dir * c;
      });
      rows.forEach((tr) => body.appendChild(tr));
      after.forEach((tr) => body.appendChild(tr));
    }

    let open = null;
    function close() { if (open) { open.remove(); open = null; } }
    document.addEventListener('click', (e) => { if (open && !open.contains(e.target) && !e.target.closest('.xf-btn')) close(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

    function popup(ci, btn) {
      close();
      // القيم المتاحة: حسب الفلاتر الأخرى (مثل Excel)
      const counts = new Map();
      dataRows().forEach((tr) => {
        for (const [oc, set] of filters) { if (oc !== ci && !set.has(cellValue(tr.cells[oc]))) return; }
        const v = cellValue(tr.cells[ci]);
        counts.set(v, (counts.get(v) || 0) + 1);
      });
      const values = [...counts.keys()].sort((a, b) => { const na = num(a); const nb = num(b); return na != null && nb != null ? na - nb : a.localeCompare(b, 'ar', { numeric: true }); });
      const current = filters.get(ci);

      const box = document.createElement('div');
      box.className = 'xf-pop';
      box.setAttribute('role', 'dialog');
      const mk = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text) el.textContent = text; return el; };
      const sortA = mk('button', 'xf-sort', 'ترتيب تصاعدي (أ ← ي، 0 ← 9)'); sortA.type = 'button';
      const sortZ = mk('button', 'xf-sort', 'ترتيب تنازلي (ي ← أ، 9 ← 0)'); sortZ.type = 'button';
      sortA.addEventListener('click', () => { sortBy(ci, 1); close(); });
      sortZ.addEventListener('click', () => { sortBy(ci, -1); close(); });
      const search = mk('input', 'xf-search'); search.type = 'search'; search.placeholder = 'بحث…';
      const list = mk('div', 'xf-list');
      const allLbl = mk('label', 'xf-item xf-all');
      const allCb = mk('input'); allCb.type = 'checkbox';
      allLbl.append(allCb, document.createTextNode(' (تحديد الكل)'));
      list.append(allLbl);
      const items = values.map((v) => {
        const l = mk('label', 'xf-item'); const cb = mk('input'); cb.type = 'checkbox'; cb.value = v;
        cb.checked = !current || current.has(v);
        const txt = mk('span', '', v); const n = mk('span', 'xf-n', String(counts.get(v)));
        l.append(cb, txt, n); list.append(l);
        return { l, cb, v };
      });
      const syncAll = () => { const vis = items.filter((x) => !x.l.hidden); allCb.checked = vis.length > 0 && vis.every((x) => x.cb.checked); };
      syncAll();
      allCb.addEventListener('change', () => items.forEach((x) => { if (!x.l.hidden) x.cb.checked = allCb.checked; }));
      items.forEach((x) => x.cb.addEventListener('change', syncAll));
      search.addEventListener('input', () => {
        const s = norm(search.value);
        items.forEach((x) => { x.l.hidden = !!s && !x.v.includes(s); });
        if (s) items.forEach((x) => { x.cb.checked = !x.l.hidden; });
        syncAll();
      });
      const actions = mk('div', 'xf-actions');
      const ok = mk('button', 'btn btn-sm btn-primary', 'موافق'); ok.type = 'button';
      const clr = mk('button', 'btn btn-sm btn-ghost', 'مسح الفلتر'); clr.type = 'button';
      ok.addEventListener('click', () => {
        const chosen = new Set(items.filter((x) => x.cb.checked).map((x) => x.v));
        if (chosen.size === values.length) filters.delete(ci); else filters.set(ci, chosen);
        apply(); close();
      });
      clr.addEventListener('click', () => { filters.delete(ci); apply(); close(); });
      actions.append(ok, clr);
      box.append(sortA, sortZ, search, list, actions);
      document.body.appendChild(box);
      const r = btn.getBoundingClientRect();
      const w = 260;
      box.style.top = `${window.scrollY + r.bottom + 4}px`;
      box.style.left = `${Math.max(8, Math.min(window.scrollX + r.right - w, window.scrollX + document.documentElement.clientWidth - w - 8))}px`;
      open = box;
      search.focus();
    }

    ths.forEach((th, ci) => {
      if (th.hasAttribute('data-nofilter') || th.classList.contains('rn') || !th.textContent.trim()) return;
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'xf-btn'; b.title = 'فلترة وترتيب'; b.setAttribute('aria-label', `فلترة عمود ${th.textContent.trim()}`);
      b.textContent = '▾';
      b.addEventListener('click', (e) => { e.stopPropagation(); if (open && open.dataset.col === String(ci)) { close(); return; } popup(ci, b); if (open) open.dataset.col = String(ci); });
      th.appendChild(b);
    });

    // استرجاع آخر فلاتر وترتيب لهذا الجدول
    const saved = store.get(KEY);
    if (saved) {
      for (const [c, vals] of saved.f || []) if (ths[c]) filters.set(c, new Set(vals));
      if (saved.s && ths[saved.s[0]]) sortBy(saved.s[0], saved.s[1]);
      if (filters.size) apply();
    }
  });

  // موضع التمرير: يُحفظ عند التمرير ويُسترجع عند الرجوع (إلا إذا كان الرابط يشير لسطر معيّن)
  const scrollers = () => Array.from(document.querySelectorAll('.sheet-scroll'));
  const posKey = `pos:${location.search}`;
  let t = null;
  const remember = () => { clearTimeout(t); t = setTimeout(() => store.set(posKey, { y: window.scrollY, s: scrollers().map((el) => [el.scrollTop, el.scrollLeft]) }), 150); };
  window.addEventListener('scroll', remember, { passive: true });
  scrollers().forEach((el) => el.addEventListener('scroll', remember, { passive: true }));
  window.addEventListener('pagehide', () => { clearTimeout(t); store.set(posKey, { y: window.scrollY, s: scrollers().map((el) => [el.scrollTop, el.scrollLeft]) }); });
  const pos = store.get(posKey);
  if (pos && !location.hash) {
    const restore = () => {
      scrollers().forEach((el, i) => { if (pos.s && pos.s[i]) { el.scrollTop = pos.s[i][0]; el.scrollLeft = pos.s[i][1]; } });
      window.scrollTo(0, pos.y || 0);
    };
    if (document.readyState === 'complete') restore(); else window.addEventListener('load', restore, { once: true });
  }
})();
