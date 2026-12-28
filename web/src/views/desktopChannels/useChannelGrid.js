import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';

const names = new Intl.Collator('zh-CN', { numeric: true });
const ratio = stats => {
  const total = (+stats?.ok_count || 0) + (+stats?.fail_count || 0);
  return total ? (+stats?.ok_count || 0) / total : null;
};
export const columns = [
  { key: 'title', label: '模型', hint: '模型名称', get: row => row.name },
  { key: 'context', label: '上下文', hint: '上下文窗口', get: row => row.model.contextWindow },
  { key: 'fee', label: '标准价', hint: '输入 / 输出（美元 / 百万 Token），按输入价排序', get: row => row.price?.input },
  { key: 'calls', label: '调用', hint: '累计调用次数', get: row => row.model.stats?.calls || 0 },
  { key: 'success', label: '成功率', hint: '调用成功率', get: row => ratio(row.model.stats) },
  { key: 'spend', label: '花费', hint: '累计花费（美元）', get: row => row.model.stats?.cost_usd || 0 },
];

export function useChannelGrid(props) {
  const panes = ref(null), table = ref(null), scroll = ref(0);
  const size = reactive({ width: 0, height: 0, table: 0, view: 0, head: 29, cap: 30, row: 34 });
  const side = computed(() => size.width >= 930);
  const paneHidden = ref(false), split = reactive({ upper: null, left: null });
  const source = ref(''), chosen = ref(''), query = ref(''), folded = reactive(new Set());
  const sort = ref(null), descending = ref(false);
  const columnCount = computed(() => size.table < 362 ? 4 : size.table < 500 ? 5 : 6);
  const catalog = computed(() => props.providers.map(provider => ({
    provider,
    rows: provider.models.map(model => ({
      provider, model, key: model.fullname, name: model.name || model.id,
      price: props.format.placeholder(model) && !model.cost?.tiers?.length ? null : model.cost,
      search: `${provider.name} ${model.name} ${model.id} ${model.modelsDev?.providerId || ''}/${model.modelsDev?.modelId || ''}`.toLowerCase(),
    })),
  })));
  function compare(a, b) {
    const x = sort.value.get(a), y = sort.value.get(b);
    if (x == null || y == null) return +(x == null) - +(y == null);
    return (descending.value ? -1 : 1) * (sort.value.key === 'title' ? names.compare(x, y) : x - y);
  }
  const grid = computed(() => {
    const groups = [], visible = [];
    const term = query.value.trim().toLowerCase();
    let y = size.head;
    for (const { provider, rows } of catalog.value) {
      if (source.value && source.value !== provider.name) continue;
      // A new array is important: column sorting never reaches manual order.
      const matches = term ? rows.filter(row => row.search.includes(term)) : rows.slice();
      if (term && !matches.length && !provider.pending && !provider.readError) continue;
      const closed = folded.has(provider.name);
      if (!closed && sort.value) matches.sort(compare);
      y += size.cap;
      const start = visible.length;
      if (!closed) for (const match of matches) {
        visible.push({ ...match, y, index: visible.length });
        y += size.row;
      }
      if (!closed && (provider.readError || provider.pending)) y += size.row;
      groups.push({ provider, count: matches.length, closed, start, end: visible.length });
    }
    return { groups, visible };
  });
  const rows = computed(() => grid.value.visible);
  const selected = computed(() => rows.value.find(row => row.key === chosen.value) || rows.value[0]);
  const current = computed(() => selected.value?.provider || props.providers.find(p => p.name === source.value) || props.providers[0]);

  // Virtualise the records, not the headings. Each tbody keeps its full height
  // and sticky provider caption, including where a window crosses two groups.
  const groups = computed(() => {
    const windowed = rows.value.length > 160;
    const top = windowed ? scroll.value - size.row * 8 : 0;
    const bottom = windowed ? scroll.value + size.view + size.row * 8 : Infinity;
    return grid.value.groups.map(group => {
      const { start, end } = group;
      const y = rows.value[start]?.y || 0;
      const from = Math.max(start, Math.min(end, start + Math.floor((top - y) / size.row)));
      const to = Math.max(from, Math.min(end, start + Math.ceil((bottom - y) / size.row)));
      return { ...group, before: (from - start) * size.row, after: (end - to) * size.row, rows: rows.value.slice(from, to) };
    });
  });
  function onScroll() { scroll.value = table.value.scrollTop; }
  async function reveal(focus = false) {
    await nextTick();
    const el = table.value, row = selected.value;
    if (!el?.isConnected || !el.clientHeight) return;
    if (!row) {
      if (focus) el.focus({ preventScroll: true });
      return;
    }
    const top = row.y - size.head - size.cap;
    const bottom = row.y + size.row - el.clientHeight;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (bottom > el.scrollTop) el.scrollTop = bottom;
    onScroll();
    if (focus) {
      await nextTick();
      (el.querySelector('tr[aria-selected="true"]') || el).focus({ preventScroll: true });
    }
  }
  function select(row, focus = true) {
    if (!row) return;
    chosen.value = row.key;
    return reveal(focus);
  }
  function switchSource(name) {
    source.value = name;
    folded.clear();
    query.value = '';
    sort.value = null;
    if (name) chosen.value = '';
    reveal();
  }
  function showSaved(name, modelId) {
    if (!modelId || source.value) source.value = name;
    folded.delete(name);
    if (!modelId || !rows.value.some(r => r.key === `${name}/${modelId}`)) query.value = '';
    chosen.value = modelId ? `${name}/${modelId}` : '';
    reveal();
  }
  function sortBy(col) {
    if (sort.value?.key !== col.key) {
      sort.value = col;
      descending.value = col.key !== 'title';
    } else if (descending.value === (col.key === 'title')) sort.value = null;
    else descending.value = !descending.value;
    reveal();
  }
  function toggleGroup(name) {
    if (folded.has(name)) folded.delete(name); else folded.add(name);
    reveal();
  }
  watch(query, () => reveal());
  watch(() => props.providers, providers => {
    if (source.value && !providers.some(p => p.name === source.value)) source.value = '';
    // A refreshed index may temporarily lack the previously selected detail.
    if (chosen.value && !providers.some(p => p.pending && chosen.value.startsWith(`${p.name}/`))
        && !rows.value.some(r => r.key === chosen.value)) chosen.value = '';
  });
  watch(selected, (row, previous) => {
    if (row && !props.providers.some(p => p.pending && chosen.value.startsWith(`${p.name}/`))) chosen.value = row.key;
    if (row?.key !== previous?.key || row?.y !== previous?.y) reveal();
  });

  const limits = computed(() => {
    const dim = side.value ? size.width : size.height;
    const min = side.value ? 512 : Math.min(113, Math.round(dim * .49));
    const max = side.value ? dim - 354 : Math.max(min, dim - Math.min(167, Math.round(dim * .52)));
    return { min, max };
  });
  const clamp = n => Math.max(limits.value.min, Math.min(limits.value.max, n));
  const position = computed(() => {
    if (side.value) return clamp(split.left ?? (size.width - Math.max(380, Math.min(495, Math.round(size.width * .37)))));
    if (split.upper != null) return clamp(split.upper);
    const ideal = Math.max(140, Math.round(size.height * (size.width > 850 ? .55 : .46)));
    const target = size.width >= 550 && size.width <= 850 ? Math.max(limits.value.min, size.height - 245) : ideal;
    let best = Infinity, result = ideal;
    // Snap only the automatic split to whole rows; no DOM scan at resize time.
    for (const row of rows.value) {
      const edge = row.y + size.row;
      if (edge > limits.value.max) break;
      const dist = Math.abs(target - edge);
      if (edge >= limits.value.min && dist < best) { result = edge; best = dist; }
    }
    return clamp(result);
  });
  const drag = ref(null);
  const axis = e => side.value ? e.clientX : e.clientY;
  function resize(value) { split[side.value ? 'left' : 'upper'] = value == null ? null : clamp(value); }
  function start(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    drag.value = { id: e.pointerId, delta: position.value - axis(e) };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function move(e) { if (drag.value?.id === e.pointerId) resize(axis(e) + drag.value.delta); }
  function stop() { drag.value = null; reveal(); }
  function reset() { resize(null); reveal(); }
  function gripKey(e) {
    if (e.key === 'Enter') return reset();
    const direction = (side.value ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']).indexOf(e.key);
    if (direction < 0) return;
    e.preventDefault();
    resize(position.value + (direction ? 16 : -16));
    reveal();
  }
  function measure() {
    if (!panes.value?.clientWidth) return;
    const style = getComputedStyle(table.value);
    for (const key of ['row', 'head', 'cap']) size[key] = parseFloat(style.getPropertyValue('--cw-' + key));
    size.width = panes.value.clientWidth;
    size.height = panes.value.clientHeight;
    size.table = table.value.clientWidth;
    size.view = table.value.clientHeight;
    if (!drag.value) reveal();
  }
  let observer;
  onMounted(() => {
    observer = new ResizeObserver(measure);
    observer.observe(panes.value);
    observer.observe(table.value);
    measure();
  });
  onActivated(measure);
  onBeforeUnmount(() => observer?.disconnect());
  return { panes, table, side, size, paneHidden, limits, position, drag, start, move, stop, reset, gripKey,
    source, query, sort, descending, sortBy, switchSource, columnCount, toggleGroup, rows, groups,
    selected, current, reveal, select, onScroll, showSaved };
}
