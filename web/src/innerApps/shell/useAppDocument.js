import {computed, onBeforeUnmount, shallowReactive, shallowRef, ref, watch} from 'vue';
import {request} from '../api.js';
import {chartIdentity, STATE_LIMIT} from '../render/guards.js';

const conflict = '其他位置已保存更改，未覆盖。当前输入只保留在本页，请在离开前另存。';
const tooLarge = `未保存：状态超过 ${STATE_LIMIT} 个字符（含格式），请缩短输入。`;

// Mount a replacement out of flow so the current picture survives a bad
// revision. Only a ready, current mount can save state or invoke operations.
export function useAppDocument(app, remove) {
  const current = shallowRef(null), pending = shallowRef(null), attempted = shallowRef(null);
  const loading = ref(false), error = ref('');
  const stages = computed(() => [current.value, pending.value].filter(Boolean));
  const doc = computed(() => current.value?.doc || pending.value?.doc);
  let sequence = 0, timeout, timer, queued, refreshing = false;
  const {appId} = app;
  // A draft exists only between an edit and its acknowledgement. It belongs to
  // the workspace (survives a pane close), never to another app/version or disk.
  const drafts = app.drafts ??= shallowReactive(new Map());

  function writable(stage) {
    return stage && stage === current.value && !stage.readonly && !loading.value && !app.deleted &&
      stage.doc.version === app.latest && !error.value;
  }
  function save() {
    clearTimeout(timer);
    if (!queued) return;
    const {stage, draft, value, ack} = queued;
    const {version} = stage.doc;
    queued = null;
    app.saving = (app.saving || Promise.resolve()).then(async () => {
      if (app.deleted || drafts.get(version) !== draft || draft.conflict) return ack(false);
      if (version !== app.latest || !Number.isSafeInteger(stage.revision)) {
        draft.warning = '版本已变化或服务暂不支持同步，输入只保留在本页。';
        return ack(false);
      }
      try {
        const result = await request('state', {appId, version, stateRevision: stage.revision, state: value});
        if (!result.ok || !Number.isSafeInteger(result.stateRevision)) throw Error();
        draft.revision = stage.revision = result.stateRevision;
        if (draft.value === value && drafts.get(version) === draft) drafts.delete(version);
        app.onSaved?.(version, result.stateRevision);
        ack(true);
      } catch (e) {
        draft.conflict = e.code === 'state_conflict' || e.code === 'version_conflict';
        draft.warning = draft.conflict ? conflict : e.code === 'too_large' ? tooLarge : '未能同步，输入只保留在本页。';
        ack(false);
      }
    });
  }
  function state(stage, value, ack = () => {}, issue = '') {
    if (!writable(stage)) return ack(false);
    // An edit can land after a peer's notification, during either the read
    // or the offscreen mount. Keep this exact stage and its original CAS base.
    if (refreshing) {
      refreshing = false;
      sequence++;
      clearTimeout(timeout);
      pending.value = null;
    }
    let text;
    try { text = value && typeof value === 'object' && JSON.stringify(value); } catch { /* not JSON */ }
    if (!text || text.length > STATE_LIMIT) {
      stage.warning = text || issue === 'too_large' ? tooLarge : '未保存：视图状态不符合保存要求。';
      return ack(false);
    }
    stage.warning = '';
    const {version} = stage.doc;
    const draft = drafts.get(version) || shallowReactive({revision: stage.revision});
    draft.value = app.viewState = JSON.parse(text);
    drafts.set(version, draft);
    if (draft.conflict) return ack(false);
    queued?.ack(false);
    queued = {stage, draft, value: draft.value, ack};
    clearTimeout(timer);
    timer = setTimeout(save, 180);
  }
  function select(stage, value) {
    if (stage !== current.value && stage !== pending.value) return;
    stage.selection = value?.label ? value : null;
    if (stage === current.value && !stage.readonly) {
      app.selection = stage.selection;
      app.selectedSnapshot = stage.doc.snapshot;
    }
  }
  function ready(stage) {
    if (pending.value !== stage || stage.id !== sequence) return;
    clearTimeout(timeout);
    refreshing = false;
    current.value = stage;
    if (!stage.readonly) app.loadedVersion = stage.doc.version;
    pending.value = null;
    loading.value = false;
    if (!stage.readonly) {
      if (stage.discard) drafts.delete(stage.doc.version);
      if (stage.restoredFrom) drafts.delete(stage.restoredFrom);
      app.viewState = stage.state;
      select(stage, stage.selection);
    }
  }
  function fail(stage, message) {
    if (stage && stage !== pending.value && stage !== current.value) return;
    if (stage && stage === current.value) current.value = null;
    else {
      clearTimeout(timeout);
      pending.value = null;
      loading.value = false;
      sequence++;
    }
    refreshing = false;
    error.value = message || '页面未能完成加载。';
  }
  async function savedElsewhere({version, stateRevision}) {
    // A later commit can be announced before our own response arrives.
    if (app.saving) await app.saving;
    const stage = current.value;
    if (app.savedElsewhere !== savedElsewhere || app.deleted || drafts.size || stage?.warning ||
        (version && app.target.version && version !== app.target.version)) return;
    if (!loading.value && stage && (stage.readonly ||
        (version === stage.doc.version && stage.revision >= stateRevision))) return;
    // A launch can read the old revision while the opener's save is pending.
    // Supersede that read too, retaining the requested version and snapshot.
    return load({...app.target, check:true, background:!!stage && !loading.value});
  }
  async function load(target = app.target) {
    const id = ++sequence;
    refreshing = !!target.background;
    loading.value = !refreshing;
    attempted.value = null;
    pending.value = null;
    error.value = app.notice = '';
    clearTimeout(timeout);
    timeout = setTimeout(() => fail(null, '等待页面显示超时。'), 5000);
    try {
      save();
      if (app.saving) await app.saving;
      if (sequence !== id) return;
      const {doc, state, stateRevision: revision} = await request('get', {appId, version: target.version});
      if (sequence !== id) return;
      if (!doc || doc.appId !== appId || doc.deleted || !Number.isSafeInteger(doc.version) || doc.version < 1) throw Error('应用暂时不可用。');
      if ((target.version && doc.version !== target.version) || (target.snapshot && doc.snapshot !== target.snapshot)) throw Error('当时的样本不可用。');
      attempted.value = doc;
      app.latest = Math.max(app.latest, doc.latest || doc.version);
      app.starred = Boolean(doc.starred);
      if (doc.version === app.latest) app.title = doc.title;
      const readonly = doc.version !== app.latest || !doc.trusted;
      if (!doc.trusted && doc.view === 'html') {
        current.value = null;
        throw Error('此应用尚未信任，仅显示摘要。请先在应用中心检查来源。');
      }
      const draft = !readonly && !target.discard && drafts.get(doc.version);
      if (draft && draft.revision !== revision) {
        draft.conflict = true;
        draft.warning = conflict;
      }
      if (target.check && current.value?.doc.version === doc.version && current.value.readonly === readonly &&
          (draft || current.value.revision === revision)) {
        refreshing = false;
        loading.value = false;
        clearTimeout(timeout);
        return;
      }
      const selection = !readonly && app.selectedSnapshot === doc.snapshot && !target.discard &&
        (draft || JSON.stringify(app.viewState) === JSON.stringify(state)) ? app.selection : null;
      // A live update can beat the debounced save. Only reuse compatible chart
      // keys, never HTML inputs or indices from a different sample.
      const previous = current.value, local = drafts.get(previous?.doc.version);
      const restore = !readonly && !target.discard && !draft && previous && !previous.readonly &&
        previous.doc.version < doc.version && doc.view !== 'html' && previous.doc.view === doc.view &&
        local && !local.conflict && Number.isSafeInteger(revision) && local.revision === revision &&
        local.value.identity === chartIdentity(doc);
      pending.value = shallowReactive({id, doc, readonly, selection, revision, discard: target.discard,
        restoredFrom: restore && previous.doc.version,
        state: readonly ? {} : restore ? local.value : draft?.value ?? state ?? {}});
    } catch (e) {
      if (sequence !== id) return;
      if (e.code === 'not_found') remove();
      fail(null, e.message);
    }
  }
  app.flush = save;
  app.savedElsewhere = savedElsewhere;
  watch(() => app.target, load, {immediate: true});
  onBeforeUnmount(() => { sequence++; clearTimeout(timeout); save(); delete app.flush; delete app.savedElsewhere; });
  return {current, stages, doc, attempted, loading, error, state, select, ready, fail, writable,
    retry: () => load({...app.target, check: false}), discard: () => load({discard: true})};
}
