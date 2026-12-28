import {breakdown} from './breakdown.js';
import {compare} from './compare.js';
import {relation} from './relation.js';
import {trend} from './trend.js';
import {parseCellValue, tableValueParser} from '../../tableValues.js';
import {mountChart} from './chart.js';
import {chartCss} from './styles.js';
import {localSdk, pagePrefix} from './sdk.js';

const charts = new Map(Object.entries({breakdown, compare, relation, trend}));

function fieldsFor(doc) {
  const fields = {...doc.fields};
  if (!fields.sampledAt && Number.isFinite(doc.sampledAt)) {
    const origin = doc.snapshotSource === 'path' ? '文件快照' : doc.snapshotSource === 'ref' ? '引用快照' : '快照';
    const when = new Date(doc.sampledAt);
    const stamp = when.toLocaleString('zh-CN', {year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false});
    fields.sampledAt = `${origin} ${stamp}`;
  }
  return fields;
}

export function showChart(host, doc, state, select, save) {
  const fields = fieldsFor(doc);
  // Duplicate rows have no persistent key. A table can only restore its
  // original row indices and option positions within that exact sample.
  const identity = doc.view === 'compare' && Array.isArray(fields.columns) ?
    JSON.stringify([doc.view, fields.columns, doc.version, doc.snapshot]) :
    JSON.stringify([doc.view, fields.id || fields.label, fields.time, fields.series]);
  const restored = state?.identity === identity ? state : {incompatible: !!state?.identity};
  return mountChart(host, charts.get(doc.view), chartCss, fields, doc.data, restored, select,
    value => save({...value, identity}), parseCellValue);
}

// Only the displayed columns of a built-in view belong in its public copy.
function chartSample(doc) {
  const f = fieldsFor(doc);
  const project = (rows, keys) => rows.map(row => Object.fromEntries(keys.filter(key => typeof key === 'string' &&
    Object.prototype.hasOwnProperty.call(row, key)).map(key => [key, row[key]])));
  const fields = {scope: f.scope, sampledAt: f.sampledAt, simulated: f.simulated};
  if (doc.view === 'relation') {
    Object.assign(fields, {id: f.id, label: f.label, source: f.source, target: f.target});
    return {fields, data: {nodes: project(doc.data.nodes, [f.id || 'id', f.label || 'label']),
      edges: project(doc.data.edges, [f.source || 'source', f.target || 'target'])}};
  }
  if (doc.view === 'compare' && f.columns !== undefined) {
    const columns = f.columns;
    if (!Array.isArray(columns) || !columns.length || columns.some(k => typeof k !== 'string')) throw Error('无效的表格列');
    const metrics = columns.filter(k => f.metrics?.includes(k));
    const units = f.units ?? f.unit;
    Object.assign(fields, {source: f.source, columns, metrics, label: columns.includes(f.label) ? f.label : columns[0],
      unit: typeof units === 'object' && units ? project([units], metrics)[0] : units});
    return {fields, data: project(doc.data, columns)};
  }
  if (doc.view === 'trend') fields.timeZone = f.timeZone;
  Object.assign(fields, {source: f.source, unit: f.unit, units: f.units});
  const roles = doc.view === 'trend' ? ['time', 'series', 'value'] : doc.view === 'compare' ? ['label', 'id'] :
    ['id', 'parent', 'label', 'value', 'previous'];
  for (const role of roles) fields[role] = f[role];
  if (doc.view === 'breakdown') fields.total = f.total;
  if (doc.view === 'compare') fields.metrics = f.metrics;
  return {fields, data: project(doc.data, [...roles.map(role => f[role]), ...(fields.metrics || [])])};
}

function escape(text) {
  return String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function json(value) {
  return `<script type="application/json" id="sample">${JSON.stringify(value).replaceAll('<', '\\u003c')}</script>`;
}

function offline(install) {
  const data = JSON.parse(document.getElementById('sample').textContent);
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const context = () => ({theme: scheme.matches ? 'dark' : 'light', width: innerWidth, height: innerHeight,
    colors: {}, readonly: true, capabilities: {ask: false, call: false, watch: false, state: false, operations: []}});
  const update = install(data, {}, context());
  window.addEventListener('resize', () => update(context()));
  scheme.addEventListener('change', () => update(context()));
  document.addEventListener('DOMContentLoaded', () => {
    for (const node of document.querySelectorAll('[onclick]')) {
      if (/\bob\s*\.\s*(ask|watch|call)\s*\(/.test(node.getAttribute('onclick'))) node.remove();
    }
  });
}

const colors = `:root{--ob-chat-text:#343438;--ob-chat-subtle:#737378;--ob-chat-panel:white;--ob-chat-border:#2222;--ob-chat-selected:#2221;--ob-chat-hover:#2221;--ob-chat-bg:#f8f8f8;color-scheme:light dark}
@media(prefers-color-scheme:dark){:root{--ob-chat-text:#d8d8dc;--ob-chat-subtle:#aaaab0;--ob-chat-panel:#252527;--ob-chat-border:#fff2;--ob-chat-selected:#fff2;--ob-chat-hover:#fff1;--ob-chat-bg:#1c1c1e}}`;

// Build from an allowlist: no stored view state, host identifiers, files,
// bindings, authorizations, operations, channel or network client in this page.
export function exportHtml(doc) {
  if (doc.libs?.length) throw Error('缺少离线依赖');
  const title = escape(doc.title);
  const head = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';frame-src about:;base-uri 'none';form-action 'none'">
<title>${title}</title><style>${colors}
body{margin:0;background:var(--ob-chat-panel);color:var(--ob-chat-text);font:15px/1.6 -apple-system,'PingFang SC',sans-serif;overflow-wrap:anywhere}
main{max-width:920px;margin:auto;padding:16px}h1{font-size:19px;margin:0}p{margin:6px 0}small{color:var(--ob-chat-subtle)}iframe{display:block;margin-top:10px;border:0;width:100%;height:78vh}
</style></head><body><main><h1>${title}</h1><p>${escape(doc.summary)}</p>`;
  if (doc.view === 'html') {
    if (doc.trusted === false || (doc.source === 'import' && !doc.trusted)) throw Error('请先确认导入页面的来源');
    const page = `${pagePrefix}<style>${colors}[data-ob-online],[data-ob-action]{display:none!important}</style>${json(doc.data ?? {})}<script>(${offline})(${localSdk})</script>${doc.html}`;
    return `${head}<small>离线副本 · 仅保留本地交互，聊天、刷新和后台操作不可用。</small><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="${title}" srcdoc="${escape(page)}"></iframe></main></body></html>`;
  }
  const render = charts.get(doc.view);
  if (!render) throw Error('不支持此视图');
  return `${head}<div id="plot"></div><div id="choice" role="status"></div>${json(chartSample(doc))}
<script>
const {fields,data}=JSON.parse(document.getElementById('sample').textContent);
const host=document.getElementById('plot'),scheme=matchMedia('(prefers-color-scheme:dark)');
const theme=()=>document.documentElement.classList.toggle('dark',scheme.matches);
theme();scheme.addEventListener('change',theme);
(${mountChart})(host,${render},${JSON.stringify(chartCss)},fields,data,{},value=>document.getElementById('choice').textContent=value?.label||'',()=>{},(${tableValueParser})());
</script></main></body></html>`;
}
