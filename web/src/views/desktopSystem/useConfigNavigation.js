import {nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch} from 'vue';
import {ElMessage} from 'element-plus';

// The index is a table of contents, not a category filter. Measure positions in
// the list's own scrollport; scrolling the settings window itself moves its rail.
export function useConfigNavigation(props, resetFilters, expanded, extensionOpen) {
  const flow = ref(null), outline = ref(null), search = ref(null);
  const current = ref(''), group = ref('');
  let frame, observer, active = false, landing = null;
  const params = new URLSearchParams(window.location.search);
  let pending = {path: params.get('setting'), domain: params.get('domain')};

  function atEnd(box) { return box.scrollTop + box.clientHeight >= box.scrollHeight - 1; }
  function follow() {
    const box = flow.value;
    if (!box?.clientHeight) return;
    // Several destinations can share the same clamped scroll position. Keep
    // the explicit destination through the jump's scroll/resize callbacks.
    if (landing && box.scrollTop === landing.top && box.contains(landing.el)) {
      const book = landing.el.closest('[data-domain]');
      const part = landing.el.closest('[data-group]') || book.querySelector('[data-group]');
      current.value = book.dataset.domain;
      group.value = part?.dataset.group || '';
      return;
    }
    landing = null;
    const top = box.getBoundingClientRect().top + 22;
    const bottom = box.scrollTop > 0 && atEnd(box);
    const books = Array.from(box.querySelectorAll('[data-domain]'));
    const book = bottom ? books.at(-1) : books.findLast(el => el.getBoundingClientRect().top <= top) || books[0];
    const parts = Array.from(book?.querySelectorAll('[data-group]') || []);
    const part = bottom ? parts.at(-1) : parts.findLast(el => el.getBoundingClientRect().top <= top + 20) || parts[0];
    current.value = book?.dataset.domain || '';
    group.value = part?.dataset.group || '';
  }
  function scheduleFollow() {
    if (!frame && active) frame = requestAnimationFrame(() => { frame = null; follow(); });
  }
  function followOutline() {
    const index = outline.value;
    if (!index?.clientHeight) return;
    const item = index.querySelector('.subindex [aria-current]') || index.querySelector('[aria-current]');
    if (!item) return;
    const bounds = index.getBoundingClientRect(), rect = item.getBoundingClientRect();
    if (rect.bottom > bounds.bottom) index.scrollTop += rect.bottom - bounds.bottom + 8;
    else if (rect.top < bounds.top + 40) index.scrollTop += rect.top - bounds.top - 43;
  }
  watch([current, group], followOutline, {flush: 'post'});

  function find(kind, id) {
    return flow.value?.querySelector(`[data-${kind}="${CSS.escape(id)}"]`);
  }
  function jump(kind, id) {
    const box = flow.value, el = find(kind, id);
    if (!el) return;
    box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 8;
    landing = atEnd(box) ? {el, top: box.scrollTop} : null;
    follow();
    box.focus({preventScroll: true});
    return el;
  }
  function keepPosition(change) {
    const box = flow.value;
    const top = box.getBoundingClientRect().top;
    // Ignore a sliver of the preceding row left by the 8px jump inset.
    const anchor = Array.from(box.querySelectorAll('[data-path]')).find(el => el.getBoundingClientRect().bottom > top + 22);
    const y = anchor?.getBoundingClientRect().top;
    change();
    return nextTick(() => {
      if (anchor?.isConnected) box.scrollTop += anchor.getBoundingClientRect().top - y;
      follow();
    });
  }
  async function locate() {
    if (!pending || !active || !props.loaded || props.loading || !flow.value?.clientHeight) return;
    const {path, domain} = pending;
    pending = null;
    if (!path && !domain) return;
    resetFilters();
    const extension = path === 'sys-ext' || path === '__system';
    if (extension) extensionOpen.value = true;
    else if (path) expanded.add(path);
    await nextTick();
    const node = extension ? jump('group', 'sys-ext') : path ? jump('path', path) : jump('domain', domain);
    if (!node) {
      if (path) ElMessage.warning('当前主控没有可用的对应配置项');
      return;
    }
    if (path && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      node.animate([{backgroundColor: 'var(--ob-selected)'}, {backgroundColor: 'var(--ob-sidebar)'}], {duration: 1500, easing: 'ease-out'});
    }
  }
  watch([() => props.target?.path, () => props.target?.serial], ([path]) => {
    if (path) { pending = {path}; void locate(); }
  }, {immediate: true});
  watch([() => props.loaded, () => props.loading], locate, {flush: 'post'});
  function notificationLink() {
    const query = new URLSearchParams(window.location.search);
    if (query.get('section') === 'system-settings' && query.get('domain') === 'notifications') {
      pending = {domain: 'notifications'};
      void locate();
    }
  }
  function shortcut(event) {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)
        || event.key.toLowerCase() !== 'f' || !flow.value?.clientHeight || event.target.closest?.('.monaco-editor, [role="dialog"]')
        || Array.from(document.querySelectorAll('.el-overlay')).some(node => node.getClientRects().length)) return;
    event.preventDefault();
    search.value.focus();
    search.value.select();
  }
  function activate() {
    if (active || !flow.value?.isConnected) return;
    active = true;
    observer = new ResizeObserver(() => { void locate(); scheduleFollow(); followOutline(); });
    observer.observe(flow.value);
    observer.observe(flow.value.firstElementChild);
    window.addEventListener('keydown', shortcut);
    window.addEventListener('openbear:notification-navigated', notificationLink);
    void locate();
    scheduleFollow();
  }
  function deactivate() {
    active = false;
    observer?.disconnect();
    cancelAnimationFrame(frame);
    frame = null;
    window.removeEventListener('keydown', shortcut);
    window.removeEventListener('openbear:notification-navigated', notificationLink);
  }
  onMounted(activate);
  onActivated(activate);
  onDeactivated(deactivate);
  onBeforeUnmount(deactivate);
  return {flow, outline, search, current, group, scheduleFollow, jump, find, keepPosition};
}
