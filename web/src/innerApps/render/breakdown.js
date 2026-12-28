export function breakdown({root, fields: f, data, restored, commit, choose, stale, onClear, el, svg, button, number, format, label, tone}) {
  const unit = label(f.unit);
  const rows = data.map((row, i) => {
    const name = label(row[f.label]);
    const key = f.id ? row[f.id] : name;
    const value = number(row[f.value]);
    if (!name || !label(key) || value < 0) throw Error('invalid_fields');
    return {i, key, name, value, previous: number(row[f.previous]), children: []};
  });
  const byKey = new Map(rows.map(r => [r.key, r]));
  const top = {name: '全部', key: null, children: [], value: number(f.total)};
  for (const row of rows) {
    const parent = f.parent && data[row.i][f.parent];
    row.parent = parent == null || parent === '' ? top : byKey.get(parent);
    if (!row.parent || (f.parent && byKey.size !== rows.length)) throw Error('invalid_tree');
    row.parent.children.push(row);
  }
  // Check the tree iteratively before building breadcrumbs (including detached cycles).
  const reachable = [top];
  for (const r of reachable) for (const child of r.children) reachable.push(child);
  if (reachable.length !== rows.length + 1) throw Error('invalid_tree');
  for (const row of reachable.reverse()) {
    if (!row.children.length) continue;
    if (row === top || !f.previous) row.children.sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
    row.sum = row.children.reduce((s, child) => s + (child.value ?? 0), 0);
    row.missing = row.children.some(child => child.value == null);
    if (row !== top && row.value == null && !row.missing) row.value = row.sum;
  }
  const lookup = key => byKey.size === rows.length ? byKey.get(key) : null;
  let level = lookup(restored.level) || top;
  if (!level.children.length) level = top;
  // Opening a part also selects it, so the level itself can be asked about.
  let selected = lookup(restored.key);
  if (selected && selected.parent !== level && selected !== level) selected = null;
  if (restored.key != null && !selected) stale();
  // `tiles` is how earlier versions stored the area view.
  let mode = restored.mode === 'area' || (restored.mode == null && restored.tiles === true) ? 'area' :
    f.previous && restored.mode === 'change' ? 'change' : 'size';
  let limit = 8, floor = 0, started = false;
  const share = (amount, sum) => sum && amount != null ? `${(100 * amount / sum).toFixed(1)}%` : '—';
  const signed = value => value == null ? '—' : `${value > 0 ? '+' : ''}${format(value)}`;
  const delta = row => row.value == null || row.previous == null ? null : row.value - row.previous;
  const unlisted = row => row.children.length ? `${row.children.length} 项明细` : '';
  function act(row) {
    if (row.children.length) return open(row);
    selected = selected === row ? (level === top ? null : level) : row;
    update();
  }
  function open(row, focus = 'back') {
    const from = level;
    level = row;
    limit = 8;
    selected = row === top ? null : row;
    update();
    const target = root.querySelector(focus === 'back' && row !== top ? '.back' : `[data-key="${from.i}"]`) || root.querySelector('.part, .block');
    target?.focus({preventScroll: true});
  }
  function update() {
    commit({level: level.key, key: selected?.key ?? null, mode});
    draw();
  }
  // Lay blocks out along the shorter side while that keeps them close to square.
  function pack(items, w, h) {
    const placed = [], scale = w * h / items.reduce((n, item) => n + item.value, 0);
    let x = 0, y = 0, next = 0;
    while (next < items.length) {
      const side = Math.min(w, h);
      let line = [], size = 0, worst = Infinity;
      while (next < items.length) {
        const grown = [...line, items[next]], total = size + items[next].value * scale, depth = total / side;
        const ratio = Math.max(...grown.map(item => { const length = item.value * scale / depth; return Math.max(length / depth, depth / length); }));
        if (line.length && ratio > worst) break;
        line = grown; size = total; worst = ratio; next++;
      }
      const depth = size / side, across = w >= h;
      let at = 0;
      for (const item of line) {
        const length = item.value * scale / depth;
        placed.push({...item, x: across ? x : x + at, y: across ? y + at : y, w: across ? depth : length, h: across ? length : depth});
        at += length;
      }
      if (across) { x += depth; w -= depth; } else { y += depth; h -= depth; }
    }
    return placed;
  }
  function blocks(area, small, list, color, describe) {
    const {sum} = level, sorted = list.filter(row => row.value > 0).sort((a, b) => b.value - a.value);
    const shown = sorted.slice(0, 60), rest = sorted.slice(60);
    const items = shown.map(row => ({row, value: row.value}));
    // Keep the areas honest when there are too many parts to draw one by one.
    if (rest.length) items.push({value: rest.reduce((n, row) => n + row.value, 0)});
    const w = area.clientWidth || 600, h = area.clientHeight || 240;
    const unnamed = list.filter(row => !(row.value > 0));
    for (const {row, x, y, w: width, h: height} of sorted.length ? pack(items, w, h) : []) {
      const block = row ? button('', () => act(row), 'block', selected === row) : el('div', 'block');
      block.style.cssText = `left:${x / w * 100}%;top:${y / h * 100}%;width:${width / w * 100}%;height:${height / h * 100}%;--tone:${row ? color.get(row) : 'var(--muted)'}`;
      const face = el('span', 'face');
      block.append(face);
      area.append(block);
      if (!row) { face.append(el('b', '', `其余 ${rest.length} 项`)); continue; }
      block.dataset.key = row.i;
      block.title = `${row.name} · ${format(row.value, unit)} · ${share(row.value, sum)}`;
      block.setAttribute('aria-label', describe(row));
      if (row.children.length) block.removeAttribute('aria-pressed');
      const name = el('b', '', row.name);
      if (width >= 52 && height >= 34) face.append(name);
      if (width >= 52 && height >= 54) face.append(el('span', '', height >= 74 && width >= 96 ? format(row.value, unit) : share(row.value, sum)));
      if (width >= 96 && height >= 74) face.append(el('span', 'muted', share(row.value, sum)));
      if (row.children.length && width >= 96 && height >= 108) face.append(el('span', 'more', unlisted(row)));
      if (!name.isConnected || name.scrollWidth > name.clientWidth + 1) unnamed.unshift(row);
    }
    if (!unnamed.length) return;
    small.append(el('span', 'muted', '较小的部分'), ...unnamed.sort((a, b) => (b.value ?? -1) - (a.value ?? -1)).slice(0, 12).map(row => {
      const item = button(`${row.name} ${format(row.value, unit)}`, () => act(row), '', selected === row);
      item.style.setProperty('--tone', color.get(row));
      item.prepend(el('i', 'dot'));
      item.setAttribute('aria-label', describe(row));
      return item;
    }));
    if (unnamed.length > 12 || rest.length) small.append(el('span', 'muted', '其余在「按大小」里查看'));
  }
  function draw() {
    const list = level.children.slice(), changes = mode === 'change';
    if (changes) list.sort((a, b) => Math.abs(delta(b) ?? -1) - Math.abs(delta(a) ?? -1));
    const {sum} = level, total = level.value;
    const rest = total == null ? null : total - sum;
    const capacity = Math.max(sum, total ?? 0);
    const used = level.missing ? '已知合计' : total == null || level !== top ? '合计' : '已用';
    const known = list.filter(row => delta(row) != null);
    const moved = known.length === list.length && list.length ? known.reduce((n, row) => n + delta(row), 0) : null;
    const nodes = [];

    if (level !== top) {
      const nav = el('nav', 'trail');
      nav.setAttribute('aria-label', '所在层级');
      nav.append(button('返回上一级', () => open(level.parent), 'back'));
      const path = [];
      for (let r = level; r; r = r.parent) path.unshift(r);
      path.forEach((row, i) => {
        if (i) nav.append(el('span', 'muted', '/'));
        if (row === level) { const here = el('b', '', row.name); here.setAttribute('aria-current', 'location'); nav.append(here); }
        else nav.append(button(row.name, () => open(row), 'link'));
      });
      nodes.push(nav);
    }

    const wrap = el('div', 'parts');
    const figure = el('div', 'figure');
    const arc = svg('svg', {viewBox: '0 0 160 160', class: 'donut', 'aria-hidden': true});
    const ring = {cx: 80, cy: 80, r: 66, fill: 'none', 'stroke-width': 17, pathLength: 100};
    arc.append(svg('circle', {...ring, stroke: 'var(--track)'}));
    const center = el('div', 'center');
    figure.append(arc, center);
    const segments = new Map();
    // Moving over a row or a segment reads its share in the middle of the ring.
    function read(row) {
      center.replaceChildren(el('small', 'muted', row ? row.name : used),
        el('b', '', row ? share(row.value, sum) : format(sum)), el('small', 'muted', row ? `占${used}` : unit));
      for (const [key, node] of segments) node.setAttribute('stroke-width', key === row ? 22 : 17);
    }
    const resting = () => read(selected?.parent === level ? selected : null);

    const facts = el('div', 'facts');
    const figures = el('div', 'figures');
    figures.append(el('b', '', `${used} ${format(sum, unit)}`));
    const fact = value => figures.append(el('span', 'muted', value));
    if (level === top && total != null) {
      fact(`共 ${format(total, unit)}`);
      if (!level.missing && rest >= 0) fact(`剩余 ${format(rest, unit)}`);
    } else if (level !== top) {
      if (top.sum) fact(`占全部 ${share(sum, top.sum)}`);
      if (rest > 0 && !level.missing) fact(`未列出 ${format(rest, unit)}`);
    }
    if (rest < 0) fact('明细之和超过总量，请核对口径');
    if (level.missing) fact('有缺测，只统计已知项');
    if (f.previous && moved != null) fact(`较前期 ${signed(moved)}${unit ? ' ' + unit : ''}`);
    facts.append(figures);
    const tabs = el('div', 'segmented');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', '查看方式');
    for (const [key, name, hint, path] of [
      ['size', '按大小', '从大到小列出，看各占多少', 'M2.5 4h11M2.5 8h7.5M2.5 12h4.5'],
      ['area', '按面积', '画成方块，方块越大占得越多', 'M2.5 2.5h11v11h-11zM8.5 2.5v11M8.5 8.5h5'],
      ['change', '按变化', '看比前期多了还是少了', 'M5 13V3M2.8 5.2 5 3l2.2 2.2M11 3v10M8.8 10.8 11 13l2.2-2.2']]) {
      if (key === 'change' && !f.previous) continue;
      const tab = button('', () => {
        mode = key;
        update();
        root.querySelector('.segmented [aria-pressed=true]').focus({preventScroll: true});
      }, '', mode === key);
      const icon = svg('svg', {viewBox: '0 0 16 16', 'aria-hidden': true});
      icon.append(svg('path', {d: path}));
      tab.title = hint;
      tab.append(icon, name);
      tabs.append(tab);
    }
    facts.append(tabs);

    const nested = list.some(row => row.children.length);
    // Colours follow the part, not its position, so reordering keeps them.
    const color = new Map(level.children.map((row, i) => [row, tone(i)]));
    const describe = row => `${row.name}，${format(row.value, unit)}，占${used} ${share(row.value, sum)}${f.previous ? `，变化 ${signed(delta(row))}` : ''}${row.children.length ? `，进入查看 ${unlisted(row)}` : ''}`;
    const ranked = el('div', 'ranked');
    ranked.classList.toggle('nested', nested);
    ranked.classList.toggle('paired', !!f.previous);
    ranked.classList.toggle('changes', changes);
    const labels = el('div', 'part labels muted');
    labels.append(el('span', 'name', '名称'), el('span', 'track-label', changes ? '减少 ← → 增加' : ''),
      el('span', 'num', changes ? '前期 → 本期' : '占比'), el('span', 'num', changes ? '' : '数值'));
    if (f.previous) labels.append(el('span', 'num', '变化'));
    ranked.append(labels);
    const furthest = Math.max(...list.map(row => Math.abs(delta(row) ?? 0)), 0);
    let offset = 0;
    for (const row of level.children) {
      const part = capacity ? (row.value || 0) / capacity * 100 : 0;
      if (!part) continue;
      const segment = svg('circle', {...ring, stroke: color.get(row), 'stroke-dasharray': `${part - Math.min(.45, part / 8)} 100`, 'stroke-dashoffset': -offset});
      offset += part;
      segment.onclick = () => act(row);
      segment.onpointerenter = () => read(row);
      segment.onpointerleave = resting;
      segments.set(row, segment);
      arc.append(segment);
    }
    list.forEach((row, i) => {
      if (i >= limit && row !== selected) return;
      const item = button('', () => act(row), 'part', selected === row);
      item.dataset.key = row.i;
      item.style.setProperty('--tone', color.get(row));
      item.onpointerenter = () => read(row);
      item.onpointerleave = resting;
      const track = el('span', `track${changes ? ' both' : ''}`), bar = el('span'), change = delta(row);
      if (changes) {
        const reach = furthest && change != null ? Math.abs(change) / furthest * 50 : 0;
        bar.style.cssText = `width:${reach}%;margin-left:${change < 0 ? 50 - reach : 50}%`;
      } else bar.style.width = `${sum ? (row.value || 0) / sum * 100 : 0}%`;
      track.append(bar);
      const name = el('b', 'name', row.name);
      name.title = row.name;
      name.prepend(el('i', 'dot'));
      item.append(name, track, el('span', 'num muted', changes ? `${format(row.previous)} → ${format(row.value)}` : share(row.value, sum)),
        el('span', 'num value', changes ? '' : format(row.value, unit)));
      if (f.previous) item.append(el('span', 'num delta', signed(change)));
      if (nested) item.append(el('span', 'more', unlisted(row)));
      item.setAttribute('aria-label', describe(row));
      if (row.children.length) item.removeAttribute('aria-pressed');
      ranked.append(item);
    });
    if (list.length > limit) ranked.append(button(`显示其余 ${list.length - limit} 项`, () => { limit += 30; draw(); }, 'link'));
    if (mode === 'area') {
      const area = el('div', 'area'), small = el('div', 'area-rest');
      nodes.push(facts, el('div', 'area-hint muted', `方块越大，占得越多。全部方块合起来是${used === '合计' ? '' : used} ${format(sum, unit)}。`), area, small);
      root.replaceChildren(...nodes);
      blocks(area, small, list, color, describe);
    } else {
      const side = el('div', 'side');
      side.append(facts, ranked);
      wrap.append(figure, side);
      nodes.push(wrap);
      root.replaceChildren(...nodes);
    }
    // Moving between levels keeps the surrounding conversation still.
    floor = Math.max(floor, Math.min(root.offsetHeight, 520));
    root.style.minHeight = `${floor}px`;
    resting();
    if (selected) {
      const scope = selected === level ? level.parent : level;
      const ratio = share(selected.value ?? selected.sum, scope.sum);
      choose(`${selected.name} · ${format(selected.value ?? selected.sum, unit)}${ratio === '—' ? '' : ` · 占${scope === top ? (total == null ? '合计' : '已用') : scope.name} ${ratio}`}`, [selected.i]);
    } else if (started) choose('', []);
  }
  onClear(() => { selected = null; update(); });
  let width = 0;
  const observer = new ResizeObserver(() => {
    if (Math.abs(root.clientWidth - width) < 2) return;
    width = root.clientWidth;
    floor = 0;
    root.style.minHeight = '';
    // Block proportions depend on the shape of the space they fill.
    if (started && mode === 'area' && !root.contains(root.getRootNode().activeElement)) draw();
  });
  observer.observe(root);
  draw();
  started = true;
  return () => observer.disconnect();
}
