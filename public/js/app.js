(function () {
  'use strict';
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

  // القائمة الجانبية على الجوال: زر القائمة يفتحها، والضغط خارجها أو Esc يغلقها
  const setNav = (open) => {
    document.body.classList.toggle('nav-open', open);
    $$('.nav-toggle').forEach((b) => b.setAttribute('aria-expanded', String(open)));
  };
  $$('[data-toggle-nav]').forEach((b) => b.addEventListener('click', () => setNav(!document.body.classList.contains('nav-open'))));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setNav(false); });
  // العنصر النشط يظهر في القائمة دون تمرير
  const act = $('.sidebar .nav a.active');
  if (act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest' });

  // زر «تعديل» في سطر جدول: يُظهر سطر النموذج الذي بعده ويخفيه
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-toggle-next]');
    if (!b) return;
    const row = b.closest('tr');
    // data-toggle-next="tbody": يفتح/يطوي مجموعة الصفوف (tbody) التالية، مثل تفاصيل الدور في ملخص الموازنة
    const next = b.dataset.toggleNext === 'tbody' ? b.closest('tbody')?.nextElementSibling : row && row.nextElementSibling;
    if (!next) return;
    next.hidden = !next.hidden;
    b.setAttribute('aria-expanded', String(!next.hidden));
    if (!next.hidden) { const f = $('select, input:not([type=hidden])', next); if (f) f.focus(); }
  });
  // فئة الحالة «طفلة ثم بالغة»: تظهر خانة تاريخ البلوغ
  $$('[data-split-select]').forEach((s) => {
    const form = s.closest('form');
    const box = form && $('[data-split-date]', form);
    if (!box) return;
    s.addEventListener('change', () => { box.hidden = s.value !== 'split'; if (!box.hidden) $('input', box).focus(); });
  });
  // صفحة مشتركة بين المشرفات (التسويات البنكية): تتحدث تلقائياً لما تغيّر أي مشرفة شيئاً فيها
  const live = $('[data-live-stamp]');
  if (live && window.fetch) {
    let stamp = live.getAttribute('data-live-stamp');
    let busy = false;
    // لا نعيد تحميل الصفحة وسط كتابة أو اختيار ملف: نعرض زر تحديث بدلاً من ذلك
    const typing = () => {
      const a = document.activeElement;
      return (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== 'submit')
        || $$('input[type=file]').some((f) => f.files && f.files.length);
    };
    const check = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const r = await fetch(live.getAttribute('data-live-url'), { headers: { Accept: 'application/json' }, cache: 'no-store' });
        if (r.ok) {
          const j = await r.json();
          if (j.stamp && j.stamp !== stamp) {
            stamp = j.stamp;
            live.hidden = false;
            if (typing()) {
              live.innerHTML = '<span>تحدّثت هذه التسوية (رُفع ملف أو تغيّر تصنيف). </span>';
              const b = document.createElement('button'); b.type = 'button'; b.className = 'btn btn-sm btn-primary'; b.textContent = 'عرض النتائج الجديدة';
              b.addEventListener('click', () => location.reload());
              live.append(b);
            } else {
              live.textContent = 'تحدّثت هذه التسوية — جاري عرض النتائج الجديدة…';
              setTimeout(() => location.reload(), 600);
            }
          }
        }
      } catch { /* انقطاع مؤقت: نحاول في المرة القادمة */ }
      busy = false;
    };
    setInterval(check, 15000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  }

  // زر «رجوع للصفحة السابقة» (صفحة الخطأ)
  $$('[data-history-back]').forEach((b) => b.addEventListener('click', () => { if (history.length > 1) history.back(); else location.href = '/'; }));

  // رابط يشير إلى مربع مطوي (details): يُفتح بعد الحفظ والرجوع إليه
  try {
    const t = location.hash && document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (t && t.tagName === 'DETAILS') t.open = true;
  } catch { /* رابط غير صالح */ }

  // مربعات قابلة للطي: سهم على يسار العنوان يخفي المحتوى ويظهره، والحالة تُحفظ على هذا الجهاز
  const CHEVRON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  $$('[data-collapsible]').forEach((card) => {
    const head = $('h2', card);
    if (!head) return;
    const body = document.createElement('div');
    body.className = 'collapse-body';
    // العنوان داخل رأس المربع (مع أزرار): يُخفى ما بعد الرأس وتبقى الأزرار ظاهرة
    const top = head.parentElement !== card && head.parentElement.parentElement === card ? head.parentElement : head;
    while (top.nextSibling) body.appendChild(top.nextSibling);
    card.appendChild(body);
    top.classList.add('collapse-head');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'collapse-btn';
    btn.innerHTML = CHEVRON;
    head.classList.add('collapse-head');
    head.appendChild(btn);
    const key = 'collapse:' + location.pathname + ':' + (card.id || head.textContent.trim().slice(0, 30));
    let saved = null;
    try { saved = localStorage.getItem(key); } catch { /* التخزين غير متاح */ }
    const set = (collapsed, save) => {
      card.classList.toggle('collapsed', collapsed);
      btn.setAttribute('aria-expanded', String(!collapsed));
      btn.title = collapsed ? 'إظهار' : 'إخفاء';
      if (save) { try { localStorage.setItem(key, collapsed ? '1' : '0'); } catch { /* */ } }
    };
    set(saved === null ? card.hasAttribute('data-collapsed') : saved === '1', false);
    head.addEventListener('click', (e) => { if (e.target.closest('a, form, input, select, textarea') && !e.target.closest('.collapse-btn')) return; set(!card.classList.contains('collapsed'), true); });
  });

  // تأكيد قبل الإجراءات الحساسة
  document.addEventListener('submit', (e) => {
    // التأكيد على النموذج، أو على الزر الذي أرسله (مثل زر "رجوع للمحسوب")
    const src = e.submitter && e.submitter.hasAttribute('data-confirm') ? e.submitter : e.target;
    const msg = src.getAttribute && src.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) e.preventDefault();
  }, true);

  // طباعة الصفحة (سند اشتراك العضوية)
  $$('[data-print]').forEach((b) => b.addEventListener('click', () => window.print()));
  // سند العضوية: إظهار بيانات الشيك/التحويل إلا في النقد
  $$('[data-mv-form]').forEach((form) => {
    const sync = () => { const m = $('[data-mv-method]:checked', form); const box = $('[data-mv-bank]', form); if (box) box.hidden = !!m && m.value === 'cash'; };
    $$('[data-mv-method]', form).forEach((r) => r.addEventListener('change', sync));
    sync();
  });

  // الموازنة: "+ إضافة تصنيف…" يطلب اسم التصنيف ويضيفه للقائمة (يُحفظ مع البند)
  $$('[data-cat-select]').forEach((sel) => {
    let prev = sel.value;
    sel.addEventListener('change', () => {
      if (sel.value !== '__new') { prev = sel.value; return; }
      const name = (window.prompt('اسم التصنيف الجديد:') || '').trim().replace(/\s+/g, ' ').slice(0, 100);
      if (!name) { sel.value = prev; return; }
      let opt = [...sel.options].find((o) => o.value === name);
      if (!opt) { opt = new Option(name, name); sel.insertBefore(opt, sel.querySelector('option[value="__new"]')); }
      sel.value = name; prev = name;
    });
  });

  // الموازنة: البند يُعرض للقراءة، وزر "تعديل" يفتح خاناته ويُظهر زر الحفظ
  $$('[data-bl-row]').forEach((tr) => {
    const edit = $('[data-bl-edit]', tr); const save = $('[data-bl-save]', tr);
    if (!edit || !save) return;
    edit.addEventListener('click', () => {
      tr.classList.remove('bl-locked');
      $$('input[readonly], select[disabled]', tr).forEach((el) => { el.readOnly = false; el.disabled = false; });
      save.hidden = false; edit.hidden = true;
      const first = $('input[name="item"]', tr); if (first) first.focus();
    });
  });

  // إرسال الفلاتر تلقائياً عند التغيير
  $$('[data-autosubmit]').forEach((el) => el.addEventListener('change', () => {
    if (el.form) el.form.submit();
  }));

  $$('[data-confirm-zip]').forEach((a) => a.addEventListener('click', (e) => {
    const n = Number(a.getAttribute('data-confirm-zip'));
    if (n > 200 && !window.confirm(`سيتم تنزيل ملفات ${n} إرسال في ملف مضغوط واحد، وقد يستغرق ذلك وقتاً. متابعة؟`)) e.preventDefault();
  }));

  // توليد كلمة مرور مؤقتة سهلة القراءة
  $$('[data-generate-password]').forEach((b) => b.addEventListener('click', () => {
    const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const arr = new Uint32Array(10);
    crypto.getRandomValues(arr);
    const pw = Array.from(arr, (n) => chars[n % chars.length]).join('');
    const input = b.parentElement.querySelector('[data-password]');
    input.value = pw;
    input.select();
  }));

  // تعطيل اختيار الفروع عند اختيار دور المشرف
  const picker = $('[data-branch-picker]');
  if (picker) {
    const sync = () => {
      const role = $('[data-role]:checked');
      picker.classList.toggle('disabled', !!role && role.value === 'admin');
    };
    $$('[data-role]').forEach((r) => r.addEventListener('change', sync));
    sync();
  }

  // التنقل بين الملفات بلوحة المفاتيح في العارض (الاتجاه من اليمين لليسار)
  const prev = $('[data-key-prev]');
  const next = $('[data-key-next]');
  if (prev || next) {
    document.addEventListener('keydown', (e) => {
      if (/input|textarea|select/i.test(e.target.tagName)) return;
      if (e.key === 'ArrowLeft' && next) location.href = next.href;
      if (e.key === 'ArrowRight' && prev) location.href = prev.href;
    });
  }

  // ---------------- نموذج الرفع ----------------
  const form = $('[data-upload-form]');
  if (!form) return;
  const maxBytes = Number(form.dataset.maxMb) * 1024 * 1024;
  const maxFiles = Number(form.dataset.maxFiles);
  const allowed = form.dataset.accept.split(',');
  const list = $('[data-file-list]', form);
  const errorBox = $('[data-upload-error]', form);
  const dz = $('[data-dropzone]', form);
  const submit = $('[data-submit]', form);
  const submitLabel = submit.lastChild;
  const progress = $('[data-progress]', form);
  const bar = $('[data-progress-bar]', form);
  const ptext = $('[data-progress-text]', form);
  const selected = [];

  const fmtSize = (b) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} ك.ب` : `${(b / 1024 / 1024).toFixed(1)} م.ب`);
  const extOf = (n) => { const i = n.lastIndexOf('.'); return i < 0 ? '' : n.slice(i).toLowerCase(); };
  const problemOf = (f) => {
    if (!allowed.includes(extOf(f.name))) return 'نوع غير مسموح';
    if (f.size === 0) return 'ملف فارغ';
    if (f.size > maxBytes) return `أكبر من ${form.dataset.maxMb} م.ب`;
    return null;
  };
  const kindIcon = (n) => {
    const e = extOf(n);
    if (e === '.pdf') return '📄';
    if (['.xlsx', '.xls', '.xlsm', '.csv'].includes(e)) return '📊';
    return '🖼️';
  };

  function showError(msg) {
    errorBox.hidden = !msg;
    errorBox.querySelector('span').textContent = msg || '';
    if (msg) errorBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function render() {
    list.replaceChildren();
    list.hidden = selected.length === 0;
    selected.forEach((f, i) => {
      const li = document.createElement('li');
      const p = problemOf(f);
      if (p) li.className = 'bad';
      const icon = document.createElement('span'); icon.textContent = kindIcon(f.name);
      const name = document.createElement('span'); name.className = 'name'; name.textContent = f.name; name.title = f.name;
      const size = document.createElement('span'); size.className = 'muted small'; size.textContent = fmtSize(f.size);
      li.append(icon, name, size);
      if (p) { const err = document.createElement('span'); err.className = 'err'; err.textContent = p; li.append(err); }
      const rm = document.createElement('button');
      rm.type = 'button'; rm.title = 'إزالة'; rm.textContent = '✕';
      rm.addEventListener('click', () => { selected.splice(i, 1); render(); });
      li.append(rm);
      list.append(li);
    });
    submitLabel.textContent = selected.length ? ` رفع ${selected.length} ملف` : ' رفع الملفات';
    form.dispatchEvent(new CustomEvent('files-changed', { detail: selected.slice() }));
  }

  function add(files) {
    for (const f of files) {
      if (!selected.some((s) => s.name === f.name && s.size === f.size && s.lastModified === f.lastModified)) selected.push(f);
    }
    showError('');
    render();
    form.dispatchEvent(new CustomEvent('files-added', { detail: Array.from(files) }));
  }

  $$('[data-file-input]', form).forEach((input) => input.addEventListener('change', () => {
    add(Array.from(input.files));
    input.value = '';
  }));

  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', (e) => add(Array.from((e.dataTransfer && e.dataTransfer.files) || [])));
  // منع المتصفح من فتح الملف إذا أُفلت خارج المنطقة
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!form.reportValidity()) return;
    if (!selected.length) return showError('أرفق ملفاً واحداً على الأقل');
    if (selected.length > maxFiles) return showError(`الحد الأقصى ${maxFiles} ملفاً في المرة الواحدة`);
    const bad = selected.find(problemOf);
    if (bad) return showError(`أزل الملفات غير الصالحة أولاً: ${bad.name}`);

    const fd = new FormData(form);
    fd.delete('files');
    selected.forEach((f) => fd.append('files', f, f.name));

    const xhr = new XMLHttpRequest();
    xhr.open('POST', form.action);
    xhr.setRequestHeader('Accept', 'application/json');
    submit.disabled = true;
    progress.hidden = false;
    showError('');
    xhr.upload.addEventListener('progress', (ev) => {
      if (!ev.lengthComputable) return;
      const pct = Math.round((ev.loaded / ev.total) * 100);
      bar.style.width = pct + '%';
      ptext.textContent = pct < 100 ? `جارٍ الرفع… ${pct}%` : 'جارٍ التحقق والحفظ…';
    });
    const done = (msg) => { submit.disabled = false; progress.hidden = true; bar.style.width = '0'; showError(msg); };
    xhr.addEventListener('load', () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (_) { /* ignore */ }
      if (data && data.ok) { ptext.textContent = 'تم ✓'; location.href = data.redirect; return; }
      // رفع مكرر: يظهر خيار "أرفعها رغم التكرار"
      const dup = $('[data-dup-confirm]', form);
      if (dup && data && data.duplicate) dup.hidden = false;
      done((data && data.error) || 'حدث خطأ أثناء الرفع، حاول مرة أخرى');
    });
    xhr.addEventListener('error', () => done('انقطع الاتصال أثناء الرفع. تحقق من الإنترنت وحاول مرة أخرى.'));
    xhr.send(fd);
  });
})();
