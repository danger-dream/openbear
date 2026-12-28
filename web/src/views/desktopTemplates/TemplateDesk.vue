<script setup>
import {computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue';
import {ArrowLeft, Cable, ChevronDown, CircleHelp, GripVertical, ListChecks, Play, RotateCcw, Search, Settings2, Trash2, Undo2} from '@lucide/vue';
import {defineLazyView} from '../../lazyView.js';
import {dirty, personaBlocked, roles, size, uses} from './templates.js';
import {usePreview} from './usePreview.js';
import DocumentSearch from './DocumentSearch.vue';

const props = defineProps({row: Object, rows: Array, prefs: Object, runtime: String, visible: Boolean, width: Number,
  tokenCount: Function, renderMarkdown: Function, saving: Boolean, initialQuery: String, issue: String});
const emit = defineEmits(['back', 'save', 'edit', 'undo', 'remove']);
const TemplateCode = defineLazyView(() => import('./TemplateCode.vue'), '模板编辑器');
const editor = shallowRef(null), preview = ref(null), nameInput = ref(null), search = ref(null), host = ref(null);
const {params, output, fresh, error, running, status, render} = usePreview(props);
const layer = ref(''), cursor = ref(1), side = ref('text'), layout = ref('split'), ratio = ref(.54), link = ref(true);
const dragging = ref(null), wide = computed(() => props.width >= 676);
const mode = computed(() => wide.value ? layout.value : side.value);
const writer = computed(() => Math.max(320, Math.min(props.width - 326, Math.round(props.width * ratio.value))));
const tags = computed(() => uses(props.row.saved));
const summary = computed(() => tags.value.join('、') || '未启用');
const blocked = computed(() => personaBlocked(props.row.saved));
const modified = computed(() => dirty(props.row));
const shortcutKey = document.documentElement.classList.contains('obd-mac') ? '⌘' : 'Ctrl+';
const views = [{id: 'text', title: '正文'}, {id: 'split', title: '并排'}, {id: 'output', title: '预览'}];
const sections = computed(() => props.row.content.split('\n').flatMap((text, index) => {
  const match = /^(#{1,6})\s+(.+)/.exec(text);
  return match ? [{line: index + 1, title: '　'.repeat(match[1].length - 1) + match[2].slice(0, 72)}] : [];
}));
const sourceChars = computed(() => size(props.row.content));
const outputChars = computed(() => size(output.value || ''));
const sourceTokens = ref(props.tokenCount(props.row.content));
// Tokenizing a long template on every keystroke blocks Monaco's input events.
watch(() => props.row.content, (text, _, cleanup) => {
  if (text.length < 10000) { sourceTokens.value = props.tokenCount(text); return; }
  sourceTokens.value = null;
  const timer = setTimeout(() => { sourceTokens.value = props.tokenCount(text); }, 180);
  cleanup(() => clearTimeout(timer));
});
const outputTokens = computed(() => props.tokenCount(output.value));
const lengths = computed(() => fresh.value && sourceTokens.value ? `长度比 ${(outputTokens.value / sourceTokens.value).toFixed(2)}×` : '');
const formatted = computed(() => props.renderMarkdown(output.value));
const snippets = [
  ['变量 · 点号取值', '[[ runtimeInfo.host ]]'],
  ['工作目录', '[[ workspaceDir ]]'],
  ['运行信息', '[[ helpers.runtimeLine(runtimeInfo, defaultThinkLevel) ]]'],
  ['内置工具清单', '[[ helpers.toolLines(builtinToolNames, builtinToolSummaries) ]]'],
  ['MCP 工具清单', '[[ helpers.toolLines(mcpToolNames, mcpToolSummaries) ]]'],
  ['条件 · 检查数组成员', "@if helpers.has(toolNames,'gateway')\n  ...内容...\n@endif"],
  ['循环 · 每轮展开的完整记忆', '@each e in memory.expandedEntries\n## [[ e.title ]][[ helpers.noteSuffix(e.note) ]]\n[[ e.body ]]\n@endeach'],
  ['循环 · MCP 服务说明', '@each item in mcpServerInstructions\n## [[ item.server ]]\n[[ item.instructions ]]\n@endeach'],
  ['可用 Agent · availableAgents / agents.available', '@each a in availableAgents\n- [[ a.name ]]：[[ a.scenario ]]\n@endeach'],
];
const memoryFields = [
  ['memory.byCat.memory', '长期记忆条目'], ['memory.byCat.tools', '工具说明条目'],
  ['memory.groupsByCat.memory', '长期记忆分组'], ['memory.groupsByCat.tools', '工具说明分组'],
  ['memory.secretNames', '凭证名称索引'], ['memory.docNames', '文档名称索引'],
];
const roleHint = role => {
  if (props.row.saved?.[role.field]) return role.hint;
  const saved = props.rows.find(row => row.saved?.[role.field])?.saved;
  return saved ? `当前：${saved.name}` : '尚未设置';
};
function choose(value) {
  layer.value = '';
  if (value !== 'split') side.value = value;
  layout.value = wide.value ? value : 'split';
}
function show(sideName) {
  if (mode.value !== 'split') choose(sideName);
  else side.value = sideName;
}
function changeRatio(n) {
  ratio.value = Math.min(.85, Math.max(.15, n / props.width));
}
function startDrag(e) {
  if (e.button !== 0) return;
  e.currentTarget.setPointerCapture(e.pointerId);
  dragging.value = {id: e.pointerId, start: writer.value, x: e.clientX};
  e.preventDefault();
}
function drag(e) {
  const point = dragging.value;
  if (point && point.id === e.pointerId) changeRatio(point.start + e.clientX - point.x);
}

// Synchronize reading progress, not line numbers: loops and runtime inserts can
// change both document length and wrapping. Ignore the reciprocal scroll event.
let guard, resize, frame;
const subscriptions = [];
function follow(from) {
  const code = editor.value, out = preview.value;
  if (!code || !out || !props.visible || !out.clientHeight || !link.value || mode.value !== 'split' || !fresh.value) return;
  const sourceMax = code.getScrollHeight() - code.getLayoutInfo().height;
  const outputMax = out.scrollHeight - out.clientHeight;
  if (sourceMax <= 0 || outputMax <= 0) return;
  const source = from === 'text';
  const position = source ? code.getScrollTop() : out.scrollTop;
  if (guard?.from === from && Math.abs(guard.y - position) < 1.5) { guard = null; return; }
  guard = null;
  const y = Math.round(source ? position / sourceMax * outputMax : position / outputMax * sourceMax);
  if (Math.abs(y - (source ? out.scrollTop : code.getScrollTop())) < 1.5) return;
  guard = {from: source ? 'output' : 'text', y};
  if (source) out.scrollTop = y;
  else code.setScrollTop(y);
}
function relink() {
  if (!props.visible) return;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    if (!props.visible) return;
    guard = null;
    if (!editor.value?.hasTextFocus()) search.value?.reveal();
    follow(side.value);
  });
}
function onPreviewScroll() {
  if (!props.visible || !preview.value.clientHeight || !output.value) return;
  props.row.view.preview = preview.value.scrollTop;
  follow('output');
}
function ready(code) {
  editor.value = code;
  if (props.row.view.editor) code.restoreViewState(props.row.view.editor);
  cursor.value = code.getPosition().lineNumber;
  subscriptions.push(code.onDidChangeCursorPosition(e => { cursor.value = e.position.lineNumber; }),
    code.onDidScrollChange(e => { if (e.scrollTopChanged) follow('text'); }),
    code.onDidLayoutChange(relink), code.onDidFocusEditorText(() => { side.value = 'text'; }));
  const needle = props.initialQuery;
  if (props.visible && needle && props.row.content.toLowerCase().includes(needle.toLowerCase())) search.value.open(needle);
  relink();
}
watch([output, () => props.prefs.format], () => {
  if (output.value && preview.value) preview.value.scrollTop = props.row.view.preview || 0;
  relink();
}, {flush: 'post'});
watch([mode, link, () => props.visible], () => {
  layer.value = '';
  dragging.value = null;
  if (mode.value !== 'split') side.value = mode.value;
  relink();
}, {flush: 'post'});
watch([() => props.row.name, () => props.row.content], () => emit('edit'));
watch(() => props.issue, issue => { if (issue) layer.value = ''; });
onMounted(() => {
  if (!props.row.saved) { nameInput.value.focus(); nameInput.value.select(); }
  resize = new ResizeObserver(relink);
  resize.observe(preview.value);
});
onBeforeUnmount(() => {
  cancelAnimationFrame(frame);
  resize?.disconnect();
  if (editor.value) props.row.view.editor = editor.value.saveViewState();
  for (const handle of subscriptions) handle.dispose();
});

function insert(value, complete = false) {
  const code = editor.value;
  if (!code) return;
  layer.value = '';
  const range = code.getSelection();
  const model = code.getModel();
  const block = value.startsWith('@');
  if (block && range.startColumn > 1) value = '\n' + value;
  const cursor = model.getOffsetAt(range.getStartPosition()) + value.replaceAll('\n', model.getEOL()).length;
  if (block && range.endColumn < model.getLineMaxColumn(range.endLineNumber)) value += '\n';
  code.focus();
  code.pushUndoStop();
  code.executeEdits('template', [{range, text: value, forceMoveMarkers: true}]);
  if (complete) code.setPosition(model.getPositionAt(cursor));
  code.pushUndoStop();
  code.revealPositionInCenterIfOutsideViewport(code.getPosition());
  if (complete) code.trigger('template', 'editor.action.triggerSuggest', {});
}
function jumpSection(event) {
  const n = Number(event.target.value);
  event.target.value = '';
  if (n) search.value.jump(n);
}
function toggle(panel) {
  layer.value = layer.value === panel ? '' : panel;
}
function outside(e) {
  if (layer.value && !e.target.closest('.tpl-layer, [aria-expanded]')) layer.value = '';
}
function find() { layer.value = ''; search.value.open(); }
function goLine() { layer.value = ''; search.value.showLine(); }
function focusMissing(name) {
  layer.value = '';
  if (name) nameInput.value.focus();
  else { show('text'); nextTick(() => editor.value?.focus()); }
}
function shortcut(e) {
  const key = e.key.toLowerCase(), cmd = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
  if (cmd && key === 'f') find();
  else if (cmd && key === 'g') goLine();
  else if (cmd && key === 's') emit('save');
  else if (key === 'f3' && search.value.panel === 'find') search.value.step(e.shiftKey ? -1 : 1);
  else if (key === 'escape') {
    if (layer.value) {
      host.value.querySelector('[aria-expanded="true"]')?.focus({preventScroll: true});
      layer.value = '';
    } else if (search.value.panel && !host.value.querySelector('.suggest-widget.visible')) search.value.close();
    else return;
  } else return;
  e.preventDefault();
  e.stopPropagation();
}
defineExpose({shortcut, focusMissing});
</script>

<template>
  <div class="tpl-editor" ref="host" :data-mode="mode" :data-ob-key="row.saved && `template:${row.saved.id}`" @pointerdown="outside">
    <header class="tpl-heading">
      <h2>提示词模板</h2>
      <div class="tpl-tools">
        <button class="tpl-btn quiet tpl-back" :disabled="saving" @click="emit('back')"><ArrowLeft />模板库</button>
        <div class="tpl-segments" role="group" aria-label="编辑视图">
          <template v-for="view in views" :key="view.id">
            <button v-if="wide || view.id !== 'split'" :aria-pressed="mode === view.id" @click="choose(view.id)">{{ view.title }}</button>
          </template>
        </div>
        <button class="tpl-btn quiet tpl-find-btn" aria-label="查找正文或预览" :title="`查找 ${shortcutKey}F`" @click="find"><Search /><span>查找</span></button>
        <button class="tpl-btn primary tpl-save" :disabled="saving || !modified" :title="`保存 ${shortcutKey}S`" @click="emit('save')">保存</button>
      </div>
    </header>
    <div class="tpl-ident">
      <label class="tpl-input tpl-name"><span>名称</span><input ref="nameInput" v-model="row.name" type="text" aria-label="模板名称" placeholder="输入模板名称" autocomplete="off" /></label>
      <button class="tpl-btn quiet tpl-uses" aria-controls="tpl-roles" :aria-label="`用途：${summary}`" :title="summary" :aria-expanded="layer === 'roles'" @click="toggle('roles')">
        <span>用途</span>{{ tags.length > 1 ? `${tags.length} 项` : summary }}<ChevronDown />
      </button>
      <button class="tpl-btn quiet icon tpl-delete" :disabled="saving" :title="row.saved ? '删除模板' : '放弃新建'" :aria-label="row.saved ? '删除模板' : '放弃新建'" @click="emit('remove')"><Trash2 /></button>
      <section v-if="layer === 'roles'" id="tpl-roles" class="tpl-layer tpl-roles" aria-label="模板用途">
        <div v-for="role in roles" :key="role.field" class="tpl-role">
          <span>{{ role.title }}<small>{{ roleHint(role) }}</small></span>
          <span v-if="row.saved?.[role.field]" class="tpl-in-use">使用中</span>
          <button v-else class="tpl-btn" :disabled="saving" :aria-label="`设为${role.kind === 'agent' ? ' ' : ''}${role.title}`" @click="emit('save', role.field)">设为此用途</button>
        </div>
        <label class="tpl-role">
          <span>作为人设<small>{{ blocked ? 'Agent 和页面助手提示词不能作为人设' : row.saved?.is_active ? '主控模板在人设列表中显示为「系统默认」' : '可在新会话、目录和会话属性中选择' }}</small></span>
          <input type="checkbox" class="tpl-switch" role="switch" aria-label="作为人设" :checked="!!row.saved?.is_persona && !blocked" :disabled="saving || blocked" @click.prevent="emit('save', 'is_persona', !row.saved?.is_persona)" />
        </label>
        <p>每种提示词只启用一份模板。更改用途会一并保存当前编辑，不改写已有会话。</p>
      </section>
    </div>
    <DocumentSearch ref="search" :content="row.content" :editor="editor" :preview="preview" :output="output" :format="prefs.format"
                    :mode="mode" :side="side" :visible="visible" :cursor="cursor" @show="show" />
    <slot />
    <div class="tpl-desk">
      <section v-show="mode !== 'output'" class="tpl-card tpl-writing" :style="mode === 'split' ? {flex: `0 0 ${writer}px`} : null"
               @wheel.passive="side = 'text'" @pointerdown="side = 'text'">
        <div class="tpl-bar">
          <strong class="tpl-label">正文</strong>
          <span v-if="modified" class="tpl-dirty" title="未保存">未保存</span>
          <button v-if="modified && row.saved" class="tpl-btn quiet icon" :disabled="saving" aria-label="还原到上次保存" title="还原到上次保存" @click="emit('undo')"><Undo2 /></button>
          <label class="tpl-outline"><ListChecks /><span>标题</span><ChevronDown /><select aria-label="按标题跳转" title="按标题跳转" :disabled="!editor" @change="jumpSection">
            <option value="" disabled selected>{{ sections.length ? '跳至标题' : '暂无标题' }}</option><option v-for="heading in sections" :key="heading.line" :value="heading.line">{{ heading.title }}</option>
          </select></label>
          <button class="tpl-btn quiet" :disabled="!editor" title="输入 [[ 补全变量" @click="insert('[[', true)">[[ ]] 变量</button>
          <button class="tpl-btn quiet" :disabled="!editor" title="行首输入 @ 补全指令" @click="insert('@', true)">@ 指令</button>
          <button class="tpl-btn quiet tpl-right" aria-label="语法说明" title="语法说明" :aria-expanded="layer === 'guide'" aria-controls="tpl-guide" @click="toggle('guide')"><CircleHelp />语法</button>
        </div>
        <section v-if="layer === 'guide'" class="tpl-layer tpl-guide" id="tpl-guide" aria-label="模板语法说明">
          <p>输入 <code>[[</code> 补全变量或函数，行首输入 <code>@</code> 补全指令。用 ↑ ↓ 选择，回车插入，Esc 收起。点击示例可直接插入正文。</p>
          <button v-for="[title, code] in snippets" :key="title" :disabled="!editor" class="tpl-snippet" @click="insert(code)"><span>{{ title }}</span><code>{{ code }}</code></button>
          <p>Agent 模板中的 MCP 名单与服务说明只来自本轮授权工具，不包含未授权服务；服务说明不扩大权限。</p>
          <b>记忆数据</b>
          <p v-for="[key, description] in memoryFields" :key="key"><code>{{ key }}</code> {{ description }}</p>
          <button class="tpl-btn" @click="toggle('guide')">收起说明</button>
        </section>
        <TemplateCode v-model="row.content" :visible="visible" :narrow="width <= 525" :runtime="runtime" :params="params" @ready="ready" />
        <div class="tpl-foot">
          <button class="tpl-btn quiet tpl-cursor" :title="`跳到行 ${shortcutKey}G`" :disabled="!editor" @click="goLine">第 {{ cursor }} 行</button>
          <span>{{ sourceChars }} 字 · {{ sourceTokens?.toLocaleString('zh-CN') ?? '…' }} tokens</span>
        </div>
      </section>
      <div v-if="mode === 'split'" class="tpl-grip" :class="{dragging}" tabindex="0" role="separator" aria-label="调整正文和预览宽度" aria-orientation="vertical"
           :aria-valuemin="320" :aria-valuemax="width - 326" :aria-valuenow="writer" :aria-valuetext="`正文占 ${Math.round(100 * writer / width)}%`" title="拖动调整分栏，双击还原"
           @pointerdown="startDrag" @pointermove="drag" @lostpointercapture="dragging = null" @dblclick="ratio = .54"
           @keydown.left.prevent="changeRatio(writer - 24)" @keydown.right.prevent="changeRatio(writer + 24)" @keydown.enter.prevent="ratio = .54"><GripVertical /></div>
      <section v-show="mode !== 'text'" class="tpl-card tpl-preview" @wheel.passive="side = 'output'" @pointerdown="side = 'output'">
        <div class="tpl-bar">
          <strong class="tpl-label">预览</strong>
          <div class="tpl-segments" role="group" aria-label="输出显示方式">
            <button :aria-pressed="prefs.format === 'raw'" @click="prefs.format = 'raw'">原文</button>
            <button :aria-pressed="prefs.format === 'md'" aria-label="Markdown 排版" @click="prefs.format = 'md'">排版</button>
          </div>
          <button v-if="mode === 'split'" class="tpl-btn quiet tpl-link" :aria-pressed="link" aria-label="联动滚动" title="联动滚动" @click="link = !link"><Cable /><span>联动滚动</span></button>
          <label class="tpl-auto tpl-right" title="自动预览">自动<input v-model="prefs.auto" class="tpl-switch" type="checkbox" role="switch" aria-label="自动预览" /></label>
          <button class="tpl-btn quiet tpl-params" title="预览参数" aria-label="预览参数" aria-controls="tpl-params" :aria-expanded="layer === 'params'" @click="toggle('params')"><Settings2 />参数</button>
          <button class="tpl-btn tpl-render" :disabled="running" @click="render"><Play />渲染</button>
        </div>
        <section v-if="layer === 'params'" id="tpl-params" class="tpl-layer" aria-label="预览参数">
          <label for="tpl-json">示例运行参数 · JSON 对象</label>
          <p>默认来自主控当前运行时。预览使用当前记忆库，参数和结果会记入渲染日志。</p>
          <textarea id="tpl-json" class="tpl-json" v-model="params" autocomplete="off" spellcheck="false" aria-label="示例运行参数 JSON" />
          <div class="tpl-actions">
            <button class="tpl-btn quiet" title="重置为当前运行时参数" @click="prefs.params = null"><RotateCcw />重置为示例</button>
            <button class="tpl-btn quiet" @click="toggle('params')">关闭</button>
            <button class="tpl-btn" :disabled="running" @click="toggle('params'); render()">立即渲染</button>
          </div>
        </section>
        <div class="tpl-result" ref="preview" tabindex="0" aria-label="预览结果" @focus="side = 'output'" @scroll="onPreviewScroll">
          <div v-if="error" class="tpl-issue" role="alert">{{ error }}</div>
          <p v-else-if="output === undefined" class="tpl-empty">{{ prefs.auto || running ? '等待渲染…' : '自动预览已关闭。点击「渲染」查看最新结果。' }}</p>
          <p v-else-if="!output" class="tpl-empty">输出为空</p>
          <pre v-else-if="prefs.format === 'raw'" class="tpl-raw">{{ output }}</pre>
          <div v-else class="pm-md-preview tpl-md" v-html="formatted"></div>
        </div>
        <div class="tpl-foot" :title="[status, lengths].filter(Boolean).join(' · ')">
          <span class="tpl-status" role="status">{{ status }}</span>
          <span v-if="lengths" class="tpl-ratio">{{ lengths }}</span>
          <span v-if="fresh">{{ outputChars }} 字 · {{ outputTokens.toLocaleString('zh-CN') }} tokens</span>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped src="./desk.css"></style>
