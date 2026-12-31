(() => {
  const root = document.querySelector('.shelf');
  if (!root) return;

  const items = [...root.querySelectorAll('.shelf-list .item')];
  const empty = root.querySelector('.shelf-empty');
  const norm = t => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  items.forEach(el => { el.dataset.text = norm(el.dataset.text); });
  root.querySelector('.shelf-controls').hidden = false;

  root.querySelector('.shelf-search').addEventListener('input', e => {
    const words = norm(e.target.value).split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const el of items) {
      el.hidden = !words.every(w => el.dataset.text.includes(w));
      if (!el.hidden) shown++;
    }
    empty.hidden = shown > 0;
  });
})();
