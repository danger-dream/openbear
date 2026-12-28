import {computed, onBeforeUnmount, ref, shallowRef, watch} from 'vue';
import {Api} from '../../api.js';
import {checked, failure} from './templates.js';

export function usePreview(props) {
  const params = computed({
    get: () => props.prefs.params ?? props.runtime,
    set: value => { props.prefs.params = value; },
  });
  const last = shallowRef(null), error = ref(''), running = ref(false);
  const fresh = computed(() => !error.value && last.value && last.value.name === props.row.name
    && last.value.content === props.row.content && last.value.json === params.value);
  const output = computed(() => !error.value && (fresh.value || props.prefs.auto) ? last.value?.text : undefined);
  const status = computed(() => {
    if (error.value) return '渲染失败';
    if (running.value) return '渲染中…';
    if (fresh.value) return `${last.value.at} · ${last.value.ms} ms`;
    if (!props.prefs.auto) return '点击「渲染」查看结果';
    return last.value ? '上次结果 · 更新中' : '等待渲染…';
  });
  // Coalesce bursts behind the in-flight request. Never publish its response
  // against newer content or a different set of runtime parameters.
  let timer, generation = 0, queued = false;
  function cancel() {
    clearTimeout(timer);
    queued = false;
    generation++;
  }
  async function render() {
    clearTimeout(timer);
    if (!props.visible) return;
    if (running.value) { queued = true; return; }
    const id = ++generation;
    const {name, content} = props.row, json = params.value;
    running.value = true;
    error.value = '';
    const start = performance.now();
    try {
      let data;
      try { data = JSON.parse(json); } catch { /* report malformed or non-object input together */ }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('预览参数必须是有效的 JSON 对象。请检查双引号、括号和逗号，或重置为运行时参数。');
      if (!content.trim()) throw new Error('请先输入模板正文。');
      const result = checked(await Api.previewTemplate(data, content, name));
      if (id !== generation) return;
      last.value = {name, content, json, text: result.prompt ?? '', ms: result.ms ?? Math.round(performance.now() - start),
        at: new Date().toLocaleTimeString('zh-CN', {hour12: false})};
    } catch (e) {
      if (id === generation) error.value = failure(e);
    } finally {
      running.value = false;
      if (queued) { queued = false; void render(); }
    }
  }
  function schedule(delay) {
    cancel();
    error.value = '';
    if (props.visible && props.prefs.auto && !fresh.value) timer = setTimeout(render, delay);
  }
  watch([() => props.row.name, () => props.row.content, params], () => schedule(560), {flush: 'sync'});
  watch([() => props.visible, () => props.prefs.auto], () => schedule(120), {immediate: true, flush: 'sync'});
  onBeforeUnmount(cancel);
  return {params, output, fresh, error, running, status, render};
}
