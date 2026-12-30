import {computed, inject, reactive} from 'vue';
import {userStorage} from './sessionBoundary.js';

export const conversationLayoutKey = Symbol('conversation-layout');
const SIDEBAR = 'openbear:conversation-sidebar-view';
const OVERVIEW = 'openbear.console.overview.v1';
const sections = ['tasks', 'memory', 'notes', 'files'];
const folds = value => Array.isArray(value) ? [...new Set(value.filter(key => sections.includes(key)))] : [];

// The workspace can receive a layout before ConsoleView mounts. Standalone views
// and older hosts keep their own local preferences, without a sync subscription.
export function useConversationLayout() {
  return inject(conversationLayoutKey, createConversationLayout, true);
}

export function createConversationLayout(changed, win = globalThis.window) {
  let sidebar, overview;
  try {
    const storage = userStorage(win.localStorage);
    sidebar = storage.getItem(SIDEBAR);
    overview = JSON.parse(storage.getItem(OVERVIEW));
  } catch { /* Missing, unreadable or invalid storage uses the normal defaults. */ }
  const state = reactive({sidebar:sidebar === 'folders' ? 'folders' : 'recent',
    collapsed:overview?.collapsed === true, folded:folds(overview?.folded)});
  function write(values) {
    Object.assign(state, values);
    try {
      const storage = userStorage(win.localStorage);
      if ('sidebar' in values) storage.setItem(SIDEBAR, state.sidebar);
      if ('collapsed' in values || 'folded' in values) storage.setItem(OVERVIEW,
        JSON.stringify({collapsed:state.collapsed, folded:state.folded}));
    } catch { /* Retain the choice in this window if storage is unavailable. */ }
  }
  // Only user actions run a setter. Applying a remote packet, even one which
  // updates several fields together, cannot schedule a reactive write-back.
  const field = key => computed({get:() => state[key], set:value => {
    if (value === state[key]) return;
    write({[key]:value});
    changed?.({layout:state});
  }});
  function apply(layout) {
    if (!['recent', 'folders'].includes(layout?.sidebar) || typeof layout.collapsed !== 'boolean' || !Array.isArray(layout.folded)) return;
    write({sidebar:layout.sidebar, collapsed:layout.collapsed, folded:folds(layout.folded)});
  }
  return {sidebar:field('sidebar'), collapsed:field('collapsed'), folded:field('folded'), state, apply};
}
