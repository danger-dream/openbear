import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { Api, apiError } from '../api';
import { useAdminPhone } from '../adminViewport.js';
import {useWorkspaceRefresh} from '../workspaceCache.js';

// Both layouts share the same selection; only an open phone sheet may retain its detail.
export function useAssetDetail(kind, items, editing, scope = items) {
  const phone = useAdminPhone();
  const open = ref(false), id = ref(null), detail = shallowRef(null), error = ref(''), loading = ref(false);
  // A full-text search may temporarily have no matches while its bodies reload.
  const selected = computed(() => phone.value
    ? scope.value.find(row => row.id === id.value)
    : items.value.find(row => row.id === id.value) || items.value[0]);
  let generation = 0;
  async function read() {
    const request = ++generation;
    const item = selected.value;
    detail.value = null;
    loading.value = false;
    error.value = '';
    if (editing.value || !item || item.previewOnly || (phone.value && !open.value)) return;
    loading.value = true;
    try {
      const result = await Api[{ mem: 'entry', doc: 'doc', secret: 'secret' }[kind]](item.id);
      if (request !== generation) return;
      if (!result?.item || result.ok === false || result.item.id !== item.id) throw new Error(result?.error || '条目不存在');
      detail.value = result.item;
    } catch (err) {
      if (request === generation) error.value = apiError(err);
    } finally { if (request === generation) loading.value = false; }
  }
  function select(item) {
    id.value = item.id;
    if (phone.value) open.value = true;
  }
  watch(phone, isPhone => { open.value = isPhone && editing.value; });
  watch(selected, item => {
    if (!item && !editing.value) open.value = false;
  });
  watch([selected, open, editing, phone], read, { immediate: true });
  onBeforeUnmount(() => { generation++; });
  return { phone, open, id, selected, detail, error, loading, read, select };
}

// The list endpoint only returns document metadata. Build a local index on first search,
// bounded to this list revision. A new keystroke reuses the same in-flight reads.
export function useDocumentBodies(items, query) {
  const bodies = shallowRef(new Map()), pending = ref(false), failed = ref(false);
  let revision = 0, started = false;
  async function index() {
    if (pending.value) return;
    const run = revision;
    started = true;
    failed.value = false;
    pending.value = true;
    const next = new Map(bodies.value);
    const queue = items.value.filter(row => !row.previewOnly && !next.has(row.id));
    let cursor = 0;
    async function worker() {
      while (cursor < queue.length && run === revision) {
        const row = queue[cursor++];
        try {
          const { item } = await Api.doc(row.id);
          if (!item || item.id !== row.id) throw new Error('文档不存在');
          next.set(row.id, item.content || '');
        } catch { if (run === revision) failed.value = true; }
      }
    }
    await Promise.all(Array.from({length: Math.min(queue.length, 4)}, worker));
    if (run === revision) { bodies.value = next; pending.value = false; }
  }
  function clearIndex() {
    revision++; started = false; pending.value = false; failed.value = false; bodies.value = new Map();
  }
  watch(items, clearIndex);
  useWorkspaceRefresh(null, () => {
    // An active search owns its results. Drop derived text for closed searches,
    // and invalidate any pending workers so they cannot repopulate the map.
    if (!query.value) clearIndex();
  });
  watch([items, query], () => { if (!started && query.value && items.value.length) index(); });
  onBeforeUnmount(() => { revision++; });
  return { bodies, pending, failed, index };
}
