// صفحة ترحيل الإهلاك: مجاميع البنود والقيود أثناء التعديل، وتقسيمها على قيود، واستبعاد بند، وطي أصوله
import { splitParts, segLines } from './dep-split.mjs';

const form = document.querySelector('[data-dep-form]');
if (form) {
  const $ = (s) => form.querySelector(s);
  const num = (s) => Number(String(s).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/٫/g, '.').replace(/[,٬\s]/g, '')) || 0;
  const fmt = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const groups = Array.from(form.querySelectorAll('[data-dep-group]')).map((head) => {
    const key = head.getAttribute('data-dep-group');
    const rows = Array.from(form.querySelectorAll('[data-dep-of="' + key + '"]'));
    return {
      key, head, rows, name: head.querySelector('b').textContent, use: head.querySelector('[data-dep-use]'), net: head.querySelector('[data-dep-net]'), toggle: head.querySelector('[data-dep-toggle]'),
      amounts: rows.map((r) => r.querySelector('[data-dep-amount]')).filter(Boolean),
      deduct: rows.map((r) => r.querySelector('[data-dep-deduct]')).find(Boolean),
    };
  });
  /** جدول القيود، ورقم القيد بجانب كل أصل */
  const showParts = (used) => {
    form.querySelectorAll('[data-dep-part]').forEach((el) => { el.textContent = ''; });
    const parts = splitParts(used.map((u) => ({ key: u.g.key, n: u.items.length, deduct: u.minus > 0 })));
    $('[data-dep-parts-n]').textContent = String(parts.length);
    $('[data-dep-parts]').replaceChildren(...parts.map((segs, i) => {
      let lines = 0; let debit = 0;
      const names = segs.map((s) => {
        const u = used.find((x) => x.g.key === s.key); const items = u.items.slice(s.from, s.to);
        lines += segLines(s); debit += items.reduce((t, el) => t + num(el.value), 0) + (s.deduct ? u.minus : 0);
        items.forEach((el) => { el.closest('tr').querySelector('[data-dep-part]').textContent = 'القيد ' + (i + 1); });
        return u.g.name + ' (' + (items.length < u.items.length ? items.length + ' من ' + u.items.length : items.length) + ')';
      });
      const tr = document.createElement('tr');
      [(i + 1) + ' من ' + parts.length, names.join('، '), String(lines), fmt(debit)].forEach((t, k) => { const td = document.createElement('td'); td.textContent = t; if (k > 1) td.className = 'num'; tr.append(td); });
      return tr;
    }));
  };
  const sum = () => {
    let net = 0; let debit = 0; const used = [];
    groups.forEach((g) => {
      const items = g.amounts.filter((el) => num(el.value) > 0);
      const total = items.reduce((s, el) => s + num(el.value), 0);
      const on = g.use.checked && total > 0;
      const minus = on && g.deduct ? num(g.deduct.value) : 0;
      g.net.textContent = fmt(on ? total - minus : 0);
      [g.head].concat(g.rows).forEach((r) => r.classList.toggle('dep-off', !g.use.checked));
      if (on) { net += total - minus; debit += total + minus; used.push({ g, items, minus }); }
    });
    $('[data-dep-total]').textContent = fmt(net);
    $('[data-dep-debit]').textContent = fmt(debit);
    showParts(used);
  };
  groups.forEach((g) => g.toggle.addEventListener('click', () => {
    const open = g.toggle.getAttribute('aria-expanded') !== 'true';
    g.toggle.setAttribute('aria-expanded', String(open));
    g.rows.forEach((r) => { r.hidden = !open; });
  }));
  form.addEventListener('input', sum);
  form.addEventListener('change', sum);
  sum();
}
