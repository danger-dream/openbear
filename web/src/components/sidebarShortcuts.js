import {computed, reactive, ref} from 'vue';
import {userStorage} from '../sessionBoundary.js';
import {randomUuid} from '../utils/randomUuid.js';
import {sidebarOrder, moveInSidebar} from './sidebarOrder.js';

const KEY = 'openbear.sidebar.shortcuts.v1';
const SITE = /^site-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const siteIcons = {auto:'自动', globe:'地球', feather:'羽毛', compass:'指南针', shield:'盾牌'};

export function siteUrl(input) {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (!value || value.length > 4096 || /[\\\r\n\t]/.test(value)) return null;
  try {
    const url = new URL(/^[a-z][\w+.-]*:/i.test(value) && !/^[\w.-]+:\d+(?:[/?#]|$)/.test(value) ? value : `https://${value}`);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* An unfinished address is not a destination. */ }
  return null;
}

function normalizedSite(row) {
  const url = siteUrl(row?.url);
  if (!url || typeof row.key !== 'string' || !SITE.test(row.key)) return null;
  const label = typeof row.label === 'string' ? row.label.trim().slice(0, 255) : '';
  return {key: row.key, label: label || url.hostname, url: url.href, keep: row.keep === true && !row.external,
    external: row.external === true, icon: Object.hasOwn(siteIcons, row.icon) ? row.icon : 'auto'};
}

function needsReset(old, next) {
  return !next || old.url !== next.url || old.keep !== next.keep || old.external !== next.external;
}

export function useSidebarShortcuts(items, keys, {forget, warn, changed}) {
  let saved;
  try { saved = JSON.parse(userStorage(localStorage).getItem(KEY)); } catch { /* Start with the normal rail. */ }
  const sites = ref([]);
  for (const item of Array.isArray(saved?.sites) ? saved.sites : []) {
    const site = normalizedSite(item);
    if (site && !sites.value.some(i => i.key === site.key)) sites.value.push(site);
  }
  const initial = [...keys, ...sites.value.map(i => i.key)];
  const order = ref(sidebarOrder(initial, key => changed && SITE.test(key)));
  const moreKeys = ref([...new Set(Array.isArray(saved?.more) ? saved.more : [])].filter(k => k !== 'console' && order.value.includes(k)));
  const available = computed(() => new Map([...items.value, ...sites.value].map(i => [i.key, i])));
  const list = keys => keys.map(k => available.value.get(k)).filter(Boolean);
  const main = computed(() => list(order.value.filter(k => !moreKeys.value.includes(k))));
  const more = computed(() => list(moreKeys.value));
  const navigation = () => ({order:order.value, more:moreKeys.value});
  const snapshot = () => ({sites:sites.value, navigation:navigation()});
  function persist(changes) {
    try {
      const storage = userStorage(localStorage);
      storage.setItem(KEY, JSON.stringify({sites:sites.value, more:moreKeys.value}));
      storage.setItem('openbear.sidebar.order', JSON.stringify(order.value));
    } catch { warn('浏览器存储不可用，快捷栏调整只在当前页面生效。'); }
    if (changes) changed?.(changes);
  }
  function apply({sites:incoming, navigation:nav}) {
    const replacements = new Map();
    if (Array.isArray(incoming)) {
      const next = incoming.map(normalizedSite);
      if (next.some(site => !site) || new Set(next.map(site => site.key)).size !== next.length) return;
      for (const old of sites.value) {
        const current = next.find(site => site.key === old.key);
        if (needsReset(old, current)) forget(old.key);
        // A shared URL can acquire its existing cloud key on the first merge.
        // Carry its slot and More membership over even with sorting switched off.
        if (!current) {
          const same = next.find(site => site.url === old.url);
          replacements.set(old.key, same?.key);
        }
      }
      sites.value = next;
    } else if (!nav) return;
    const all = new Set([...keys, ...sites.value.map(site => site.key)]);
    const sorted = Array.isArray(nav?.order) && Array.isArray(nav.more);
    // Sorting can arrive before sites (or with sites turned off). Keep those IDs
    // as invisible slots, not launchable URLs; a site deletion drops its old ID.
    for (const key of sorted ? nav.order : order.value) {
      if (typeof key === 'string' && SITE.test(key) && !replacements.has(key)) all.add(key);
    }
    const known = values => values.map(key => replacements.get(key) || key).filter(key => all.has(key));
    const remote = sorted ? known(nav.order) : [];
    const hidden = sorted ? known(nav.more).filter(key => key !== 'console' && remote.includes(key)) : [];
    // A navigation-only update has no authority over local-only shortcuts.
    order.value = [...new Set([...remote, ...known(order.value), ...all])];
    moreKeys.value = [...new Set([...hidden, ...known(moreKeys.value).filter(key => !remote.includes(key))])];
    persist();
  }
  function reorder(group, from, to) {
    const target = group === 'main' ? order : moreKeys;
    const visible = group === 'main' ? main : more;
    const next = moveInSidebar(target.value, visible.value.map(i => i.key), from, to, false);
    if (next === target.value) return;
    target.value = next;
    persist({navigation:navigation()});
  }
  function place(item, group, index) {
    const key = item.key;
    if (key === 'console' || !available.value.has(key)) return;
    const dest = group === 'more' ? more : main;
    if (dest.value.some(i => i.key === key)) return;
    const before = dest.value[index]?.key;
    moreKeys.value = moreKeys.value.filter(k => k !== key);
    if (group === 'main') order.value = order.value.filter(k => k !== key);
    const target = group === 'more' ? moreKeys.value : order.value;
    target.splice(before ? target.indexOf(before) : target.length, 0, key);
    return true;
  }
  function move(item, group, index) {
    if (place(item, group, index)) persist({navigation:navigation()});
  }
  function save(row, group) {
    const site = normalizedSite({...row, key:row.key || `site-${randomUuid()}`});
    if (!site) return false;
    const index = sites.value.findIndex(i => i.key === site.key);
    if (row.key && index < 0) return false;
    if (index >= 0) {
      const old = sites.value[index];
      if (needsReset(old, site)) forget(old.key);
      sites.value.splice(index, 1, site);
    } else {
      sites.value.push(site);
      order.value.push(site.key);
    }
    const moved = moreKeys.value.includes(site.key) !== (group === 'more') && place(site, group);
    persist(index < 0 || moved ? snapshot() : {sites:sites.value});
    return true;
  }
  function remove(key) {
    if (!sites.value.some(i => i.key === key)) return;
    forget(key);
    sites.value = sites.value.filter(i => i.key !== key);
    moreKeys.value = moreKeys.value.filter(k => k !== key);
    order.value = order.value.filter(k => k !== key);
    persist(snapshot());
  }
  return reactive({main, more, sites, reorder, move, save, remove, snapshot, apply});
}
