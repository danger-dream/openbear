import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopStage, viewportSize } from './stage.js';

function fakeStage(control, clientWidth = 800, clientHeight = 600) {
  const handlers = {}, sent = [];
  const listeners = { addEventListener(name, fn) { handlers[name] = fn; }, removeEventListener() {} };
  const stage = { clientWidth, clientHeight, getBoundingClientRect: () => ({ left: 0, top: 0 }), ...listeners };
  const surface = { style: {}, matches: () => true };
  const cursor = { style: {}, hidden: true, toggleAttribute(name, on) { this.hidden = on; } };
  const desk = createDesktopStage({ stage, surface, cursor, send: msg => sent.push(msg), allowed: () => control.on, pixelWheel: () => control.pixels, isCompact: () => Boolean(control.compact), focus() {} });
  desk.show(1920, 1080);
  const finger = (type, x, timeStamp, id = 1, y = 300) => handlers[`pointer${type}`]({
    pointerType: 'touch', pointerId: id, clientX: x, clientY: y, timeStamp, button: 0, preventDefault() {},
  });
  const tap = (x, t, y) => { finger('down', x, t, 1, y); finger('up', x, t + 40, 1, y); };
  const clicks = () => sent.filter(m => m.t === 'button' && m.down);
  return { desk, surface, cursor, finger, tap, clicks, sent };
}

test('two direct taps snap within 500 ms and a 24 CSS pixel radius, not beyond either limit', () => {
  for (const [delay, dx, dy, same] of [[500, 24, 0, true], [160, -13, 10, true], [501, 1, 0, false], [200, 19, 19, false]]) {
    const { tap, clicks, sent } = fakeStage({ on: true });
    tap(200, 5);
    tap(200 + dx, 5 + delay, 300 + dy);
    assert.equal(clicks().length, 2);
    assert.equal(clicks()[1].x, (same ? 200 : 200 + dx) / 800);
    assert.equal(clicks()[1].y, same ? 0.5 : (225 + dy) / 450);
    assert.deepEqual(sent.map(m => m.t), ['move', 'button', 'button', 'move', 'button', 'button']);
    assert.equal(sent[3].x, clicks()[1].x);
  }
});

test('a second touch can still drag from its own location, right-click or move the trackpad', () => {
  const { desk, tap, finger, clicks, sent } = fakeStage({ on: true });
  tap(200, 10);
  finger('down', 217, 100); finger('move', 300, 110); finger('up', 300, 120);
  assert.equal(clicks()[1].x, 217 / 800);
  assert.equal(sent.at(-1).down, false);
  finger('down', 200, 150); finger('down', 240, 160, 2);
  finger('up', 200, 180); finger('up', 240, 200, 2);
  assert.equal(clicks().at(-1).button, 2);
  tap(202, 220);
  desk.toggleTrackpad();
  tap(500, 300);
  finger('down', 500, 400); finger('move', 510, 420); finger('up', 510, 440);
  assert.equal(clicks().at(-1).x, 202 / 800);
  assert.ok(sent.at(-1).x > 202 / 800 && !sent.at(-1).down);
});

test('a long press near a previous tap sends only a right click at the new point', async () => {
  const { tap, finger, clicks } = fakeStage({ on: true });
  tap(200, 5);
  finger('down', 210, 100);
  await new Promise(resolve => setTimeout(resolve, 515));
  finger('up', 210, 620);
  assert.deepEqual(clicks().map(m => [m.button, m.x]), [[0, 0.25], [2, 210 / 800]]);
});

test('the local pointer takes the host pointer\'s shape, its image, or none while the host hides it', () => {
  const { desk, surface } = fakeStage({ on: true });
  desk.remoteCursor({ t: 'cursor', visible: true, shape: 'text', x: 0.2, y: 0.3 });
  assert.equal(surface.style.cursor, 'text');
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  desk.remoteCursor({ t: 'cursor', visible: true, image, hx: 3, hy: 7 });
  assert.equal(surface.style.cursor, `url("${image}") 3 7, default`);
  for (const bad of ['javascript:alert(1)', 'data:image/png;base64,AA") 0 0, default; x:("', 'data:image/svg+xml;base64,AA==']) {
    desk.remoteCursor({ t: 'cursor', visible: true, image: bad, hx: 0, hy: 0 });
    assert.equal(surface.style.cursor, `url("${image}") 3 7, default`, bad);
  }
  desk.remoteCursor({ t: 'cursor', visible: false, x: 0.5, y: 0.5 });
  assert.equal(surface.style.cursor, 'none');
  desk.remoteCursor({ t: 'cursor', visible: true, x: 0.5, y: 0.5 });
  assert.equal(surface.style.cursor, `url("${image}") 3 7, default`);
});

test('a watcher sees where the host pointer is, and not while the host hides it', () => {
  const { desk, surface, cursor } = fakeStage({ on: false });
  desk.remoteCursor({ t: 'cursor', visible: true, shape: 'pointer', x: 0.25, y: 0.75 });
  assert.equal(surface.style.cursor, 'default');
  assert.equal(cursor.hidden, false);
  assert.equal(cursor.style.left, '25%');
  assert.equal(cursor.style.top, '75%');
  desk.remoteCursor({ t: 'cursor', visible: false });
  assert.equal(cursor.hidden, true);
  desk.remoteCursor({ t: 'cursor', visible: true, drawn: true, x: 0.3, y: 0.3 });
  assert.equal(cursor.hidden, true, 'the video already shows the pointer');
});


test('follow requests the available area but never crops a mismatched desktop', () => {
  assert.deepEqual(viewportSize(390, 701), { viewportWidth: 400, viewportHeight: 720 });
  assert.deepEqual(viewportSize(1440, 816), { viewportWidth: 1440, viewportHeight: 816 });
  assert.deepEqual(viewportSize(7680, 4320), { viewportWidth: 3840, viewportHeight: 2160 });
  assert.equal(viewportSize(0, 0), null);
  const { desk, surface } = fakeStage({ on: true }, 1718, 1187);
  desk.show(1440, 1080);
  desk.setZoom('follow');
  assert.equal(surface.style.height, '1187px');
  assert.equal(surface.style.width, '1583px');
  assert.equal(surface.style.transform, 'translate3d(67.5px, 0px, 0)');
  desk.setZoom('width');
  assert.equal(surface.style.height, '1289px', 'intentional fill-width can still be panned');
  desk.setZoom('fit');
  assert.equal(surface.style.height, '1187px');
});

test('a scrollbar drag on a phone reaches the remote desktop even with a landscape-only host', () => {
  const { desk, finger, sent } = fakeStage({ on: true }, 390, 701);
  desk.show(1280, 800);
  desk.setZoom('follow');
  finger('down', 386, 50, 1, 350);
  finger('move', 386, 75, 1, 397);
  finger('up', 386, 90, 1, 397);
  assert.deepEqual(sent.map(m => m.t), ['move', 'button', 'move', 'button']);
  assert.ok(sent[1].down && !sent[3].down && sent[1].x > 0.98);
  assert.ok(sent[3].y - sent[1].y > 0.18);
});

test('two fingers scrolling out of phase do not zoom, and opposing fingers still pinch', t => {
  let pending;
  const raf = globalThis.requestAnimationFrame, cancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = fn => { pending = fn; return 1; };
  globalThis.cancelAnimationFrame = () => { pending = null; };
  t.after(() => {
    if (raf) globalThis.requestAnimationFrame = raf; else delete globalThis.requestAnimationFrame;
    if (cancel) globalThis.cancelAnimationFrame = cancel; else delete globalThis.cancelAnimationFrame;
  });
  for (const [sign, pixels] of [[1, false], [-1, false], [1, true], [0, false]]) {
    const { finger, sent, surface } = fakeStage({ on: true, pixels });
    const original = surface.style.width;
    finger('down', 350, 1, 1, 260);
    finger('down', 350, 5, 2, 340);
    finger('move', 350, 20, 1, 260 - 16 * (sign || 1));
    pending();
    for (let i = 1; i <= 32; i++) {
      finger('move', 350, 20 + 4 * i, 1, 260 - (16 + 3 * i) * (sign || 1));
      finger('move', 350, 21 + 4 * i, 2, 340 - 3 * i * (sign || -1));
      pending();
    }
    finger('up', 350, 200, 1);
    finger('up', 350, 205, 2);
    const deltas = sent.filter(m => m.t === 'wheel');
    assert.equal(sent.some(m => m.t === 'button'), false);
    if (sign) {
      assert.equal(surface.style.width, original);
      assert.ok(deltas.length && deltas.every(m => m.dy * sign > 0 && m.dx === 0));
      assert.equal(deltas.reduce((total, m) => total + m.dy, 0), sign * (pixels ? 208 : 480));
      if (!pixels) assert.ok(deltas.every(m => m.dy === 120 * sign));
    } else {
      assert.notEqual(surface.style.width, original);
      assert.equal(deltas.length, 0);
    }
  }
});


test('touch controls show the virtual arrow only in trackpad mode, including after remote updates', () => {
  const { desk, cursor, tap, finger, sent } = fakeStage({ on: true, compact: true }, 390, 701);
  desk.remoteCursor({ x: 0.3, y: 0.35, visible: true });
  assert.equal(cursor.hidden, true);
  tap(190, 25, 340);
  assert.equal(cursor.hidden, true);
  desk.toggleTrackpad();
  assert.equal(cursor.hidden, false);
  finger('down', 200, 800, 1, 80);
  finger('move', 180, 835, 1, 48);
  finger('up', 180, 842, 1, 48);
  tap(240, 900, 590);
  assert.ok(sent.at(-1).x < 0.48 && sent.at(-1).y < 0.44);
  assert.equal(cursor.hidden, false);
  finger('down', 100, 1500, 1, 50);
  finger('move', 378, 1550, 1, 660);
  finger('up', 378, 1600, 1, 660);
  assert.equal(cursor.style.transform, 'scale(-1, -1)', 'arrow stays inside the image at the bottom right');
  desk.toggleTrackpad();
  assert.equal(cursor.hidden, true);
  desk.release();
});

test('a second stroke away from the last trackpad tap moves without pressing a mouse button', () => {
  const { desk, tap, finger, clicks } = fakeStage({ on: true, compact: true });
  desk.toggleTrackpad();
  tap(150, 100, 20);
  finger('down', 600, 230, 1, 575);
  finger('move', 610, 280, 1, 570);
  finger('up', 610, 300, 1, 570);
  assert.equal(clicks().length, 1);
  desk.release();
});
