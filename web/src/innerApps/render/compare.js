export function compare({root, meta = [], parseCellValue, fields: f, data, restored, commit, choose, stale, onClear, el, svg, button, menu, number, format, label}) {
  const metrics = f.metrics;
  const units = f.units || f.unit;
  const unit = key => label(typeof units === 'object' ? units?.[key] : units);
  if (f.columns !== undefined) return mixed(f.columns);
  if (!Array.isArray(metrics) || !metrics.length || metrics.some(m => typeof m !== 'string')) throw Error('invalid_fields');
  const rows = data.map((row, i) => ({row, i, name: label(row[f.label]), key: row[f.id || f.label]}));
  const byKey = new Map(rows.map(r => [r.key, r]));
  let selected = byKey.size === rows.length ? byKey.get(restored.key) : null;
  if (restored.key != null && !selected) stale();
  let metric = metrics.includes(restored.metric) ? restored.metric : metrics[0];
  let asc = restored.asc === true;
  let limit = 8;
  const tools = el('div', 'row meta');
  const list = el('div');
  const filter = el('input', 'filter');
  filter.type = 'search';
  filter.placeholder = '筛选名称';
  filter.setAttribute('aria-label', filter.placeholder);
  filter.maxLength = 120;
  filter.value = typeof restored.filter === 'string' ? restored.filter.slice(0, 120) : '';
  filter.oninput = change;
  const order = button('', () => { asc = !asc; change(); });
  const sorting = menu('排序指标', metrics, metrics.indexOf(metric), index => { metric = metrics[index]; change(); });
  tools.append(filter, sorting, order);
  root.append(tools, list);
  function change() {
    limit = 8;
    draw();
    commit({metric, asc, filter: filter.value, key: selected?.key ?? null});
  }
  function draw() {
    order.textContent = asc ? '升序 ↑' : '降序 ↓';
    const needle = filter.value.trim().toLowerCase();
    const visible = rows.filter(r => r.name.toLowerCase().includes(needle));
    if (selected && !visible.includes(selected)) {
      selected = null;
      choose('', []);
    }
    visible.sort((a, b) => {
      const x = number(a.row[metric]), y = number(b.row[metric]);
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      return asc ? x - y : y - x;
    });
    const extents = new Map();
    for (const key of metrics) {
      let min = Infinity, max = -Infinity;
      for (const {row} of visible) {
        if (number(row[key]) == null) continue;
        min = Math.min(min, row[key]);
        max = Math.max(max, row[key]);
      }
      extents.set(key, {min, max});
    }
    list.replaceChildren();
    if (!visible.length) list.append(el('div', 'muted', '没有符合条件的记录'));
    const keys = [metric, ...metrics.filter(key => key !== metric)];
    visible.forEach((entry, index) => {
      if (index >= limit && selected !== entry) return;
      const {row, name, i} = entry;
      const item = button('', () => {
        selected = selected === entry ? null : entry;
        if (!selected) choose('', []);
        change();
      }, 'compare', selected === entry);
      const title = el('b', 'name', name);
      title.prepend(el('span', 'muted index', `${index + 1}.`));
      item.append(title);
      const details = el('span', 'row secondary');
      for (const key of keys) {
        const {min, max} = extents.get(key);
        const value = number(row[key]);
        const cell = el('span', 'metric', `${key} ${format(value, unit(key))}`);
        if (min !== max && (value === min || value === max)) cell.append(el('small', value === min ? 'low' : 'high', value === min ? '最低' : '最高'));
        if (key === metric) item.append(cell);
        else details.append(cell);
      }
      const {min, max} = extents.get(metric);
      const value = number(row[metric]);
      if (value != null) {
        const track = el('span', 'track');
        const bar = el('span');
        const span = Math.max(0, max) - Math.min(0, min);
        bar.style.marginLeft = `${span ? 100 * (Math.min(0, value) - Math.min(0, min)) / span : 0}%`;
        bar.style.width = `${span ? 100 * Math.abs(value) / span : 0}%`;
        track.append(bar);
        item.append(track);
      }
      if (details.childElementCount) {
        if (details.childElementCount > 2 && selected !== entry) details.append(el('span', 'more-metrics', `另 ${details.childElementCount - 2} 项`));
        item.append(details);
      }
      list.append(item);
      if (selected === entry) choose(`${name} · ${metric} ${format(value, unit(metric))}`, [i]);
    });
    if (visible.length > limit) list.append(button(`更多 · 共 ${visible.length} 项`, () => { limit += 30; draw(); }));
  }
  draw();
  onClear(() => { selected = null; choose('', []); change(); });

  // Also embedded verbatim in the editable page and the standalone copy.
  function mixed(columns) {
    if (!Array.isArray(columns) || !columns.length || columns.some(k => typeof k !== 'string' || !k) ||
      new Set(columns).size !== columns.length) throw Error('invalid_columns');
    const primary = columns.includes(f.label) ? columns.indexOf(f.label) : 0;
    const cell = (i, j) => Object.prototype.hasOwnProperty.call(data[i], columns[j]) ? data[i][columns[j]] : null;
    const indices = data.map((_, i) => i);
    const text = value => value == null ? '—' : value === '' ? '""' : String(value);
    const width = value => value.slice(0, 64).replace(/[^\x00-\x7f]/g, 'xx').length;
    // A blank grouping cell may inherit its neighbour's meaning. Keep the
    // original blocks (including any totals) intact, and locate, not filter.
    const summary = /(?:小计|合计|总计|汇总|总和|平均值?)(?:$|[：:\s（(])|^(?:grand total|total|subtotal|average)\b/i;
    const grouped = indices.some(i => columns.some((_, j) => {
      const v = cell(i, j);
      if (j === 0 || j === primary) return v == null || (typeof v === 'string' && (!v.trim() || summary.test(v.trim())));
      return typeof v === 'string' && /^(?:小计|合计|总计|汇总|总和|grand total|total|subtotal)[:：]?$/i.test(v.trim());
    }));
    const collator = new Intl.Collator('zh-CN', {numeric: true});
    const info = columns.map((key, j) => {
      const types = new Set(), distinct = new Set();
      let short = true, max = width(key), quantity = false;
      for (const i of indices) {
        const v = cell(i, j);
        if (v != null) types.add(typeof v);
        const s = text(v);
        max = Math.max(max, width(s));
        if (s.length > 24 || /[\r\n]/.test(s)) short = false;
        if (typeof v === 'string' && /^\s*[+-]?[\d.,]+\s*(?:[%¥$€]|[a-z]+|元|万|亿|天|秒|小时|分钟)$/i.test(v)) quantity = true;
        if (distinct.size <= 8) distinct.add(v);
      }
      const numeric = types.size === 1 && types.has('number');
      const suffix = numeric && metrics?.includes(key) ? unit(key) : '';
      const title = suffix ? `${key} (${suffix})` : key;
      function display(v) {
        if (typeof v === 'string' && (v === '—' || v === '""' ||
          (types.size > 1 && /^(?:是|否|true|false|[+-]?[\d.eE]+)$/.test(v)))) return JSON.stringify(v);
        if (typeof v === 'boolean') return v ? '是' : '否';
        return text(v);
      }
      // Sort comparable quantities without changing the original strings in a saved table.
      let values;
      if (!grouped && types.size === 1 && types.has('string') && parseCellValue) {
        const parsed = indices.map(i => parseCellValue(cell(i, j)));
        const families = new Set(parsed.filter(p => p.kind === 'numeric').map(p => p.family));
        if (families.size === 1 && !parsed.some(p => p.kind === 'text')) values = parsed.map(p => p.value);
        if (families.size > 1) quantity = true;
      }
      const sortable = !grouped && types.size === 1 && (!quantity || values) && distinct.size > 1;
      // One choice per column with a handful of repeated values: these combine.
      const choices = !grouped && !numeric && short && distinct.size > 1 && distinct.size <= 8 &&
        distinct.size < indices.length ? [...distinct] : null;
      const headingWidth = Math.min(220, width(title) * 7.5 + (sortable ? 42 : 24));
      const preferred = Math.max(78, headingWidth, Math.min(252, 24 + max * 7.5));
      const compact = short && width(title) + max <= 32;
      return {j, key, title, numeric, display, values, sortable, choices, compact, preferred: Math.ceil(preferred)};
    });
    const tableWidth = info.reduce((total, c) => total + c.preferred, 40);
    const facets = info.filter(c => c.choices).slice(0, 5);
    const sorts = info.filter(c => c.sortable).flatMap(c => [{j: c.j, direction: 1, title: `${c.key} ↑`}, {j: c.j, direction: -1, title: `${c.key} ↓`}]);
    const names = indices.map(i => info[primary].display(cell(i, primary)).replace(/\s+/g, ' '));
    const whole = value => Number.isSafeInteger(value) && value >= 0;
    const roomy = () => getComputedStyle(root).getPropertyValue('--ia-page-size').trim() === '24';
    const paged = indices.length > 12;
    let spacious = roomy();
    let custom = [10, 20, 50, 100].includes(restored.size) ? restored.size : 0;
    let page = whole(restored.page) && Array.isArray(restored.picked) ? restored.page : 0;
    let sort = sorts.find(s => s.j === restored.sort?.[0] && s.direction === restored.sort?.[1]) || null;
    // The chat accepts 100 records and 24,000 characters at a time. Stop there
    // while ticking, not with a refusal after the question has been written.
    const picked = new Set(), weights = new Map();
    let weight = 0, refused = '';
    function pick(i) {
      if (picked.has(i)) return;
      if (!weights.has(i)) weights.set(i, JSON.stringify(columns.map((key, j) => [key, cell(i, j)])).length);
      if (picked.size >= 100) refused = '一次最多选 100 条';
      else if (picked.size && weight + weights.get(i) > 21500) refused = '选中的内容已到上限，可以分几次带入';
      else { picked.add(i); weight += weights.get(i); }
    }
    function drop(i) {
      if (picked.delete(i)) weight -= weights.get(i);
    }
    (Array.isArray(restored.picked) ? restored.picked : [restored.selected]).filter(i => indices.includes(i)).forEach(pick);
    refused = '';
    let started = false, only = false, match = 0, visible = indices, hit = null;
    let preferred = ['table', 'records'].includes(restored.layout) ? restored.layout : null;
    let asRows = false, base = 0;
    root.className = 'sheet-view';
    const icon = (path, cls = '') => {
      const node = svg('svg', {viewBox: '0 0 16 16', class: cls, 'aria-hidden': true});
      node.append(svg('path', {d: path}));
      return node;
    };

    const tools = el('div', 'sheet-tools');
    const field = el('label', 'sheet-search');
    const search = el('input', 'filter');
    search.placeholder = grouped ? '查找内容' : `搜索 ${indices.length} 条记录`;
    search.setAttribute('aria-label', grouped ? '查找行' : '搜索所有列');
    search.maxLength = 120;
    search.value = typeof restored.query === 'string' ? restored.query.slice(0, 120) : '';
    search.oninput = change;
    search.onkeydown = event => {
      if (event.isComposing || !search.value) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); search.value = ''; change(); }
      else if (event.key === 'Enter' && grouped) nextMatch.click();
    };
    field.append(icon('M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10ZM10.6 10.6 14 14'), search);
    const boxed = node => { const box = el('span', 'sheet-select'); box.append(node); return box; };
    for (const c of facets) {
      const saved = Array.isArray(restored.filters) ? restored.filters.find(f => f?.[0] === c.j)?.[1] : null;
      c.control = menu(`按${c.key}筛选`, [`全部${c.key}`, ...c.choices.map(c.display)], whole(saved) && saved < c.choices.length ? saved + 1 : 0, change);
    }
    const order = menu('排序', ['默认顺序', ...sorts.map(s => s.title)], sorts.indexOf(sort) + 1, i => { sort = sorts[i - 1] || null; change(); });
    const orderBox = boxed(order);
    const nextMatch = button('下一处', () => { match++; draw(); });
    const reset = button('', clearFilters, 'sheet-reset');
    reset.setAttribute('aria-label', '清除条件');
    reset.title = '清除条件';
    reset.append(icon('M4 4l8 8M12 4l-8 8'));
    search.type = 'text';
    search.inputMode = 'search';
    const picks = el('span', 'sheet-picks');
    picks.append(...facets.map(c => boxed(c.control)), orderBox);
    const labelSize = info.reduce((n, c) => c.compact ? n : Math.max(n, Math.min(16, width(c.title))), 0);
    root.style.setProperty('--label-size', `${Math.ceil(labelSize * 6.5)}px`);
    const modes = el('div', 'layout-tabs');
    function changeLayout(next) {
      const top = scroll.getBoundingClientRect().top + (asRows ? 0 : head.offsetHeight) + 4;
      const anchor = Array.from(body.querySelectorAll('.sheet-row')).find(row => row.getBoundingClientRect().bottom > top);
      preferred = next;
      refreshLayout();
      scroll.scrollLeft = 0;
      if (anchor) {
        const row = body.querySelector(`[data-row="${anchor.dataset.row}"]`);
        if (row) scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - (asRows ? 0 : head.offsetHeight) - 1;
      }
      save();
    }
    const grid = button('表格', () => changeLayout('table'));
    const cards = button('逐条', () => changeLayout('records'));
    grid.prepend(icon('M2 2h12v12H2zM2 6h12M2 10h12M7 6v8'));
    cards.prepend(icon('M2 3h1M2 8h1M2 13h1M6 3h8M6 8h8M6 13h8'));
    modes.append(grid, cards);
    tools.append(modes, field, picks);
    if (grouped) tools.append(nextMatch, el('span', 'sheet-hint', '含小计或合计，保持原顺序'));
    // Inside the search field it neither covers a column choice nor adds a line.
    field.append(reset);

    const scroll = el('div', 'sheet-scroll');
    const table = el('table', 'sheet');
    const widths = el('colgroup'), thead = el('thead'), head = el('tr'), body = el('tbody');
    thead.append(head);
    table.append(widths, thead, body);
    scroll.append(table);
    const all = el('input');
    all.type = 'checkbox';
    all.onchange = () => {
      refused = '';
      for (const i of current()) all.checked ? pick(i) : drop(i);
      selectionChanged();
    };

    const recordPick = el('label', 'record-pick');
    const footer = el('div', 'sheet-foot');
    const count = el('span', 'sheet-count');
    count.setAttribute('role', 'status');
    const limitNote = el('span', 'sheet-limit');
    limitNote.setAttribute('role', 'alert');
    const focusPicked = button('', () => { only = !only; page = 0; draw(); }, 'sheet-only');
    const pager = el('span', 'sheet-pager');
    pager.setAttribute('role', 'group');
    pager.setAttribute('aria-label', '分页');
    const amount = menu('每页行数', [10, 20, 50, 100].map(n => `每页 ${n} 条`), 0, i => {
      custom = [10, 20, 50, 100][i];
      page = 0;
      draw();
    });
    const amountBox = boxed(amount);
    const copy = button('复制', copyRows), download = button('下载 CSV', downloadRows);
    const actions = el('span', 'sheet-actions');
    actions.append(copy, download);
    footer.append(recordPick, count);
    if (meta.length) footer.append(el('span', 'sheet-stamp', meta.join(' · ')));
    footer.append(limitNote, focusPicked, pager, amountBox, actions);
    // Entering full screen may change only the row allowance, not the width.
    const probe = el('i', 'sheet-probe');
    root.append(probe, tools, scroll, footer);

    function save() {
      if (!started) return;
      commit({picked: [...picked], page, layout: preferred, size: custom, query: search.value, sort: sort && [sort.j, sort.direction],
        filters: facets.filter(c => c.control.selectedIndex > 0).map(c => [c.j, c.control.selectedIndex - 1])});
    }
    const size = () => custom || (spacious ? 50 : 10);
    const total = () => paged ? Math.max(1, Math.ceil(visible.length / size())) : 1;
    const current = () => paged ? visible.slice(page * size(), (page + 1) * size()) : visible;
    const filtered = () => !!search.value.trim() || facets.some(c => c.control.selectedIndex > 0);
    function clearFilters() {
      search.value = '';
      for (const c of facets) c.control.selectedIndex = 0;
      change();
    }
    function change() {
      match = page = 0;
      scroll.scrollTop = 0;
      only = false;
      draw();
    }
    function announce() {
      status();
      const rows = indices.filter(i => picked.has(i));
      if (!rows.length) choose('', []);
      else if (rows.length > 1) choose(`${rows.length} 条：${rows.slice(0, 3).map(i => names[i]).join('、')}${rows.length > 3 ? ' 等' : ''}`, rows);
      else {
        const [i] = rows, name = names[i];
        choose(names.indexOf(name) === names.lastIndexOf(name) ? name : `${name} · 原表第 ${i + 1} 行`, rows);
      }
      save();
    }
    function toggle(i) {
      refused = '';
      if (picked.has(i)) drop(i);
      else pick(i);
      selectionChanged();
    }
    function selectionChanged() {
      if (only) { only = !!picked.size; draw(); }
      announce();
    }
    function status() {
      const rows = current(), chosen = rows.filter(i => picked.has(i)).length;
      for (const row of body.querySelectorAll('.sheet-row')) {
        const on = picked.has(Number(row.dataset.row));
        row.setAttribute('aria-selected', String(on));
        row.querySelector('input').checked = on;
      }
      all.checked = rows.length > 0 && chosen === rows.length;
      all.indeterminate = chosen > 0 && chosen < rows.length;
      all.setAttribute('aria-label', all.checked ? '取消选择本页' : '选择本页');
      all.title = all.getAttribute('aria-label');
      limitNote.textContent = refused;
      all.disabled = !rows.length;
      focusPicked.hidden = !only && !picked.size;
      copy.disabled = download.disabled = !visible.length && !picked.size;
      focusPicked.textContent = only ? '显示全部' : `只看已选 ${picked.size} 条`;
      if (!copy.dataset.busy) copy.textContent = picked.size ? `复制 ${picked.size} 条` : '复制';
    }
    function output() {
      return [info.map(c => c.title), ...(picked.size ? indices.filter(i => picked.has(i)) : visible).map(i => info.map(c => cell(i, c.j)))];
    }
    // A spreadsheet must show text from the sample, never evaluate it. Signed
    // amounts such as +30.0% or -¥12.5 and bare dashes are left as they are.
    function inert(v) {
      const s = String(v ?? '');
      if (typeof v !== 'string' || !/^(?:\s*[=+\-@＝＋－＠]|[\t\r\n])/.test(s) ||
        /^\s*(?:[+-]\s*[¥￥$€£]?\s*\d[\d.,]*\s*(?:%|[\p{L}°]{1,10}(?:\/[\p{L}]{1,6})?)?|-+)\s*$/u.test(s)) return s;
      return `'${s}`;
    }
    async function copyRows() {
      const lines = output();
      const value = lines.map(row => row.map(v => inert(v).replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');
      let done = true;
      try { await navigator.clipboard.writeText(value); }
      catch {
        const area = el('textarea');
        area.value = value;
        root.append(area);
        area.select();
        done = document.execCommand('copy');
        area.remove();
      }
      copy.dataset.busy = '1';
      copy.textContent = done ? `已复制 ${lines.length - 1} 条` : '无法复制';
      setTimeout(() => { delete copy.dataset.busy; status(); }, 1600);
    }
    function downloadRows() {
      const quote = v => {
        const s = inert(v);
        return /[",;\t\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
      };
      const url = URL.createObjectURL(new Blob(['\ufeff' + output().map(row => row.map(quote).join(',')).join('\r\n')], {type: 'text/csv'}));
      const link = el('a');
      link.href = url;
      link.download = '表格.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    function draw() {
      const query = search.value.trim().toLowerCase();
      const found = indices.filter(i => (!only || picked.has(i)) &&
        facets.every(({j, choices, control}) => !control.selectedIndex || cell(i, j) === choices[control.selectedIndex - 1]) &&
        (!query || info.some(({j, display}) => display(cell(i, j)).toLowerCase().includes(query) ||
          (typeof cell(i, j) === 'boolean' && text(cell(i, j)).includes(query)))));
      visible = grouped && !only ? indices.slice() : found;
      hit = grouped && query && found.length ? found[match % found.length] : null;
      if (hit != null) page = Math.floor(hit / size());
      nextMatch.disabled = !query || found.length < 2;
      if (sort) {
        const {values} = info[sort.j];
        visible.sort((a, b) => {
          const x = values ? values[a] : cell(a, sort.j), y = values ? values[b] : cell(b, sort.j);
          if (x == null || y == null) return Number(x == null) - Number(y == null);
          return sort.direction * (typeof x === 'string' ? collator.compare(x, y) : x - y);
        });
      }
      order.selectedIndex = sorts.indexOf(sort) + 1;
      for (const c of facets) c.control.parentElement.classList.toggle('on', c.control.selectedIndex > 0);
      reset.hidden = !filtered();
      count.textContent = filtered() || only ? `${found.length} / ${indices.length} 条` : `${indices.length} 条`;
      page = Math.min(page, total() - 1);
      paint();
      save();
      if (hit != null) body.querySelector('.match')?.scrollIntoView({block: 'nearest'});
    }
    function heading({j, title, numeric, sortable}) {
      const th = el('th', numeric ? 'num' : '');
      th.scope = 'col';
      if (!sortable) { th.append(el('span', 'sheet-title', title)); th.title = title; return th; }
      const direction = sort?.j === j ? sort.direction : 0;
      if (direction) th.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
      const name = button('', () => {
        sort = direction === -1 ? null : sorts.find(s => s.j === j && s.direction === (direction ? -1 : 1));
        change();
        head.querySelector(`[data-column="${j}"]`)?.focus({preventScroll: true});
      }, 'sheet-heading');
      name.append(el('span', 'sheet-title', title), icon(direction === 1 ? 'M8 12.5v-9M4.8 6.7 8 3.5l3.2 3.2' : direction === -1 ? 'M8 3.5v9M4.8 9.3 8 12.5l3.2-3.2' : 'M5.2 6.2 8 3.4l2.8 2.8M5.2 9.8 8 12.6l2.8-2.8', 'sheet-arrow'));
      name.dataset.column = j;
      name.dataset.direction = direction === 1 ? 'asc' : direction === -1 ? 'desc' : '';
      name.title = `${title}：${direction === 1 ? '改为降序' : direction === -1 ? '恢复默认顺序' : '按升序排列'}`;
      th.append(name);
      return th;
    }
    function turn(to, label) {
      page = to;
      paint();
      save();
      scroll.scrollTop = 0;
      (pager.querySelector(`[aria-label="${label}"]:enabled`) || pager.querySelector('[aria-current]'))?.focus({preventScroll: true});
    }
    function paintPager() {
      const last = total() - 1;
      const go = (to, label, content, disabled) => {
        const node = button(content, () => turn(to, label));
        node.setAttribute('aria-label', label);
        node.disabled = disabled;
        return node;
      };
      const items = [];
      let before = -1;
      for (let i = 0; i <= last; i++) {
        if (i && i !== last && Math.abs(i - page) > 1) continue;
        if (i - before > 1) items.push(el('span', 'sheet-gap', '…'));
        const node = go(i, `第 ${i + 1} 页`, String(i + 1));
        if (i === page) node.setAttribute('aria-current', 'page');
        items.push(node);
        before = i;
      }
      pager.replaceChildren(go(page - 1, '上一页', '‹', !page), ...items, el('span', 'sheet-position', `${page + 1} / ${last + 1}`), go(page + 1, '下一页', '›', page === last));
      pager.hidden = !last;
      amountBox.hidden = !paged;
      amount.selectedIndex = [10, 20, 50, 100].indexOf(size());
    }
    function refreshLayout() {
      if (page) {
        const at = page;
        page = 0;
        paint();
        page = Math.min(at, total() - 1);
      }
      paint();
    }
    function paint() {
      // The same declared columns are rendered in either layout, in source order.
      asRows = preferred ? preferred === 'records' : tableWidth > scroll.clientWidth;
      root.classList.toggle('as-records', asRows);
      grid.setAttribute('aria-pressed', String(!asRows));
      cards.setAttribute('aria-pressed', String(asRows));
      orderBox.hidden = !sorts.length || !asRows;
      picks.hidden = orderBox.hidden && !facets.length;
      const brief = root.clientWidth < 560;
      for (const c of facets) c.control.options[0].textContent = brief ? c.key : `全部${c.key}`;
      order.options[0].textContent = brief ? '排序' : '默认顺序';
      recordPick.hidden = !asRows;
      widths.hidden = thead.hidden = asRows;
      table.style.minWidth = asRows ? '' : `${tableWidth}px`;
      if (asRows) {
        recordPick.replaceChildren(all);
        head.replaceChildren();
        widths.replaceChildren();
      } else {
        const check = el('th', 'sheet-check');
        check.append(all);
        head.replaceChildren(check, ...info.map(heading));
        widths.replaceChildren(el('col','sheet-check'), ...info.map(c => {
          const col = el('col');
          col.style.width = `${100 * c.preferred / (tableWidth - 40)}%`;
          return col;
        }));
      }
      const rows = current().map((i, at) => {
        const row = el('tr', `sheet-row${at % 2 ? ' even' : ''}${i === hit ? ' match' : ''}`);
        row.dataset.row = i;
        const pickCell = el('td', 'sheet-check'), box = el('input');
        box.type = 'checkbox';
        box.setAttribute('aria-label', `选择${names[i]}`);
        box.onchange = () => toggle(i);
        const target = el('label', 'check-hit');
        target.append(box);
        pickCell.append(target);
        row.append(pickCell);
        for (const {j, title, numeric, display, compact} of info) {
          const value = cell(i, j), valueText = display(value);
          const td = el('td', `${numeric ? 'num' : ''}${value == null ? ' muted' : ''}`);
          td.dataset.column = j;
          if (asRows) {
            td.classList.add(compact ? 'brief-value' : 'long-value');
            td.append(el('span', 'field-title', title));
          }
          td.append(el('span', 'field-text', valueText));
          row.append(td);
        }
        return row;
      });
      if (!rows.length) {
        const row = el('tr'), empty = el('td', 'sheet-empty', '没有符合条件的记录');
        empty.colSpan = info.length + 1;
        if (filtered()) empty.append(button('清除条件', clearFilters));
        row.append(empty);
        rows.push(row);
      }
      scroll.style.minHeight = '';
      body.replaceChildren(...rows);
      paintPager();
      // Keep the pager under the pointer on a shorter last page. A new filter
      // starts on page zero and takes only the height its results need.
      if (total() > 1) {
        if (!page || !base) base = scroll.getBoundingClientRect().height;
        else scroll.style.minHeight = `${base}px`;
      } else base = 0;
      status();
    }
    body.addEventListener('keydown', event => {
      if (event.target.type !== 'checkbox' || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      const boxes = Array.from(body.querySelectorAll('input'));
      event.preventDefault();
      boxes[boxes.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
    });
    onClear(() => { picked.clear(); weight = 0; refused = ''; if (only) { only = false; draw(); } announce(); });
    draw();
    if (picked.size) announce();
    started = true;
    let measured = root.clientWidth;
    const observer = new ResizeObserver(() => {
      const next = roomy(), clientWidth = root.clientWidth;
      if (!clientWidth || (clientWidth === measured && next === spacious)) return;
      measured = clientWidth;
      if (next !== spacious) {
        // Keep the reader on the same record when the page grows or shrinks.
        const first = page * size();
        spacious = next;
        page = Math.floor(first / size());
      }
      refreshLayout();
    });
    observer.observe(root);
    observer.observe(probe);
    return () => observer.disconnect();
  }
}
