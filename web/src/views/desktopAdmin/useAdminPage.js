import {onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch} from 'vue';

// The lazy view can finish mounting in KeepAlive's detached container. Wait for
// the first visible activation in that case; never load twice on initial mount.
export function useAdminPage(load, desktopSettings = true) {
  const panel = ref(null);
  const active = ref(!desktopSettings);
  if (desktopSettings) {
    function show() {
      if (active.value || !panel.value?.$el?.isConnected) return;
      active.value = true;
      void load();
    }
    onMounted(show);
    onActivated(show);
    onDeactivated(() => { active.value = false; });
    onBeforeUnmount(() => { active.value = false; });
  } else {
    onMounted(load);
  }
  return {panel, active};
}

// Electron asks before discarding. Unlike the visible dialog this subscription
// must survive a section switch; Vue cleans it up on revert, save or unmount.
export function useDraftGuard(dirty) {
  watch(dirty, (unsaved, _, cleanup) => {
    if (!unsaved) return;
    const guard = event => event.preventDefault();
    window.addEventListener('beforeunload', guard);
    cleanup(() => window.removeEventListener('beforeunload', guard));
  }, {flush: 'sync'});
}
