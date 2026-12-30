(() => {
  const root = document.querySelector('.shelf');
  if (!root) return;

  const items = [...root.querySelectorAll('.shelf-list .item')];
  const empty = root.querySelector('.shelf-empty');
  const filters = root.querySelector('.shelf-filters');
  const norm = t => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  items.forEach(el => { el.dataset.text = norm(el.dataset.text); });
  root.querySelector('.shelf-controls').hidden = false;

  let medium = '';
  let words = [];

  const apply = () => {
    let shown = 0;
    for (const el of items) {
      el.hidden = !((!medium || el.dataset.medium === medium) &&
                    words.every(w => el.dataset.text.includes(w)));
      if (!el.hidden) shown++;
    }
    empty.hidden = shown > 0;
  };

  filters.addEventListener('click', e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    filters.querySelectorAll('button').forEach(b => b.classList.toggle('is-active', b === btn));
    medium = btn.dataset.value;
    apply();
  });

  root.querySelector('.shelf-search').addEventListener('input', e => {
    words = norm(e.target.value).split(/\s+/).filter(Boolean);
    apply();
  });
})();
