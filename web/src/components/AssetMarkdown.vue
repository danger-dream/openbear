<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ConsoleMarkdown from '../views/consoleView/ConsoleMarkdown.vue';
import { copyAssetText } from './assetLibrary.js';

const props = defineProps({ text: String, query: String });
const root = ref(null);
function copyCode(event) {
  const button = event.target.closest('.md-code-copy');
  if (button) copyAssetText(button.closest('.md-code-block')?.querySelector('pre code')?.textContent, '代码');
}
function headings() { return [...(root.value?.querySelectorAll('h1,h2,h3,h4,h5,h6') || [])]; }
function clearHighlight() { window.CSS?.highlights?.delete('asset-match'); }
onBeforeUnmount(clearHighlight);
async function locate() {
  clearHighlight();
  if (!props.query) return;
  await nextTick();
  if (!root.value || !props.query) return;
  const walker = document.createTreeWalker(root.value, NodeFilter.SHOW_TEXT);
  const needle = props.query.toLowerCase();
  for (let node; (node = walker.nextNode());) {
    const start = node.nodeValue.toLowerCase().indexOf(needle);
    if (start < 0 || node.parentElement.closest('button')) continue;
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, Math.min(node.length, start + props.query.length));
    const box = root.value.closest('.al-scroll');
    if (box) {
      const rect = range.getBoundingClientRect(), pane = box.getBoundingClientRect();
      box.scrollTop += rect.top > pane.bottom - 30 ? rect.top - pane.top - 70 : 0;
    }
    if (window.CSS?.highlights && window.Highlight) CSS.highlights.set('asset-match', new Highlight(range));
    break;
  }
}
onMounted(locate);
watch(() => [props.query, props.text], locate);
defineExpose({ headings });
</script>

<template>
  <div ref="root" class="al-markdown" @click="copyCode">
    <ConsoleMarkdown :text="text || '暂无正文'" :artifact-cards="false" />
  </div>
</template>
