// Component-scoped remote desktop viewport stage: scaling, panning, touch gestures,
// trackpad mode, local pointer echo suppression, and portrait fill-height guidance.

const shapes = new Set(
  'default auto pointer text crosshair move grab grabbing wait progress help not-allowed ew-resize ns-resize nwse-resize nesw-resize col-resize row-resize zoom-in zoom-out'.split(' '),
);
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const unit = v => clamp(v, 0, 1);

export const ZOOM_OPTIONS = Object.freeze([
  ['fit', '适应窗口'],
  ['width', '铺满宽度'],
  ['height', '铺满高度'],
  ['0.5', '50%'],
  ['0.75', '75%'],
  ['1.0', '原始尺寸 · 100%'],
  ['1.25', '125%'],
  ['1.5', '150%'],
  ['2.0', '200%'],
]);

export function createDesktopStage({
  stage,
  surface,
  cursor,
  ime,
  composition,
  send,
  allowed,
  focus,
  isCompact = () => false,
  onScaleChange = () => {},
  onPortraitTip = () => {},
  onTrackpadChange = () => {},
  onNotice = () => {},
}) {
  const pointer = { x: 0.5, y: 0.5 };
  let width = 0, height = 0, zoom = 'fit', scale = 1, left = 0, top = 0;
  let frameW = 0, frameH = 0, previousW = 0, previousH = 0;
  let trackpad = false, virtual = false, localAt = -Infinity, shape = 'default';

  const vw = () => stage.clientWidth;
  const vh = () => stage.clientHeight;
  const fit = () => Math.min(vw() / width, vh() / height);
  const pannable = () => frameW > vw() + 1 || frameH > vh() + 1;
  const inside = (x, y) => x >= left && y >= top && x < left + frameW && y < top + frameH;

  function point(e) {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function updatePortraitTip() {
    if (!width || !vw() || !vh()) {
      onPortraitTip(false);
      return;
    }
    const portrait = vw() < 500 && vh() > (vw() * 9) / 16 + 232;
    onPortraitTip(portrait && frameW <= vw() + 1);
  }

  function paintCursor() {
    if (cursor) {
      cursor.toggleAttribute('hidden', !virtual);
      cursor.style.left = `${pointer.x * 100}%`;
      cursor.style.top = `${pointer.y * 100}%`;
    }
    surface.style.cursor = allowed() ? shape : 'default';
    const x = clamp(left + pointer.x * frameW, 0, Math.max(0, vw() - 4));
    const y = clamp(top + pointer.y * frameH, 0, Math.max(0, vh() - 24));
    if (ime) {
      ime.style.left = `${x}px`;
      ime.style.top = `${y}px`;
    }
    if (composition) {
      composition.style.left = `${Math.max(0, Math.min(vw() - 182, x))}px`;
      composition.style.top = `${Math.max(0, y - 32)}px`;
    }
  }

  function pan(x, y) {
    left = frameW <= vw() ? (vw() - frameW) / 2 : clamp(x, vw() - frameW, 0);
    top = frameH <= vh() ? (vh() - frameH) / 2 : clamp(y, vh() - frameH, 0);
    surface.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    paintCursor();
  }

  function resize(mode = zoom, x = vw() / 2, y = vh() / 2, oldX = x, oldY = y) {
    if (!width || !vw() || !vh()) return;
    const u = frameW ? (oldX - left) / frameW : 0.5;
    const v = frameH ? (oldY - top) / frameH : 0.5;
    zoom = mode;
    if (mode === 'fit') scale = fit();
    else if (mode === 'width') scale = vw() / width;
    else if (mode === 'height') scale = vh() / height;
    else scale = clamp(+mode, Math.min(0.1, fit()), Math.max(4, fit()));
    frameW = Math.max(1, Math.round(width * scale));
    frameH = Math.max(1, Math.round(height * scale));
    surface.style.width = `${frameW}px`;
    surface.style.height = `${frameH}px`;
    pan(x - u * frameW, y - v * frameH);
    previousW = vw();
    previousH = vh();
    const label = ({ fit: '适应', width: '铺宽', height: '铺高' })[mode] || `${Math.round(scale * 100)}%`;
    onScaleChange({ mode: String(mode), label, percent: Math.round(scale * 100) });
    updatePortraitTip();
  }

  const ro = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => resize(zoom, vw() / 2, vh() / 2, previousW / 2, previousH / 2))
    : null;
  ro?.observe(stage);

  function show(w, h) {
    if (width === w && height === h) return;
    width = w;
    height = h;
    resize();
  }

  function clear() {
    release();
    width = height = frameW = frameH = 0;
    zoom = 'fit';
    shape = 'default';
    virtual = false;
    pointer.x = pointer.y = 0.5;
    localAt = -Infinity;
    onScaleChange({ mode: 'fit', label: '适应', percent: 100 });
    onPortraitTip(false);
  }

  function remoteCursor(msg) {
    if (shapes.has(msg.shape)) shape = msg.shape;
    if ((!allowed() || performance.now() - localAt > 250) && Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
      pointer.x = unit(msg.x);
      pointer.y = unit(msg.y);
      virtual = !allowed() || !surface.matches(':hover') || isCompact();
    }
    paintCursor();
  }

  let moveFrame = 0, mousePan = null, gesture = null, lastTap = 0;
  const fingers = new Map();
  const held = new Set();

  function flush() {
    if (!moveFrame) return;
    clearTimeout(moveFrame);
    moveFrame = 0;
    send({ t: 'move', ...pointer });
  }

  function move(x, y, touch = false) {
    if (!allowed() || !frameW || !frameH) return;
    pointer.x = unit((x - left) / frameW);
    pointer.y = unit((y - top) / frameH);
    localAt = performance.now();
    virtual = touch;
    paintCursor();
    moveFrame ||= setTimeout(flush, 8);
  }

  function button(btn, down) {
    if (!allowed()) return;
    flush();
    if (down) held.add(btn);
    else if (!held.delete(btn)) return;
    send({ t: 'button', button: btn, down, ...pointer });
  }

  function click(buttonId) {
    button(buttonId, true);
    button(buttonId, false);
  }

  function wheel(dx, dy) {
    flush();
    send({ t: 'wheel', dx, dy, ...pointer });
  }

  function release() {
    clearTimeout(gesture?.timer);
    cancelAnimationFrame(gesture?.frame);
    clearTimeout(moveFrame);
    gesture = mousePan = null;
    lastTap = moveFrame = 0;
    fingers.clear();
    held.clear();
  }

  function pair() {
    const [a, b] = fingers.values();
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, span: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  }

  function drag(g, p) {
    g.frame = 0;
    const dx = p.x - g.last.x;
    const dy = p.y - g.last.y;
    const distance = Math.hypot(p.x - g.start.x, p.y - g.start.y);
    if (g.pair) {
      if (!g.moved) {
        g.pinch = Math.abs(p.span - g.start.span) > Math.max(10, distance);
        if (!g.pinch && distance < 8) return;
        if (!g.pinch && !trackpad && inside(g.start.x, g.start.y)) move(g.start.x, g.start.y, true);
      }
      if (g.pinch) resize(scale * (p.span / g.last.span), p.x, p.y, g.last.x, g.last.y);
      else if (allowed()) wheel(-dx * 2, -dy * 2);
      else pan(left + dx, top + dy);
    } else {
      if (!g.moved && distance < 5) return;
      clearTimeout(g.timer);
      if (!allowed() || (!trackpad && pannable())) pan(left + dx, top + dy);
      else if (trackpad) {
        const speed = Math.hypot(dx, dy);
        const accel = speed > 18 ? 2.4 : speed > 8 ? 1.85 : 1.25;
        const x = left + pointer.x * frameW + dx * accel;
        const y = top + pointer.y * frameH + dy * accel;
        move(x, y, true);
        pan(left + clamp(x, 18, vw() - 18) - x, top + clamp(y, 18, vh() - 18) - y);
      } else if (inside(g.start.x, g.start.y)) {
        if (!g.dragging) {
          move(g.start.x, g.start.y, true);
          button(0, true);
          g.dragging = true;
        }
        move(p.x, p.y, true);
      }
    }
    g.last = p;
    g.moved = true;
  }

  function touchStart(e, p) {
    fingers.set(e.pointerId, p);
    if (fingers.size === 1) {
      const doubleDrag = trackpad && lastTap && e.timeStamp - lastTap < 320;
      gesture = { start: p, last: p, dragging: doubleDrag };
      if (doubleDrag) button(0, true);
      else {
        gesture.timer = setTimeout(() => {
          if (allowed() && (trackpad || inside(p.x, p.y))) {
            gesture.long = true;
            if (!trackpad) move(p.x, p.y, true);
            click(2);
          }
        }, 480);
      }
    } else {
      clearTimeout(gesture?.timer);
      cancelAnimationFrame(gesture?.frame);
      button(0, false);
      const center = pair();
      gesture = { pair: true, start: center, last: center, done: fingers.size > 2 };
    }
    lastTap = 0;
  }

  function touchMove(e, p) {
    const g = gesture;
    if (!fingers.has(e.pointerId) || !g || g.done || g.long) return;
    fingers.set(e.pointerId, p);
    if (g.pair) g.frame ||= requestAnimationFrame(() => drag(g, pair()));
    else drag(g, p);
  }

  function touchEnd(e) {
    const g = gesture;
    if (g?.frame) {
      cancelAnimationFrame(g.frame);
      drag(g, pair());
    }
    if (!fingers.delete(e.pointerId) || !g || g.done) return;
    clearTimeout(g.timer);
    g.done = true;
    if (!allowed()) return;
    if (g.dragging) button(0, false);
    else if (!g.long && !g.moved && (trackpad || inside(g.start.x, g.start.y))) {
      if (!trackpad) move(g.start.x, g.start.y, true);
      click(g.pair ? 2 : 0);
      if (!g.pair) lastTap = e.timeStamp;
    }
  }

  const onContextMenu = e => e.preventDefault();
  const onWheel = e => {
    if (!width) return;
    e.preventDefault();
    const { x, y } = point(e);
    const multiplier = [1, 16, vh()][e.deltaMode] || 1;
    const dx = e.deltaX * multiplier;
    const dy = e.deltaY * multiplier;
    if (e.altKey || e.ctrlKey) return resize(scale * Math.exp(clamp(-dy / 650, -0.4, 0.4)), x, y);
    if (allowed() && inside(x, y)) {
      move(x, y);
      wheel(dx, dy);
    } else {
      pan(left - dx, top - dy);
    }
  };
  const onPointerDown = e => {
    if (!width || e.button > 2) return;
    e.preventDefault();
    try { stage.setPointerCapture(e.pointerId); } catch {}
    const p = point(e);
    if (e.pointerType === 'touch') return touchStart(e, p);
    if (pannable() && (e.altKey || !allowed())) { mousePan = p; return; }
    if (!inside(p.x, p.y) || !allowed()) return;
    focus();
    move(p.x, p.y);
    button(e.button, true);
  };
  const onPointerMove = e => {
    if (!width) return;
    const p = point(e);
    if (e.pointerType === 'touch') return touchMove(e, p);
    if (mousePan) {
      pan(left + p.x - mousePan.x, top + p.y - mousePan.y);
      mousePan = p;
    } else if (held.size || inside(p.x, p.y)) {
      move(p.x, p.y);
    }
  };
  const onPointerUp = e => {
    if (e.pointerType === 'touch') return touchEnd(e);
    if (mousePan) { mousePan = null; return; }
    if (held.has(e.button)) {
      const p = point(e);
      move(p.x, p.y);
      button(e.button, false);
    }
  };
  const onPointerCancel = () => {
    if (held.size) send({ t: 'release' });
    release();
  };
  const onLostCapture = e => {
    if (fingers.has(e.pointerId) || (e.pointerType !== 'touch' && (held.size || mousePan))) onPointerCancel();
  };

  stage.addEventListener('contextmenu', onContextMenu);
  stage.addEventListener('wheel', onWheel, { passive: false });
  stage.addEventListener('pointerdown', onPointerDown);
  stage.addEventListener('pointermove', onPointerMove);
  stage.addEventListener('pointerup', onPointerUp);
  stage.addEventListener('pointercancel', onPointerCancel);
  stage.addEventListener('lostpointercapture', onLostCapture);

  return {
    show,
    clear,
    release,
    remoteCursor,
    paintCursor,
    setZoom(mode) { resize(mode); },
    stepZoom(dir) { resize(scale * (dir === 'in' ? 1.15 : 1 / 1.15)); },
    rightClick() { click(2); },
    toggleTrackpad() {
      trackpad = !trackpad;
      virtual = true;
      paintCursor();
      onTrackpadChange(trackpad);
      onNotice(trackpad ? '滑动移动指针，轻点单击，双击按住拖动' : '轻点操作，长按右键，放大后单指平移');
      return trackpad;
    },
    ready: () => Boolean(width),
    destroy() {
      release();
      ro?.disconnect();
      stage.removeEventListener('contextmenu', onContextMenu);
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('pointerdown', onPointerDown);
      stage.removeEventListener('pointermove', onPointerMove);
      stage.removeEventListener('pointerup', onPointerUp);
      stage.removeEventListener('pointercancel', onPointerCancel);
      stage.removeEventListener('lostpointercapture', onLostCapture);
    },
  };
}
