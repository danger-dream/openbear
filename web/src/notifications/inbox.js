import {computed, ref, shallowRef} from 'vue';

export const managementPath = '/settings?section=notification-management';
const defaults = {server:'/servers', ddns:'/ddns', instance:'/instances', cron_completed:'/cron', cron_failed:'/cron',
  webhook_completed:'/webhooks', webhook_failed:'/webhooks', test:managementPath};

// A first-party event may select a page, never an arbitrary redirect, session
// binding or remote desktop. Conversation and interaction IDs win over paths.
export function noticeDestination(item) {
  if (item?.conversationUuid) return {conversationUuid:item.conversationUuid, interactionId:item.resolved ? '' : item.interactionId};
  if (item?.type === 'update') return {update:true};
  const path = item?.path || (Object.hasOwn(defaults, item?.type) && defaults[item.type]);
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(path)) return null;
  const url = new URL(path, 'https://openbear.invalid');
  if (!['/settings','/cron','/webhooks','/servers','/ddns','/instances','/chat'].includes(url.pathname)) return null;
  const query = new URLSearchParams();
  for (const key of ['id','section','setting','domain','server','record','folderId']) {
    if (url.searchParams.has(key)) query.set(key, url.searchParams.get(key));
  }
  return {path:url.pathname + (query.toString() ? '?' + query : '')};
}

export function matchesFilter(item, filter) {
  if (filter === 'pending') return item.pending && !item.resolved;
  if (filter === 'unread') return !item.read;
  if (filter === 'read') return item.read;
  return true;
}

// Only authenticated snapshots change the inbox. In particular, marking all
// read must not synthesize a resolution or absorb a newer, concurrently sent item.
export function createInbox(api, reconcile) {
  const items = shallowRef([]), unread = ref(0), error = ref('');
  const loading = ref(false), writing = ref(false), legacy = ref(false);
  const pending = computed(() => items.value.filter(row => matchesFilter(row, 'pending')).length);
  let generation = 0, through, loaded = false;
  // Polling keeps the list live, not the range of the bulk action. An empty
  // first response is a real boundary; only an unloaded inbox waits for one.
  const opening = ref();
  function begin() {
    if (!loaded) { opening.value = null; return; }
    const rows = items.value.filter(row => !row.read);
    // A bounded operation also covers unread history outside the first page.
    opening.value = {through, more:typeof through === 'string' && unread.value > rows.length,
      ids:new Set(rows.filter(row => !row.pending).map(row => row.id))};
  }
  const canMarkAll = computed(() => !!opening.value && (opening.value.more || opening.value.ids.size > 0)
    && items.value.some(row => !row.read && !row.pending));
  async function refresh(replace = false) {
    if ((loading.value && !replace) || writing.value) return;
    const id = ++generation;
    loading.value = true;
    try {
      const data = await api.notifications();
      if (id !== generation) return;
      if (!Array.isArray(data.items) || !Number.isFinite(data.unread)) throw new Error('unsupported');
      // All outstanding requests are present even outside the latest 100.
      // An old request may drop off the first page as soon as it is resolved.
      const visible = new Set(data.items.map(row => row.id));
      const departed = items.value.filter(row => row.pending && !visible.has(row.id));
      through = data.readThrough;
      items.value = data.items;
      unread.value = data.unread;
      loaded = true;
      if (opening.value === null) begin();
      else if (opening.value) {
        for (const row of data.items) if (row.pending || row.read) opening.value.ids.delete(row.id);
      }
      error.value = '';
      legacy.value = false;
      reconcile(data.items, departed);
      return data.items;
    } catch (exception) {
      if (id !== generation) return;
      legacy.value = [404,405].includes(exception?.response?.status) || exception.message === 'unsupported';
      error.value = legacy.value ? '当前主控暂不支持通知中心，仍可在会话中查看任务动态。' : '通知同步失败，请稍后重试。';
    } finally { if (id === generation) loading.value = false; }
  }
  async function read(item) {
    if (writing.value || item?.read || (!item && !canMarkAll.value)) return;
    const batch = opening.value;
    const id = ++generation;
    loading.value = false;
    writing.value = true;
    try {
      if (item) await api.readNotifications({id:item.id});
      else if (typeof batch.through === 'string' && typeof through === 'string') {
        await api.readNotifications({all:true, through:batch.through});
      } else {
        // N-1 ignores through, so acknowledge only the opening IDs by name.
        for (const noticeId of batch.ids) {
          if (id !== generation) break;
          await api.readNotifications({id:noticeId});
        }
      }
      if (!item && opening.value === batch) opening.value = undefined;
    } finally {
      writing.value = false;
      if (id === generation) void refresh();
    }
  }
  function dispose() { generation++; loaded = false; opening.value = undefined; items.value = []; unread.value = 0; }
  return {items, unread, pending, error, loading, writing, legacy, canMarkAll, begin, refresh, read, dispose};
}
