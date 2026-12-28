<script setup>
import {onBeforeUnmount, onMounted, ref, watch} from 'vue';
import * as monaco from 'monaco-editor';
import MdEditor from '../../components/MdEditor.vue';

const props = defineProps({modelValue: String, narrow: Boolean, params: String, runtime: String, visible: Boolean});
const emit = defineEmits(['update:modelValue', 'ready']);
const host = ref(null);
let editor, marks, extra, contentListener, highlightTimer;

function decorate() {
  const model = editor.getModel();
  const matches = model.findMatches('\\[\\[[^\\n\\[\\]]*?\\]\\]|^[ \\t]*@(?:if|each|else|endif|endeach|raw|endraw)\\b|^#{1,6}(?=\\s)', false, true, true, null, false, 50000);
  marks.set(matches.map(({range}) => ({range, options: {
    inlineClassName: model.getValueInRange(range).startsWith('[[') ? 'tpl-variable' : 'tpl-directive',
  }})));
}
function dimensions() {
  if (!editor) return;
  const style = getComputedStyle(host.value);
  const touch = matchMedia('(pointer: coarse) and (max-width: 760px)').matches;
  editor.updateOptions({
    fontFamily: style.getPropertyValue('--ob-font-mono').trim(),
    fontSize: parseFloat(style.getPropertyValue(touch ? '--ob-size-section' : '--ob-size-body')),
    lineHeight: props.narrow ? 25 : 24,
    lineNumbers: props.narrow ? 'off' : 'on', lineNumbersMinChars: 4,
    lineDecorationsWidth: props.narrow ? 12 : 22,
    padding: {top: props.narrow ? 11 : 13, bottom: 16},
  });
}

// MdEditor supplies the full built-in template vocabulary. Add only custom
// JSON paths from this preview, and only for this exact editor model.
function customPaths() {
  extra?.dispose();
  if (!editor || !props.visible || props.params === props.runtime) return;
  const model = editor.getModel();
  let data, defaults;
  try { data = JSON.parse(props.params); defaults = JSON.parse(props.runtime); } catch { return; }
  const paths = [];
  function visit(value, known, prefix = '', level = 0) {
    if (level > 4 || !value || typeof value !== 'object' || Array.isArray(value)) return;
    for (const key of Object.keys(value)) {
      if (!/^[A-Za-z_]\w*$/.test(key)) continue;
      const path = prefix + key;
      if (!known || !Object.hasOwn(known, key)) paths.push(path);
      visit(value[key], known?.[key], `${path}.`, level + 1);
    }
  }
  visit(data, defaults);
  if (!paths.length) return;
  extra = monaco.languages.registerCompletionItemProvider({language: 'markdown', scheme: model.uri.scheme, pattern: model.uri.path}, {
    triggerCharacters: ['[', '.'],
    provideCompletionItems(target, {lineNumber, column}) {
      if (target !== model) return;
      const match = /\[\[\s*([\w.]*)$/.exec(model.getLineContent(lineNumber).slice(0, column - 1));
      if (!match) return;
      const range = new monaco.Range(lineNumber, match.index + 1, lineNumber, column);
      return {suggestions: paths.filter(path => path.toLowerCase().startsWith(match[1].toLowerCase())).map(path => ({
        label: `[[ ${path} ]]`, insertText: `[[ ${path} ]]`, kind: monaco.languages.CompletionItemKind.Variable,
        detail: '预览参数', range, filterText: `[[ ${path} ]] ${path}`,
      }))};
    },
  });
}

onMounted(() => {
  // MdEditor owns the model, worker, theme and standard completion provider.
  // Scope extra behaviors to its public Monaco instance, never the focused editor.
  editor = monaco.editor.getEditors().find(item => host.value.contains(item.getDomNode()));
  editor.updateOptions({
    ariaLabel: '模板正文', autoClosingBrackets: 'never', folding: false, renderWhitespace: 'none',
    // Search marks are document-local. Never start Monaco's cross-editor word highlighter.
    occurrencesHighlight: 'off', selectionHighlight: false,
    unicodeHighlight: {allowedLocales: {'zh-hans': true, 'zh-hant': true}},
    scrollbar: {verticalScrollbarSize: 8, horizontalScrollbarSize: 8},
    suggestFontSize: parseFloat(getComputedStyle(host.value).getPropertyValue('--ob-size-control')), suggestLineHeight: 28,
  });
  dimensions();
  customPaths();
  marks = editor.createDecorationsCollection();
  decorate();
  contentListener = editor.onDidChangeModelContent(() => {
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(decorate, 80);
  });
  emit('ready', editor);
});
watch(() => props.narrow, dimensions);
watch([() => props.params, () => props.runtime, () => props.visible], customPaths);
onBeforeUnmount(() => {
  clearTimeout(highlightTimer);
  contentListener?.dispose();
  extra?.dispose();
  marks?.clear();
});
</script>

<template>
  <div ref="host" class="tpl-code">
    <MdEditor :model-value="modelValue" square language="markdown" completion-mode="template" @update:model-value="emit('update:modelValue', $event)" />
  </div>
</template>

<style scoped>
.tpl-code { position: relative; flex: 1 1 0; min-width: 0; min-height: 0; overflow: hidden; user-select: text; }
.tpl-code > div { border: 0; }
.tpl-code:focus-within::after { content: ''; position: absolute; inset: 0; pointer-events: none; box-shadow: inset 0 0 0 1px var(--ob-border-strong); }
.tpl-code :deep(.line-numbers) { font-size: var(--ob-size-caption); }
.tpl-code :deep(.line-numbers.active-line-number) { color: var(--ob-text-strong); font-weight: var(--ob-weight-title); }
.tpl-code :deep(.tpl-variable) { color: var(--ob-blue); }
.tpl-code :deep(.tpl-directive) { color: var(--ob-violet); }
.tpl-code :deep(.suggest-widget) {
  --vscode-editorSuggestWidget-selectedForeground: var(--ob-text-strong);
  --vscode-editorSuggestWidget-selectedIconForeground: var(--ob-text-strong);
  --vscode-editorSuggestWidget-focusHighlightForeground: rgb(var(--ob-indigo-rgb));
  --vscode-editorSuggestWidget-selectedBackground: var(--ob-chat-selected);
}
.tpl-code :deep(.suggest-widget .details-label) { opacity: 1 !important; color: var(--ob-text-subtle); font-size: var(--ob-size-caption) !important; }
@container templates (min-width: 526px) {
  .tpl-code :deep(.margin) { background: var(--ob-surface-raised); box-shadow: inset -12px 0 var(--ob-surface); }
  .tpl-code :deep(.margin::after) { content: ''; position: absolute; inset: 0 12px 0 auto; border-right: 1px solid var(--ob-border-soft); }
}
</style>
