import { computed, onBeforeUnmount, onDeactivated, shallowRef, watch } from 'vue';

export function useModelOrder(props, { table, size, rows, query, sort, select, reveal }) {
  const manual = computed(() => !sort.value && !query.value.trim());
  const dragging = shallowRef(null), marker = shallowRef(null);
  let gesture, frame;

  function restoreOrder() {
    query.value = '';
    sort.value = null;
    reveal(true);
  }
  function allowed(row) {
    return manual.value && !props.busy && !props.dialog && row.provider.models.length > 1;
  }
  function reorder(row, to) {
    if (!allowed(row)) return;
    const provider = row.provider;
    const ids = provider.models.map(model => model.id);
    const from = ids.indexOf(row.model.id);
    if (from < 0 || to === from || to < 0 || to >= ids.length) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    props.run('reorder', provider, null, ids);
  }
  function step(row, delta) {
    if (allowed(row)) reorder(row, row.provider.models.indexOf(row.model) + delta);
  }

  // The source tr can disappear during virtual scrolling. Capture on the stable
  // viewport and use the same row offsets as the grid, not the mounted slice.
  function locate() {
    const { el, x, y, top, height, header, count, from, last } = gesture;
    const rect = el.getBoundingClientRect();
    const local = y - rect.top, content = el.scrollTop + local;
    const start = el.scrollTop + header, bottom = el.scrollTop + el.clientHeight;
    const end = top + count * height;
    marker.value = null;
    if (x < rect.left || x >= rect.left + el.clientWidth || local < 0 || content >= bottom) return 0;
    if (content >= Math.max(start, top) && (content < end || last)) {
      // At a row's centre, moving up means before it, moving down means after it.
      const position = (content - top) / height;
      const slot = Math.min(count, position < from ? Math.ceil(position - .5) : Math.round(position));
      const to = slot > from ? slot - 1 : slot;
      if (to !== from) marker.value = { to, y:Math.max(start, Math.min(bottom - 2, top + slot * height - 1)) };
    }
    const edge = Math.min(32, (el.clientHeight - header) / 3);
    if (content < start + edge && top < start) return -Math.min(start - top, Math.ceil(Math.min(edge, start + edge - content) / 2));
    if (content > bottom - edge && end > bottom) return Math.min(end - bottom, Math.ceil((content + edge - bottom) / 2));
    return 0;
  }
  function scroll() {
    frame = null;
    if (!dragging.value) return;
    const delta = locate();
    if (!delta) return;
    const el = gesture.el, before = el.scrollTop;
    el.scrollTop += delta;
    if (el.scrollTop !== before) frame = requestAnimationFrame(scroll);
  }
  function move(event) {
    if (event.pointerId !== gesture.id) return;
    if (!dragging.value) {
      if (Math.abs(event.clientY - gesture.y) < 5) return;
      gesture.el.setPointerCapture(event.pointerId);
      dragging.value = gesture.row.key;
      select(gesture.row);
    }
    gesture.x = event.clientX;
    gesture.y = event.clientY;
    if (locate() && !frame) frame = requestAnimationFrame(scroll);
  }
  function drop(event) {
    if (event.pointerId !== gesture.id) return;
    const { row } = gesture;
    if (dragging.value) move(event);
    const target = marker.value;
    cancel();
    if (target) reorder(row, target.to);
  }
  function cancel() {
    if (!gesture) return;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', drop);
    window.removeEventListener('pointercancel', cancel);
    window.removeEventListener('blur', cancel);
    const { el, id } = gesture;
    if (el.hasPointerCapture(id)) el.releasePointerCapture(id);
    cancelAnimationFrame(frame);
    frame = gesture = null;
    dragging.value = marker.value = null;
  }
  function begin(event, row) {
    if (event.button || event.ctrlKey || !event.isPrimary || !allowed(row) || gesture) return;
    if (event.pointerType === 'touch' && !event.target.closest('.cw-model-handle')) return;
    const from = row.provider.models.indexOf(row.model);
    const el = table.value, tr = event.currentTarget, group = tr.parentElement;
    const { top, height } = tr.getBoundingClientRect();
    const header = group.firstElementChild.offsetHeight + group.parentElement.tHead.offsetHeight;
    gesture = { id:event.pointerId, el, row, from, count:row.provider.models.length,
      top:top - el.getBoundingClientRect().top + el.scrollTop - from * height,
      height, header, last:!group.nextElementSibling, y:event.clientY };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', drop);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
  }
  watch([rows, () => props.busy, () => props.dialog, () => size.view], cancel);
  onDeactivated(cancel);
  onBeforeUnmount(cancel);
  return { manual, restoreOrder, dragging, marker, begin, cancel, step };
}
