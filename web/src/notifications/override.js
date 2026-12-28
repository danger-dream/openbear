import {computed, ref, shallowRef} from 'vue';

// Kept outside config: the optional routing API has its own persistence and
// must never be serialized into a job revision or a webhook's request ID.
export function createNotificationOverride(api, source) {
  const targets = shallowRef(null), selected = ref(null), saved = ref(null);
  const error = ref(''), loading = ref(false), uncertain = ref(false);
  const dirty = computed(() => uncertain.value || JSON.stringify(selected.value) !== JSON.stringify(saved.value));
  let generation = 0;
  function discard() {
    selected.value = saved.value && [...saved.value];
    uncertain.value = false;
  }
  async function load(id) {
    const run = ++generation;
    targets.value = null;
    saved.value = null;
    discard();
    error.value = '';
    loading.value = true;
    try {
      const data = await api.notificationSettings();
      if (run !== generation) return;
      if (!Array.isArray(data.targets) || !data.overrides) throw new Error('unsupported');
      targets.value = data.targets;
      const ids = id && data.overrides[`${source}:${id}`];
      saved.value = Array.isArray(ids) ? [...ids] : null;
      discard();
    } catch (e) {
      if (run === generation) error.value = [404,405].includes(e?.response?.status) || e.message === 'unsupported'
        ? '当前主控不支持按设备指定目标。' : '接收目标加载失败。保存其他配置不会改动原有目标。';
    } finally { if (run === generation) loading.value = false; }
  }
  async function commit(id) {
    if (!dirty.value) return;
    if (!id) throw new Error('未取得已保存的编号');
    const run = generation, ids = selected.value && [...selected.value];
    try {
      const result = await api.changeNotification({action:'override', key:`${source}:${id}`, targets:ids});
      if (result?.ok === false) throw new Error(result.error || '保存失败');
      if (run !== generation) return;
      saved.value = ids;
      uncertain.value = false;
    } catch (e) {
      if (run === generation) uncertain.value = true; // a lost reply can hide a committed write
      throw e;
    }
  }
  return {targets, selected, loading, error, dirty, load, commit, discard, dispose() { generation++; }};
}
