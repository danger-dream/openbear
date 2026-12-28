// The tree is flat and can contain thousands of rows. Start at the clicked
// header and only measure its visible neighbours, never the entire tree.
function nearby(header, bottom) {
  const positions = new Map();
  for (let el = header.nextElementSibling; el && positions.size < 28; el = el.nextElementSibling) {
    const top = el.getBoundingClientRect().top;
    if (top >= bottom) break;
    positions.set(el, top);
  }
  return positions;
}

export function branchMotion() {
  const moving = new Set();
  let revision = 0;
  function cancel() {
    revision++;
    for (const animation of moving) animation.cancel();
    moving.clear();
  }
  function capture(list, id, opening) {
    if (!list?.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const header = list.querySelector(`[data-tree-id="${CSS.escape(String(id))}"]`);
    if (!header) return;
    const {top, bottom} = list.getBoundingClientRect();
    const rect = header.getBoundingClientRect();
    if (rect.bottom < top || rect.top >= bottom) return;
    const previous = nearby(header, bottom);
    cancel();
    const token = revision;
    const scroll = list.scrollTop;
    return () => {
      if (revision !== token || !header.isConnected || scroll !== list.scrollTop || document.hidden) return;
      const next = nearby(header, bottom);
      let order = 0;
      for (const [el, y] of next) {
        const added = !previous.has(el);
        const delta = added ? -6 : previous.get(el) - y;
        if (Math.abs(delta) < 1) continue;
        const offset = Math.max(-48, Math.min(48, delta));
        const animation = el.animate([
          {transform: `translateY(${offset}px)`, opacity: added ? 0 : .64},
          {transform: 'translateY(0)', opacity: 1},
        ], {duration: opening ? 240 : 190, delay: added && opening ? Math.min(order++ * 18, 72) : 0,
          easing: 'cubic-bezier(.22, 1, .36, 1)', fill: 'backwards'});
        moving.add(animation);
        animation.onfinish = animation.oncancel = () => moving.delete(animation);
      }
    };
  }
  return {capture, cancel};
}
