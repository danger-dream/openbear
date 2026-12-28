export function relation({root, fields: f, data, restored, commit, choose, stale, onClear, el, svg, button, menu, label}) {
  const nodes = data.nodes.map((node, i) => ({
    key: node[f.id || 'id'], name: label(node[f.label || 'label']), i, up: [], down: [],
  }));
  const byKey = new Map(nodes.map(n => [n.key, n]));
  const edges = data.edges.map(edge => {
    const a = byKey.get(edge[f.source || 'source']), b = byKey.get(edge[f.target || 'target']);
    a.down.push(b);
    b.up.push(a);
    return {a, b};
  });
  // Assign layers from roots. Cyclic components with no roots get their own seed.
  const columns = [];
  const seeds = nodes.filter(n => !n.up.length);
  function place(queue) {
    for (const seed of queue) seed.depth = 0;
    for (const n of queue) {
      if (!columns[n.depth]) columns[n.depth] = [];
      columns[n.depth].push(n);
      for (const next of n.down) if (next.depth == null) {
        next.depth = n.depth + 1;
        queue.push(next);
      }
    }
  }
  place(seeds);
  for (const n of nodes) if (n.depth == null) place([n]);
  let selected = byKey.get(restored.key);
  if (restored.key != null && !selected) stale();
  let scale = [0.8, 1, 1.25, 1.5, 2].includes(restored.scale) ? restored.scale : 1;
  const tools = el('div', 'row meta');
  const scroll = el('div', 'graph-scroll');
  const plane = el('div', 'graph');
  const details = el('div', 'paths');
  const paths = el('details');
  const index = menu('定位节点', ['定位节点', ...nodes.map(n => n.name)], selected ? selected.i + 1 : 0,
    i => pick(nodes[i - 1]));
  const zoom = menu('缩放', ['80%', '100%', '125%', '150%', '200%'], [0.8, 1, 1.25, 1.5, 2].indexOf(scale), i => {
    scale = [0.8, 1, 1.25, 1.5, 2][i];
    pick(selected);
  });
  tools.append(index, zoom);
  scroll.append(plane);
  root.append(tools, scroll, details, paths);
  paths.append(el('summary', '', `文本路径 · ${edges.length} 条连接`));
  const link = node => button(node.name, () => pick(node), 'link');
  let cursor = 0;
  const more = button('查看更多', page);
  function page() {
    more.remove();
    const end = Math.min(edges.length, cursor + 30);
    for (; cursor < end; cursor++) {
      const {a, b} = edges[cursor];
      const line = el('div', 'row');
      line.append(link(a), ' → ', link(b));
      paths.append(line);
    }
    if (cursor < edges.length) paths.append(more);
  }
  paths.ontoggle = () => { if (paths.open && !cursor) page(); };
  function pick(node) {
    selected = node;
    commit({key: selected?.key ?? null, scale});
    if (!node) choose('', []);
    draw();
  }
  function reach(key) {
    const seen = new Set();
    if (selected) {
      seen.add(selected);
      for (const node of seen) for (const next of node[key]) seen.add(next);
    }
    return seen;
  }
  const count = columns.reduce((max, c) => Math.max(max, c.length), 1);
  const vertical = () => root.clientWidth < columns.length * 160 && count * 124 < columns.length * 160;
  let stacked;
  function draw() {
    stacked = vertical();
    const upstream = reach('up'), downstream = reach('down');
    const width = 112 * scale, height = Math.max(40, 44 * scale);
    const length = stacked ? height : width;
    const breadth = stacked ? width : height;
    const gap = stacked ? 36 : 48;
    const main = columns.length * (length + gap), cross = count * (breadth + (stacked ? 12 : 22)) + 12;
    const w = stacked ? cross : main, h = stacked ? main : cross;
    plane.style.cssText = `width:${w}px;height:${h}px`;
    const drawing = svg('svg', {width: w, height: h, 'aria-hidden': true});
    plane.replaceChildren(drawing);
    for (const column of columns) column.forEach((node, j) => {
      node.start = gap / 2 + node.depth * (length + gap);
      node.middle = (j + .5) * cross / column.length;
      node.x = stacked ? node.middle - width / 2 : node.start;
      node.y = stacked ? node.start + height / 2 : node.middle;
      const control = button(node.name, () => pick(selected === node ? null : node), 'node', selected === node);
      control.title = node.name;
      control.style.cssText = `left:${node.x}px;top:${node.y - height / 2}px;width:${width}px;height:${height}px;font-size:${Math.max(13, 13 * scale)}px`;
      if (selected) control.classList.add(upstream.has(node) ? 'up' : downstream.has(node) ? 'down' : 'faint');
      plane.append(control);
    });
    for (const {a, b} of edges) {
      const up = upstream.has(a) && upstream.has(b), down = downstream.has(a) && downstream.has(b);
      const stroke = down ? 'var(--tone0)' : up ? 'var(--tone1)' : 'currentColor';
      const forward = a.depth < b.depth;
      const x = a.start + length, y = a.middle + (a === b ? 8 : 0);
      const tx = b.start + (forward ? 0 : length), ty = b.middle - (a === b ? 8 : 0);
      const dir = forward ? 1 : -1;
      const d = `M${x} ${y} C${x + 26} ${y} ${tx - dir * 26} ${ty} ${tx} ${ty} M${tx - dir * 6} ${ty - 4} l${dir * 6} 4 l${-dir * 6} 4`;
      drawing.append(svg('path', {d, stroke, transform: stacked ? 'matrix(0 1 1 0 0 0)' : '', fill: 'none', opacity: up || down ? 1 : selected ? .14 : .55, 'stroke-width': up || down ? 2 : 1.5}));
    }
    details.replaceChildren();
    index.selectedIndex = selected ? selected.i + 1 : 0;
    if (selected) {
      details.append(el('b', '', selected.name));
      for (const [set, title, cls] of [[upstream, '上游', 'up'], [downstream, '下游', 'down']]) {
        const line = el('div', 'row');
        line.append(el('span', cls, `${title} ${set.size - 1}`));
        for (const node of set) if (node !== selected) line.append(link(node));
        details.append(line);
      }
      choose(`${selected.name} · 上游 ${upstream.size - 1} · 下游 ${downstream.size - 1}`, [selected.i]);
      scroll.scrollLeft = selected.x - (scroll.clientWidth - width) / 2;
      scroll.scrollTop = selected.y - scroll.clientHeight / 2;
    }
  }
  draw();
  onClear(() => pick(null));
  const observer = new ResizeObserver(() => { if (stacked !== vertical()) draw(); });
  observer.observe(root);
  return () => observer.disconnect();
}
