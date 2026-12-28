<script setup>
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';
import {ChevronDown, ChevronUp, Search, X} from '@lucide/vue';

const props = defineProps({editor: Object, content: String, preview: HTMLElement, output: String, format: String,
  mode: String, side: String, visible: Boolean, cursor: Number});
const emit = defineEmits(['show']);
const panel = ref(''), field = ref(null), line = ref(null), number = ref(1);
const query = ref(''), strict = ref(false), target = ref('text'), total = ref(0), position = ref(0);
const lineCount = computed(() => props.content.split('\n').length);
let marks, matches = [], outputRange;
const registry = globalThis.CSS?.highlights;
const inactive = registry ? new Highlight() : null, active = registry ? new Highlight() : null;

// Index the rendered text (not the Markdown source), including matches spanning
// inline elements. Resolve offsets to DOM ranges only for highlights in use.
function previewMatches(root, needle) {
  const nodes = [], walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = '', node;
  while ((node = walker.nextNode())) {
    if (node.length) {
      nodes.push({node, start: text.length, end: text.length + node.length});
      text += node.data;
    }
  }
  const rx = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), strict.value ? 'gu' : 'giu');
  const hits = [];
  let cursor = 0;
  for (const match of text.matchAll(rx)) {
    const start = match.index, end = start + match[0].length;
    while (nodes[cursor].end <= start) cursor++;
    const a = nodes[cursor];
    while (nodes[cursor].end < end) cursor++;
    const b = nodes[cursor];
    hits.push({a, b, start, end});
  }
  return hits;
}
function clear() {
  marks?.clear();
  outputRange = null;
  if (!registry) return;
  inactive.clear(); active.clear();
  if (registry.get('ob-tpl-hits') === inactive) registry.delete('ob-tpl-hits');
  if (registry.get('ob-tpl-hit') === active) registry.delete('ob-tpl-hit');
}
function reveal(select = false) {
  if (!total.value || panel.value !== 'find' || !props.visible) return;
  if (target.value === 'text') {
    const hit = matches[position.value];
    if (select) props.editor.setSelection(hit);
    props.editor.revealRangeInCenter(hit);
  } else if (outputRange) {
    const box = props.preview.getBoundingClientRect();
    const first = outputRange.getClientRects()[0];
    if (first) props.preview.scrollTop += first.top - box.top - box.height * .4;
  }
}
function paint(locate, step = 0) {
  clear();
  const count = total.value = matches.length;
  if (!count) { position.value = 0; return; }
  position.value = (Math.min(position.value, count - 1) + step + count) % count;
  const here = position.value, from = count > 2500 ? Math.max(0, here - 350) : 0;
  const end = count > 2500 ? Math.min(count, here + 351) : count;
  if (target.value === 'text') {
    marks ??= props.editor.createDecorationsCollection();
    marks.set(matches.slice(from, end).map((range, i) => ({range, options: {
      inlineClassName: from + i === here ? 'tpl-hit' : 'tpl-hits',
    }})));
  } else {
    for (let i = from; i < end; i++) {
      const {a, b, start, end: stop} = matches[i];
      const range = document.createRange();
      range.setStart(a.node, start - a.start);
      range.setEnd(b.node, stop - b.start);
      if (i === here) { outputRange = range; active?.add(range); }
      else inactive?.add(range);
    }
    if (registry) {
      registry.set('ob-tpl-hits', inactive);
      registry.set('ob-tpl-hit', active);
    } else if (locate) {
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(outputRange);
    }
  }
  if (locate) reveal(true);
}
function scan(locate = true) {
  // Hide highlights while cached without losing our place in a long document.
  if (!props.visible) { clear(); return; }
  matches = [];
  if (panel.value === 'find' && query.value) {
    if (target.value === 'text' && props.editor) {
      matches = props.editor.getModel().findMatches(query.value, false, false, strict.value, null, false, Number.MAX_SAFE_INTEGER).map(m => m.range);
    } else if (target.value === 'output' && props.output) {
      matches = previewMatches(props.preview, query.value);
    }
  }
  paint(locate);
}
function step(by) {
  emit('show', target.value);
  paint(true, by);
}
function choose(side) {
  target.value = side;
  emit('show', side);
  nextTick(() => field.value?.focus());
}
function open(seed) {
  target.value = seed ? 'text' : props.mode === 'split' ? props.side : props.mode;
  const selection = window.getSelection();
  const selected = seed || (target.value === 'text'
    ? props.editor?.getModel().getValueInRange(props.editor.getSelection())
    : props.preview.contains(selection?.anchorNode) ? selection.toString() : '');
  if (selected && selected.length <= 250 && !selected.includes('\n')) query.value = selected;
  panel.value = 'find';
  choose(target.value);
  nextTick(() => { field.value?.select(); scan(); });
}
function close(focus = true) {
  const destination = panel.value === 'line' ? props.side : target.value;
  panel.value = '';
  clear();
  if (focus) {
    if (destination === 'text') props.editor?.focus();
    else props.preview.focus({preventScroll: true});
  }
}
function showLine() {
  close(false);
  number.value = props.cursor;
  panel.value = 'line';
  nextTick(() => { line.value?.focus(); line.value?.select(); });
}
function jump(n) {
  if (!props.editor || n < 1 || n > lineCount.value) return;
  close(false);
  emit('show', 'text');
  nextTick(() => {
    const editor = props.editor;
    if (!editor) return;
    const range = {startLineNumber: n, startColumn: 1, endLineNumber: n, endColumn: editor.getModel().getLineMaxColumn(n)};
    editor.setSelection(range);
    editor.focus();
    editor.revealRangeInCenter(range);
  });
}
watch([query, strict, target], () => { position.value = 0; scan(); }, {flush: 'post'});
watch(() => props.mode, mode => {
  if (panel.value === 'find' && mode !== 'split') target.value = mode;
});
watch(() => props.content, () => {
  if (target.value === 'text' && panel.value === 'find') scan(false);
}, {flush: 'post'});
watch([() => props.output, () => props.format], () => {
  if (target.value === 'output' && panel.value === 'find') scan();
}, {flush: 'post'});
watch([() => props.editor, () => props.visible], () => scan(), {flush: 'post'});
onBeforeUnmount(clear);
defineExpose({panel, open, close, step, showLine, jump, reveal});
</script>

<template>
  <div v-if="panel === 'find'" class="doc-find" role="search">
    <span class="tpl-select"><select aria-label="查找位置" :value="target" @change="choose($event.target.value)"><option value="text">正文</option><option value="output">预览</option></select><ChevronDown /></span>
    <label class="tpl-input doc-needle"><Search /><input v-model="query" ref="field" placeholder="查找内容" aria-label="查找内容" autocomplete="off" spellcheck="false" @keydown.enter="!$event.isComposing && step($event.shiftKey ? -1 : 1)" />
      <output aria-live="polite">{{ total ? `${position + 1} / ${total}` : query ? '无结果' : '' }}</output>
    </label>
    <button class="tpl-btn quiet icon" :aria-pressed="strict" aria-label="区分大小写" title="区分大小写" @click="strict = !strict">Aa</button>
    <button class="tpl-btn quiet icon" aria-label="上一个（Shift+Enter）" title="上一个（Shift+Enter）" :disabled="!total" @click="step(-1)"><ChevronUp /></button>
    <button class="tpl-btn quiet icon" aria-label="下一个（Enter）" title="下一个（Enter）" :disabled="!total" @click="step(1)"><ChevronDown /></button>
    <button class="tpl-btn quiet icon" aria-label="关闭查找（Esc）" title="关闭查找（Esc）" @click="close()"><X /></button>
  </div>
  <form v-else-if="panel === 'line'" class="jump-form" @submit.prevent="jump(number)">
    <label for="tpl-jump-line">跳到行</label>
    <input id="tpl-jump-line" ref="line" v-model.number="number" class="tpl-input" type="number" min="1" step="1" :max="lineCount" inputmode="numeric" required />
    <span>共 {{ lineCount }} 行</span><button class="tpl-btn primary" type="submit">前往</button>
    <button class="tpl-btn quiet icon" type="button" aria-label="取消跳转" title="取消跳转" @click="close()"><X /></button>
  </form>
</template>

<style scoped>
.doc-find, .jump-form { flex: none; display: flex; align-items: center; gap: 6px; min-height: 43px; padding: 5px 14px; background: var(--ob-surface-raised); border-bottom: 1px solid var(--ob-border); }
.doc-needle { flex: 1; max-width: min(640px, 65%); }
.doc-needle output, .jump-form span { font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); color: var(--ob-text-subtle); white-space: nowrap; }
.doc-find .tpl-btn[aria-pressed='true'] { color: var(--ob-blue); background: var(--ob-blue-soft); }
.jump-form .tpl-input { width: 96px; max-width: 30%; padding-block: 3px; color: var(--ob-text); }
@container templates (max-width: 527px) {
  .doc-find, .jump-form { padding-inline: 10px; gap: 4px; }
  .doc-needle { padding-inline: 6px; min-height: 36px; }
  .doc-find .doc-needle > svg { display: none; }
  .doc-find .tpl-select select { padding-inline: 7px 22px; min-height: 34px; }
  .doc-find .tpl-btn.icon { width: 32px; }
}
@container templates (max-width: 399px) {
  .doc-find { display: grid; grid-template-columns: 78px 1fr repeat(4, 32px); gap: 3px; padding: 5px 9px; }
  .doc-needle { grid-column: 1 / -1; grid-row: 1; max-width: none; }
  .doc-find .tpl-select { grid-column: 1; grid-row: 2; }
  .doc-find [aria-pressed] { grid-column: 3; }
  .jump-form .tpl-input { width: 66px; }
  .jump-form .tpl-btn.primary { padding-inline: 7px; }
}
</style>
