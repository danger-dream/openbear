// Browser-native chart functions are shared by the Vue mount and the single-file
// export. Keep them closure-free: the offline page has no bundler or Vue runtime.
export function mountChart(host, render, style, fields, data, restored, select, save, parseCellValue) {
  const shadow = host.shadowRoot || host.attachShadow({mode: 'open'});
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };
  const svg = (tag, attrs) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  };
  const button = (label, action, cls = '', pressed) => {
    const node = el('button', cls, label);
    node.type = 'button';
    node.onclick = action;
    if (pressed != null) node.setAttribute('aria-pressed', String(pressed));
    return node;
  };
  const menu = (label, options, index, onPick) => {
    const node = el('select');
    node.setAttribute('aria-label', label);
    options.forEach(text => node.append(el('option', '', text)));
    node.selectedIndex = index;
    node.onchange = () => onPick(node.selectedIndex);
    return node;
  };
  const number = value => Number.isFinite(value) ? value : null;
  const digits = new Intl.NumberFormat('zh-CN', {maximumSignificantDigits: 15});
  const format = (n, unit = '') => number(n) == null ? '—' :
    `${Number.isSafeInteger(n) ? n.toLocaleString('zh-CN') : digits.format(n)}${unit ? ' ' + unit : ''}`;
  const label = value => typeof value === 'string' || Number.isFinite(value) ? String(value) : '';
  const tone = i => `var(--tone${i % 6})`;
  const root = el('div', 'chart');
  const content = el('div');
  const status = el('div', 'muted');
  status.setAttribute('role', 'status');
  const meta = [Array.isArray(data) && fields.source, fields.scope, fields.sampledAt, fields.simulated === true && '模拟数据'].map(label).filter(Boolean);
  const sheet = Array.isArray(fields.columns) && Array.isArray(fields.metrics) && Array.isArray(data);
  root.append(content, status);
  if (meta.length && !sheet) root.append(el('div', 'muted note', meta.join(' · ')));
  shadow.replaceChildren(el('style', '', style), root);
  const state = {};
  const commit = patch => {
    Object.assign(state, patch);
    save({...state});
  };
  function choose(text, indices, values) {
    status.textContent = '';
    if (!text && !indices.length) { select(null); return; }
    if (indices.length > 100) {
      status.textContent = `已选 ${indices.length} 条，带入聊天前请缩小选区至 100 条以内。`;
      select(null);
      return;
    }
    // A page may only report a plain, single-line label with its selection.
    const plain = text.replaceAll('<', '‹').replaceAll('>', '›').replace(/\s+/g, ' ');
    const selection = {label: Array.from(plain).slice(0, 160).join(''), indices};
    if (values) selection.values = values;
    select(selection);
  }
  function stale() {
    status.textContent = '数据已变化，请重新选择。';
    select(null);
  }
  const applyTheme = () => root.classList.toggle('dark', document.documentElement.classList.contains('dark'));
  const theme = new MutationObserver(applyTheme);
  applyTheme();
  if (restored.incompatible) stale();
  const resize = () => {
    root.classList.toggle('small', host.clientWidth < 520);
    root.classList.toggle('narrow', host.clientWidth < 360);
  };
  resize();
  // The surrounding frame owns the selection bar; its × clears the view here.
  let clear;
  const clearing = () => clear?.();
  host.addEventListener('ia-clear', clearing);
  const cleanup = render({root: content, meta, parseCellValue, fields, data, restored, commit, choose, stale,
    onClear: fn => { clear = fn; },
    el, svg, button, menu, number, format, label, tone});
  theme.observe(document.documentElement, {attributes: true, attributeFilter: ['class']});
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  return () => {
    observer.disconnect();
    theme.disconnect();
    host.removeEventListener('ia-clear', clearing);
    cleanup?.();
    shadow.replaceChildren();
  };
}
