export function trend({root, fields: f, data, restored, commit, choose, stale, onClear, el, button, menu, number, format, label, tone}) {
  const groups = new Map();
  const units = f.units || f.unit;
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const daily = day.test(data[0][f.time]);
  const zone = daily ? '' : f.timeZone || 'Asia/Shanghai';
  const rows = data.map((row, i) => {
    const raw = row[f.time];
    // A calendar day is not midnight in the display zone. Use UTC only as
    // its ordinal for spacing, never convert a date into a local timestamp.
    const time = Date.parse(raw);
    if (!Number.isFinite(time) || day.test(raw) !== daily ||
      (daily && new Date(time).toISOString().slice(0, 10) !== raw)) throw Error('invalid_time');
    const series = f.series ? label(row[f.series]) : label(f.value);
    const unit = label(typeof units === 'object' ? units?.[series] : units);
    const point = {time, value: number(row[f.value]), i, series, unit};
    if (!groups.has(series)) groups.set(series, {series, unit, i: groups.size, points: []});
    groups.get(series).points.push(point);
    return point;
  });
  // Multiple readings at one instant have no implicit aggregation rule. Keep
  // the exact source values and row locators, including equivalent UTC offsets.
  if ([...groups.values()].some(g => new Set(g.points.map(p => p.time)).size !== g.points.length)) {
    const table = el('table', 'trend-records');
    table.append(el('caption', '', `同一系列在同一时刻有多条记录，无法绘制单一曲线。以下 ${rows.length} 条原始记录未合并。`));
    const head = table.createTHead().insertRow(), body = table.createTBody();
    for (const title of ['原始时间', ...(f.series ? ['系列'] : []), '数值', '操作']) {
      const cell = el('th', '', title);
      cell.scope = 'col';
      head.append(cell);
    }
    let cursor = 0, selected;
    function clear() {
      selected?.setAttribute('aria-pressed', 'false');
      selected = null;
      choose('', []);
    }
    const more = button('查看更多', page);
    function page() {
      const end = Math.min(cursor + 20, rows.length);
      for (; cursor < end; cursor++) {
        const {i, series, unit, value} = rows[cursor];
        const time = data[i][f.time];
        const text = value == null ? '缺测' : String(value) + (unit ? ' ' + unit : '');
        const row = body.insertRow();
        const stamp = row.insertCell();
        stamp.append(el('span', '', time.slice(0, 10)));
        if (!daily) stamp.append(el('wbr'), time.slice(10));
        if (f.series) row.insertCell().textContent = series;
        row.insertCell().textContent = text;
        const pick = button('选择', () => {
          if (selected === pick) return clear();
          selected?.setAttribute('aria-pressed', 'false');
          selected = pick;
          pick.setAttribute('aria-pressed', 'true');
          choose(`${time} · ${series} ${text}`, [i]);
        }, '', false);
        pick.setAttribute('aria-label', `选择第 ${i + 1} 条`);
        row.insertCell().append(pick);
      }
      if (cursor === rows.length) more.remove();
    }
    root.append(table, more);
    onClear(clear);
    clear();
    page();
    return;
  }
  const times = Array.from(new Set(rows.map(r => r.time))).sort((a, b) => a - b);
  const first = times[0], last = times[times.length - 1];
  const index = new Map(times.map((time, i) => [time, i]));
  function timestamps() {
    if (daily) return times.map(t => new Date(t).toISOString().slice(0, 10));
    const options = {timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'};
    if (times.some(t => t % 60000)) options.second = '2-digit';
    if (times.some(t => t % 1000)) options.fractionalSecondDigits = 3;
    const stamp = new Intl.DateTimeFormat('en', options);
    const labels = times.map(t => {
      const parts = Object.fromEntries(stamp.formatToParts(t).map(part => [part.type, part.value]));
      const seconds = parts.second ? `:${parts.second}` : '';
      const millis = parts.fractionalSecond ? `.${parts.fractionalSecond}` : '';
      return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}${seconds}${millis}`;
    });
    // Fall-back hours may have two distinct instants with the same wall time.
    if (new Set(labels).size === labels.length) return labels;
    const offset = new Intl.DateTimeFormat('en', {timeZone: zone, timeZoneName: 'shortOffset'});
    return labels.map((label, i) => `${label} ${offset.formatToParts(times[i]).find(p => p.type === 'timeZoneName').value}`);
  }
  const labels = timestamps();
  const sameDay = !daily && labels.every(t => t.slice(0, 10) === labels[0].slice(0, 10));
  const sameYear = labels.every(t => t.slice(0, 4) === labels[0].slice(0, 4));
  const compact = labels.map(t => t.slice(sameDay ? 11 : sameYear ? 5 : 0));
  const series = [...groups.values()];
  for (const g of series) g.points.sort((a, b) => a.time - b.time);
  const hidden = new Set(Array.isArray(restored.hidden) ? restored.hidden.filter(key => groups.has(key)) : []);
  if (hidden.size === series.length) hidden.clear();
  let left = index.get(restored.from), right = index.get(restored.to);
  if (left == null || right == null || left > right || (Array.isArray(restored.series) &&
    (restored.series.length !== groups.size || !restored.series.every(s => groups.has(s))))) {
    if (restored.from != null) stale();
    left = right = null;
  }
  const legend = el('div', 'row');
  const plots = el('div', 'plots');
  const tip = el('div', 'tip');
  tip.hidden = true;
  const controls = el('div', 'row range');
  const summary = el('div', 'stats');
  const table = el('details');
  const dataList = el('div');
  table.append(el('summary', '', '查看数据'), dataList);
  const suffix = daily ? '' : `（${zone}）`;
  const start = menu(`起点${suffix}`, compact, left ?? 0, i => update(i, Math.max(i, right ?? times.length - 1)));
  const end = menu(`终点${suffix}`, compact, right ?? times.length - 1, i => update(Math.min(i, left ?? 0), i));
  controls.classList.toggle('long', compact.some(t => t.length > 8));
  controls.append(start, el('span', 'muted', '至'), end, button('重置', () => update(null, null)));
  const scope = sameDay ? labels[0].slice(0, 10) : sameYear ? labels[0].slice(0, 4) + '年' : '';
  const hint = [scope, zone === 'Asia/Shanghai' ? '北京时间' : zone || '按日', '移动查看数值，点选一点或横拖选一段'].filter(Boolean).join(' · ');
  root.append(legend, plots, el('div', 'muted', hint), controls, summary, table);
  function update(a, b) {
    left = a;
    right = b;
    commit({from: times[left] ?? null, to: times[right] ?? null, hidden: [...hidden], series: [...groups.keys()]});
    refresh();
  }
  let initialized = false;
  const canvases = [];
  const observer = new ResizeObserver(() => paint());
  function refresh() {
    start.selectedIndex = left ?? 0;
    end.selectedIndex = right ?? times.length - 1;
    const lo = times[left] ?? first, hi = times[right] ?? last;
    const indices = [];
    const names = [];
    summary.replaceChildren();
    for (const g of series) {
      const visible = !hidden.has(g.series);
      if (series.length > 1) {
        g.control.setAttribute('aria-pressed', String(visible));
        g.control.disabled = visible && groups.size - hidden.size === 1;
      }
      if (!visible) continue;
      let count = 0, min = Infinity, max = -Infinity, sum = 0;
      for (const point of g.points) {
        if (point.time < lo || point.time > hi) continue;
        indices.push(point.i);
        if (point.value == null) continue;
        min = Math.min(min, point.value);
        max = Math.max(max, point.value);
        sum += point.value;
        count++;
      }
      const missing = (right ?? times.length - 1) - (left ?? 0) + 1 - count;
      const stats = !count ? '缺测' : lo === hi ? format(sum / count, g.unit) :
        `均值 ${format(Number((sum / count).toPrecision(4)), g.unit)} · ${format(min)} – ${format(max, g.unit)}${missing > 0 ? ` · 缺 ${missing} 点` : ''}`;
      names.push(`${g.series} ${stats}`);
      const line = el('div', 'row');
      line.append(el('b', '', g.series), el('span', '', stats));
      summary.append(line);
    }
    if (left != null) {
      const text = `${labels[left]}${left !== right ? ' 至 ' + (sameDay ? compact[right] : labels[right]) : ''}${suffix}`;
      summary.prepend(el('div', 'muted', text));
      choose(`${text} · ${names.join('，')}`, indices.sort((a, b) => a - b));
    } else if (initialized) choose('', []);
    initialized = true;
    dataList.replaceChildren();
    let cursor = left ?? 0;
    const more = button('查看更多', page);
    function page() {
      more.remove();
      const stop = Math.min(cursor + 20, (right ?? times.length - 1) + 1);
      for (; cursor < stop; cursor++) {
        const i = cursor;
        const values = series.filter(g => !hidden.has(g.series)).map(g => {
          const value = g.values.get(times[i]);
          return `${g.series} ${value == null ? '缺测' : format(value, g.unit)}`;
        });
        dataList.append(button(`${labels[i]} · ${values.join('，')}`, () => update(i, i), 'sample'));
      }
      if (cursor <= (right ?? times.length - 1)) dataList.append(more);
    }
    page();
    paint();
  }
  for (const g of series) {
    g.values = new Map(g.points.map(p => [p.time, p.value]));
    g.control = series.length === 1 ? el('span', 'legend', g.series) : button(g.series, () => {
      if (hidden.has(g.series)) hidden.delete(g.series);
      else hidden.add(g.series);
      update(left, right);
    }, 'legend');
    g.control.style.setProperty('--tone', tone(g.i));
    g.control.prepend(el('i', 'dot'));
    legend.append(g.control);
  }
  const pad = 12;
  function closest(canvas, event) {
    const box = canvas.getBoundingClientRect();
    const t = first + (last - first) * (event.clientX - box.left - pad) / (box.width - pad * 2);
    let a = 0, b = times.length - 1;
    while (a < b) {
      const mid = Math.floor((a + b) / 2);
      if ((times[mid] + times[mid + 1]) / 2 < t) a = mid + 1;
      else b = mid;
    }
    return a;
  }
  let drag = null, hover = null;
  function point(canvas, i) {
    hover = i;
    paint();
    tip.hidden = i == null;
    if (i == null) return;
    tip.replaceChildren(el('b', '', labels[i]), ...series.filter(g => !hidden.has(g.series)).map(g => {
      const line = el('div', 'tip-line'), value = g.values.get(times[i]);
      line.style.setProperty('--tone', tone(g.i));
      line.append(el('i', 'dot'), el('span', '', g.series), el('span', 'num', value == null ? '缺测' : format(value, g.unit)));
      return line;
    }));
    const x = pad + (last === first ? .5 : (times[i] - first) / (last - first)) * (canvas.clientWidth - pad * 2);
    const left = x + 14 + tip.offsetWidth > canvas.clientWidth ? x - tip.offsetWidth - 14 : x + 14;
    tip.style.cssText = `left:${Math.max(0, left)}px;top:${canvas.offsetTop + 26}px`;
  }
  for (const unit of new Set(series.map(g => g.unit))) {
    const canvas = el('canvas', 'trend');
    canvas.setAttribute('aria-label', `趋势 · ${unit}`);
    canvas.onpointerdown = e => {
      if (!e.isPrimary || e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      const i = closest(canvas, e);
      drag = {id: e.pointerId, begin: i, end: i};
      paint();
    };
    canvas.onpointermove = e => {
      const i = closest(canvas, e);
      if (drag?.id !== e.pointerId) {
        if (e.pointerType === 'mouse' && hover !== i) point(canvas, i);
        return;
      }
      if (drag.end !== i) { drag.end = i; point(canvas, i); }
    };
    canvas.onpointerleave = () => { if (hover != null && !drag) point(canvas, null); };
    canvas.onpointercancel = e => {
      if (drag?.id === e.pointerId) { drag = null; point(canvas, null); }
    };
    canvas.onpointerup = e => {
      if (drag?.id !== e.pointerId) return;
      const a = drag.begin, b = closest(canvas, e);
      drag = null;
      if (e.pointerType !== 'mouse') point(canvas, null);
      update(Math.min(a, b), Math.max(a, b));
    };
    plots.append(canvas);
    canvases.push({canvas, unit});
    observer.observe(canvas);
  }
  function paint() {
    for (const {canvas, unit} of canvases) {
      if (canvas.dataset.unsupported) continue;
      const lines = series.filter(g => g.unit === unit && !hidden.has(g.series));
      canvas.hidden = !lines.length;
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) continue;
      const ctx = canvas.getContext('2d');
      if (!ctx) { table.open = true; canvas.dataset.unsupported = 'true'; canvas.hidden = true; continue; }
      const dpr = Math.min(devicePixelRatio || 1, 3);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.scale(dpr, dpr);
      let min = Infinity, max = -Infinity;
      for (const g of lines) for (const p of g.points) if (p.value != null) {
        min = Math.min(min, p.value);
        max = Math.max(max, p.value);
      }
      const x = t => last === first ? w / 2 : pad + (t - first) / (last - first) * (w - pad * 2);
      const y = v => max === min ? h / 2 : 30 + (h - 78) * (max - v) / (max - min);
      const color = getComputedStyle(canvas).color;
      ctx.fillStyle = color;
      ctx.font = '12px sans-serif';
      ctx.fillText(format(max, unit), pad, 18, w - 24);
      ctx.fillText(format(min, unit), pad, h - 29, w - 24);
      ctx.fillText(compact[0], pad, h - 8, w / 2 - 14);
      if (last !== first) {
        ctx.textAlign = 'right';
        ctx.fillText(compact[compact.length - 1], w - pad, h - 8, w / 2 - 14);
      }
      ctx.globalAlpha = .16;
      for (let i = 0; i <= 3; i++) ctx.fillRect(pad, 30 + (h - 78) * i / 3, w - 2 * pad, 1);
      if (drag || left != null) {
        const x1 = x(times[drag?.begin ?? left]), x2 = x(times[drag?.end ?? right]);
        ctx.fillRect(Math.min(x1, x2) - 2, 22, Math.abs(x2 - x1) + 4, h - 61);
      }
      if (hover != null) { ctx.globalAlpha = .4; ctx.fillRect(x(times[hover]), 24, 1, h - 66); }
      ctx.globalAlpha = 1;
      for (const g of lines) {
        ctx.lineWidth = 2;
        ctx.strokeStyle = ctx.fillStyle = getComputedStyle(g.control.firstChild).backgroundColor;
        ctx.beginPath();
        let previous = -2;
        for (const point of g.points) {
          if (point.value == null) continue;
          const i = index.get(point.time);
          const px = x(point.time), py = y(point.value);
          if (i === previous + 1) ctx.lineTo(px, py);
          else ctx.moveTo(px, py);
          previous = i;
          const r = i === left || i === right || i === hover ? 4 : times.length > 40 ? 0 : 2.5;
          ctx.moveTo(px + r, py);
          ctx.arc(px, py, r, 0, 2 * Math.PI);
          ctx.moveTo(px, py);
        }
        ctx.stroke();
      }
    }
  }
  plots.append(tip);
  onClear(() => update(null, null));
  const theme = new MutationObserver(paint);
  theme.observe(root.parentElement, {attributes: true, attributeFilter: ['class']});
  refresh();
  return () => { observer.disconnect(); theme.disconnect(); };
}
