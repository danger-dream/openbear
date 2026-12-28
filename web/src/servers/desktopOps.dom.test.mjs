import '../domTestEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {h, ref, nextTick} from 'vue';
import 'element-plus';
import {registerVueLoader} from '../testing/vueLoader.mjs';
registerVueLoader({stubs: {
  'ironrdp-wasm': new URL('./testing/desktopOpsRdp.mjs', import.meta.url).href,
  '@novnc/novnc': new URL('./testing/desktopOpsVnc.mjs', import.meta.url).href,
}});
const {mountApp} = await import('../testing/mountApp.mjs');
const {waitUntil, settle, sleep} = await import('../testing/domPage.mjs');
const {Api} = await import('../api.js');
const DesktopPane = (await import('./DesktopPane.vue')).default;
const LegacyDesktop = (await import('./LegacyDesktop.vue')).default;
const desktopInput = await import('./desktopInput.js');
const rdp = await import('./testing/desktopOpsRdp.mjs');
const vnc = await import('./testing/desktopOpsVnc.mjs');

for (const [platform, phone] of [['windows', false], ['darwin', true]]) {
  test(`standalone ${platform} desktop: saved configuration, controls and disconnect on back`, async t => {
    const item = {id: 'fixture', name: 'Fixture', node: {info: {platform}, caps: {exec: true}}, live: {caps: {exec: true}}};
    const config = t.mock.method(Api, 'serverDesktopConfig', async () => ({ok: true, hasSaved: true, username: 'saved-user', password: 'fixture', customPort: 6060}));
    const shown = ref(true);
    const {unmount} = mountApp(t, {render: () => shown.value ? h(LegacyDesktop, {item, onBack() { shown.value = false; }}) : null},
      {width: phone ? 390 : 1280, height: 800, touch: phone});
    await waitUntil(() => document.querySelector('.legacy-desktop .dp-stage.is-open'));
    assert.deepEqual(config.mock.calls.map(c => c.arguments[0]), [item.id]);
    const session = phone ? vnc.sessions.at(-1) : rdp.sessions.at(-1);
    const disconnect = t.mock.method(session, phone ? 'disconnect' : 'shutdown');
    if (phone) {
      const button = name => [...document.querySelectorAll('.tw-keys button')].find(b => b.textContent === name);
      button('右键').click();
      assert.deepEqual(session._sock.events.map(e => e.mask), [4, 0]);
      button('Ctrl').click();
      await nextTick();
      assert.equal(button('Ctrl').getAttribute('aria-pressed'), 'true');
      button('剪贴板').click();
      await nextTick();
      assert.ok(document.querySelector('.dp-clip-area'));
    } else {
      document.querySelector('button[aria-label="放大画面"]').click();
      await nextTick();
      assert.match(document.querySelector('.tw-font').textContent, /自定义/);
      document.querySelector('button[aria-label="连接设置"]').click();
      await nextTick();
      assert.equal(document.querySelector('.dp-field input[type=text]').value, 'saved-user');
      assert.equal(document.querySelector('.dp-field input[type=number]').value, '6060');
    }
    document.querySelector('button[aria-label="断开并返回"]').click();
    await nextTick();
    assert.equal(shown.value, false);
    assert.equal(disconnect.mock.callCount(), 1);
    await unmount();
  });
}

async function desktop(t, platform = 'windows', phone = false) {
  t.mock.method(Api, 'serverDesktopConfig', async () => ({ok: true, password: 'fixture', username: 'fixture'}));
  const pane = ref(), active = ref(true);
  const mounted = mountApp(t, {render: () => h(DesktopPane, {ref: pane, serverId: 'fixture', platform, phone, active: active.value})});
  await waitUntil(() => document.querySelector('.dp-stage.is-open'));
  await settle();
  await sleep(30); // let initial focus/scale frames complete
  return {...mounted, pane, active, stage: document.querySelector('.dp-stage'), canvas: document.querySelector('canvas')};
}
function pointer(target, type, options = {}) {
  target.dispatchEvent(new PointerEvent(type, {bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 7, button: 0, clientX: 20, clientY: 20, ...options}));
}
function touch(target, type, points = []) {
  const event = new Event(type, {bubbles: true, cancelable: true});
  Object.defineProperty(event, 'touches', {value: points.map(([clientX, clientY]) => ({clientX, clientY}))});
  target.dispatchEvent(event);
}

for (const boundary of ['blur', 'inactive', 'clipboard', 'settings', 'pointercancel', 'lostpointercapture', 'windowblur']) {
  test(`RDP ${boundary} releases inputs and cancels pending frame`, async t => {
    const d = await desktop(t);
    const session = rdp.sessions.at(-1), frames = new Map();
    let sequence = 0;
    t.mock.method(globalThis, 'requestAnimationFrame', fn => { frames.set(++sequence, fn); return sequence; });
    t.mock.method(globalThis, 'cancelAnimationFrame', id => frames.delete(id));
    d.canvas.setPointerCapture = () => {};
    d.canvas.releasePointerCapture = () => {};
    d.canvas.dispatchEvent(new KeyboardEvent('keydown', {code: 'ControlLeft', bubbles: true, cancelable: true}));
    pointer(d.canvas, 'pointerdown');
    pointer(d.canvas, 'pointermove', {clientX: 50});
    d.canvas.dispatchEvent(new WheelEvent('wheel', {deltaY: 20, cancelable: true}));
    assert.ok(session.events.some(e => e.type === 'keyPressed'));
    assert.ok(session.events.some(e => e.type === 'mouseButtonPressed'));
    assert.ok(frames.size);
    const before = session.releases;
    if (boundary === 'inactive') { d.active.value = false; await nextTick(); }
    else if (boundary === 'clipboard') d.pane.value.openClipboard();
    else if (boundary === 'settings') d.pane.value.openSettings();
    else if (boundary === 'windowblur') window.dispatchEvent(new Event('blur'));
    else d.canvas.dispatchEvent(new Event(boundary));
    assert.ok(session.releases > before);
    assert.equal(frames.size, 0, 'queued move/wheel cannot replay after release');
    await d.unmount();
  });
}

test('RDP pointer released outside the canvas and touch pointers never double-send mouse input', async t => {
  const d = await desktop(t);
  const session = rdp.sessions.at(-1);
  let captured, released;
  d.canvas.setPointerCapture = id => { captured = id; };
  d.canvas.releasePointerCapture = id => { released = id; };
  pointer(d.canvas, 'pointerdown');
  pointer(window, 'pointerup', {clientX: 2000});
  assert.equal(captured, 7);
  assert.equal(released, 7);
  assert.equal(session.events.filter(e => e.type === 'mouseButtonPressed').length, 1);
  assert.equal(session.events.filter(e => e.type === 'mouseButtonReleased').length, 1);
  pointer(d.canvas, 'pointerdown', {pointerType: 'touch'});
  assert.equal(session.events.filter(e => e.type === 'mouseButtonPressed').length, 1);
  await d.unmount();
});

for (const platform of ['darwin', 'windows']) {
  test(`${platform} cancel is cleanup only; staggered two-finger end right-clicks once`, async t => {
    const d = await desktop(t, platform, true);
    const events = platform === 'darwin' ? vnc.sessions.at(-1)._sock.events : rdp.sessions.at(-1).events;
    const clicks = button => events.filter(e => platform === 'darwin' ? e.mask === (button === 2 ? 4 : 1) : e.type === 'mouseButtonPressed' && e.args[0] === button).length;
    touch(d.stage, 'touchstart', [[10, 10]]);
    touch(d.stage, 'touchcancel');
    await sleep(520);
    assert.equal(clicks(0), 0);
    assert.equal(clicks(2), 0, 'cancel must clear the long-press timer too');
    touch(d.stage, 'touchstart', [[10, 10]]);
    touch(d.stage, 'touchstart', [[10, 10], [20, 20]]);
    touch(d.stage, 'touchend', [[20, 20]]);
    touch(d.stage, 'touchend');
    assert.equal(clicks(2), 1);
    assert.equal(clicks(0), 0);
    // A fresh gesture remains usable after both fingers lift.
    touch(d.stage, 'touchstart', [[10, 10]]);
    touch(d.stage, 'touchend');
    assert.equal(clicks(0), 1);
    await d.unmount();
  });
}

test('VNC direct dragging holds the same real button mask through moves and wheel pulses', async t => {
  const d = await desktop(t, 'darwin', true);
  d.pane.value.toggleTouchMode(); // phone defaults to trackpad
  const events = vnc.sessions.at(-1)._sock.events;
  touch(d.stage, 'touchstart', [[10, 10]]);
  touch(d.stage, 'touchmove', [[30, 30]]);
  touch(d.stage, 'touchmove', [[50, 50]]);
  assert.deepEqual(events.map(e => e.mask), [1, 1, 1]);
  d.pane.value.triggerRightClick();
  assert.deepEqual(events.slice(-2).map(e => e.mask), [5, 1], 'right click cannot release held left button');
  touch(d.stage, 'touchend');
  assert.equal(events.at(-1).mask, 0);
  // A double-tap drag is also released by cancel, without an extra click.
  d.pane.value.toggleTouchMode();
  touch(d.stage, 'touchstart', [[10, 10]]);
  touch(d.stage, 'touchend');
  touch(d.stage, 'touchstart', [[10, 10]]);
  assert.equal(events.at(-1).mask, 1);
  touch(d.stage, 'touchcancel');
  assert.equal(events.at(-1).mask, 0);
  touch(d.stage, 'touchstart', [[10, 10], [20, 20]]);
  touch(d.stage, 'touchmove', [[10, 40], [20, 50]]);
  assert.deepEqual(events.slice(-2).map(e => e.mask), [8, 0]);
  touch(d.stage, 'touchend');
  await d.unmount();
});

function keyEvent(type, opts = {}, mods = {}) {
  const ev = new KeyboardEvent(type, {bubbles: true, cancelable: true, ...opts});
  ev.getModifierState = name => Boolean(mods[name]);
  return ev;
}

function mockClipboard(t, {permission = 'granted', text = '', pngBytes = null, readError = null, writeError = null} = {}) {
  const state = {text, pngBytes, readError, writeError, permission, writtenTexts: [], writtenItems: []};
  const origClip = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard');
  const origPerms = Object.getOwnPropertyDescriptor(window.navigator, 'permissions');
  const origItem = globalThis.ClipboardItem;
  globalThis.ClipboardItem = class ClipboardItem {
    constructor(map) { this.map = map; this.types = Object.keys(map); }
    async getType(type) { return this.map[type]; }
  };
  Object.defineProperty(window.navigator, 'permissions', {
    configurable: true,
    value: {query: async () => ({state: state.permission})},
  });
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      async read() {
        if (state.readError) throw state.readError;
        const map = {};
        if (state.text) map['text/plain'] = new Blob([state.text], {type: 'text/plain'});
        if (state.pngBytes) map['image/png'] = new Blob([state.pngBytes], {type: 'image/png'});
        return Object.keys(map).length ? [new globalThis.ClipboardItem(map)] : [];
      },
      async readText() {
        if (state.readError) throw state.readError;
        return state.text;
      },
      async write(items) {
        if (state.writeError) throw state.writeError;
        state.writtenItems.push(items);
        for (const item of items) {
          if (item.types?.includes('text/plain')) {
            const blob = await item.getType('text/plain');
            state.text = await blob.text();
            state.writtenTexts.push(state.text);
          }
          if (item.types?.includes('image/png')) {
            const blob = await item.getType('image/png');
            state.pngBytes = new Uint8Array(await blob.arrayBuffer());
          }
        }
      },
      async writeText(val) {
        if (state.writeError) throw state.writeError;
        state.text = String(val);
        state.writtenTexts.push(state.text);
      },
    },
  });
  t.after(() => {
    if (origClip) Object.defineProperty(window.navigator, 'clipboard', origClip);
    else delete window.navigator.clipboard;
    if (origPerms) Object.defineProperty(window.navigator, 'permissions', origPerms);
    else delete window.navigator.permissions;
    if (origItem === undefined) delete globalThis.ClipboardItem;
    else globalThis.ClipboardItem = origItem;
  });
  return state;
}

test('desktopInput lock-key and numpad scancode helpers', () => {
  assert.equal(desktopInput.RDP_SCANCODES.NumLock, 0xE045);
  assert.equal(desktopInput.RDP_SCANCODES.NumpadEqual, 0x59);
  assert.equal(desktopInput.RDP_SCANCODES.NumpadComma, 0x7E);
  // macOS keyboard emits digit key even when getModifierState('NumLock') is false.
  assert.deepEqual(
    desktopInput.readLockKeyState({code: 'Numpad5', key: '5', shiftKey: false, getModifierState: () => false}),
    {scrollLock: false, numLock: true, capsLock: false, kanaLock: false},
  );
  // Unshifted navigation key on numpad forces numLock off.
  assert.deepEqual(
    desktopInput.readLockKeyState({code: 'Numpad8', key: 'ArrowUp', shiftKey: false, getModifierState: m => m === 'NumLock'}),
    {scrollLock: false, numLock: false, capsLock: false, kanaLock: false},
  );
  // Shifted numpad preserves NumLock state so Windows handles Shift+Numpad natively.
  assert.deepEqual(
    desktopInput.readLockKeyState({code: 'Numpad8', key: 'ArrowUp', shiftKey: true, getModifierState: m => m === 'NumLock'}),
    {scrollLock: false, numLock: true, capsLock: false, kanaLock: false},
  );
  assert.equal(desktopInput.isPasteShortcut({code: 'KeyV', ctrlKey: true, metaKey: false, altKey: false}, false), true);
  assert.equal(desktopInput.isPasteShortcut({code: 'KeyV', ctrlKey: false, metaKey: true, altKey: false}, false), false);
  assert.equal(desktopInput.isPasteShortcut({code: 'KeyV', ctrlKey: false, metaKey: true, altKey: false}, true), true);
  const sig1 = desktopInput.clipboardSignature({text: 'hi', pngBytes: new Uint8Array([1, 2, 3])});
  const sig2 = desktopInput.clipboardSignature({text: 'hi', pngBytes: new Uint8Array([1, 2, 4])});
  assert.notEqual(sig1, sig2);
});

test('RDP synchronizes NumLock/CapsLock on numpad, lock-key toggle, and refocus', async t => {
  const d = await desktop(t);
  const session = rdp.sessions.at(-1);
  // Numpad digit syncs NumLock=true before sending scancode, even if browser reports NumLock false.
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'Numpad1', key: '1'}, {NumLock: false, CapsLock: true}));
  assert.deepEqual(session.lockSyncs, [{scroll: false, num: true, caps: true, kana: false}]);
  assert.deepEqual(session.events.at(-1), {type: 'keyPressed', args: [0x4F]});
  // Unchanged lock state does not emit duplicate synchronizeLockKeys calls.
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'Numpad2', key: '2'}, {NumLock: true, CapsLock: true}));
  assert.equal(session.lockSyncs.length, 1);
  // Pressing NumLock sends extended 0xE045 and re-syncs settled state on keyup.
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'NumLock', key: 'NumLock'}, {NumLock: true, CapsLock: true}));
  d.canvas.dispatchEvent(keyEvent('keyup', {code: 'NumLock', key: 'NumLock'}, {NumLock: false, CapsLock: true}));
  assert.deepEqual(session.events.slice(-2), [
    {type: 'keyPressed', args: [0xE045]},
    {type: 'keyReleased', args: [0xE045]},
  ]);
  assert.deepEqual(session.lockSyncs.at(-1), {scroll: false, num: false, caps: true, kana: false});
  // Blur clears cached lock state so returning re-syncs.
  window.dispatchEvent(new Event('blur'));
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'KeyA', key: 'a'}, {NumLock: true, CapsLock: false}));
  assert.deepEqual(session.lockSyncs.at(-1), {scroll: false, num: true, caps: false, kana: false});
  await d.unmount();
});

test('RDP seamless bidirectional text & PNG clipboard syncs on Ctrl+V, focus, native paste fallback, and remote copy', async t => {
  const clip = mockClipboard(t, {permission: 'granted', text: 'hello from local'});
  const d = await desktop(t);
  const session = rdp.sessions.at(-1);

  // 1. Ctrl+V reads local clipboard, pushes to RDP, then sends KeyV down+up.
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'ControlLeft', key: 'Control', ctrlKey: true}));
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'KeyV', key: 'v', ctrlKey: true}));
  await waitUntil(() => session.events.some(e => e.type === 'keyReleased' && e.args[0] === 0x2F));
  assert.equal(session.clipPastes.length, 1);
  assert.deepEqual(session.clipPastes[0], [{mime: 'text/plain', value: 'hello from local'}]);
  d.canvas.dispatchEvent(keyEvent('keyup', {code: 'KeyV', key: 'v', ctrlKey: true}));
  d.canvas.dispatchEvent(keyEvent('keyup', {code: 'ControlLeft', key: 'Control'}));

  // 2. Second Ctrl+V with unchanged local clipboard skips onClipboardPaste (preserves remote-only items).
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'ControlLeft', key: 'Control', ctrlKey: true}));
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'KeyV', key: 'v', ctrlKey: true}));
  await waitUntil(() => session.events.filter(e => e.type === 'keyReleased' && e.args[0] === 0x2F).length === 2);
  assert.equal(session.clipPastes.length, 1);
  d.canvas.dispatchEvent(keyEvent('keyup', {code: 'KeyV', key: 'v', ctrlKey: true}));
  d.canvas.dispatchEvent(keyEvent('keyup', {code: 'ControlLeft', key: 'Control'}));

  // 3. PNG screenshot on local clipboard syncs on window focus (enabling remote right-click Paste).
  const png = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 1, 2, 3, 4]);
  clip.text = '';
  clip.pngBytes = png;
  window.dispatchEvent(new Event('focus'));
  await waitUntil(() => session.clipPastes.length === 2);
  assert.equal(session.clipPastes[1][0].mime, 'image/png');
  assert.deepEqual(Array.from(session.clipPastes[1][0].value), Array.from(png));

  // 4. Remote clipboard change blocked outside a gesture queues and flushes on next interaction.
  clip.writeError = Object.assign(new Error('denied'), {name: 'NotAllowedError'});
  const remoteClip = new rdp.ClipboardData();
  remoteClip.addText('text/plain', 'copied inside windows');
  remoteClip.addBinary('image/png', new Uint8Array([9, 8, 7]));
  session.emitRemoteClipboard(remoteClip);
  await sleep(15);
  assert.equal(clip.writtenTexts.includes('copied inside windows'), false);
  clip.writeError = null;
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'KeyA', key: 'a'}));
  await waitUntil(() => clip.writtenTexts.includes('copied inside windows'));
  assert.deepEqual(Array.from(clip.pngBytes), [9, 8, 7]);

  // 5. When async clipboard read is denied, Ctrl+V falls back to browser native paste event.
  clip.readError = Object.assign(new Error('blocked'), {name: 'NotAllowedError'});
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'ControlLeft', key: 'Control', ctrlKey: true}));
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'KeyV', key: 'v', ctrlKey: true}));
  await sleep(100);
  assert.equal(session.events.filter(e => e.type === 'keyReleased' && e.args[0] === 0x2F).length, 2);
  d.canvas.dispatchEvent(keyEvent('keyup', {code: 'KeyV', key: 'v', ctrlKey: true}));
  d.canvas.dispatchEvent(keyEvent('keyup', {code: 'ControlLeft', key: 'Control'}));
  // Now clipboardReadBlocked is true: next Ctrl+V leaves default un-prevented so native paste runs.
  d.canvas.dispatchEvent(keyEvent('keydown', {code: 'ControlLeft', key: 'Control', ctrlKey: true}));
  const fallbackKey = keyEvent('keydown', {code: 'KeyV', key: 'v', ctrlKey: true});
  d.canvas.dispatchEvent(fallbackKey);
  assert.equal(fallbackKey.defaultPrevented, false);
  const pasteEv = new Event('paste', {bubbles: true, cancelable: true});
  Object.defineProperty(pasteEv, 'clipboardData', {value: {getData: () => 'from native paste', items: []}});
  window.dispatchEvent(pasteEv);
  await waitUntil(() => session.clipPastes.length === 3);
  assert.deepEqual(session.clipPastes[2], [{mime: 'text/plain', value: 'from native paste'}]);
  await waitUntil(() => session.events.filter(e => e.type === 'keyReleased' && e.args[0] === 0x2F).length === 3);
  await d.unmount();
});

test('VNC aligns seamless bidirectional text clipboard on focus, Cmd+V, and remote copy', async t => {
  const clip = mockClipboard(t, {permission: 'granted', text: 'local for mac'});
  const d = await desktop(t, 'darwin', false);
  const session = vnc.sessions.at(-1);

  window.dispatchEvent(new Event('focus'));
  await waitUntil(() => session.clipPasted.includes('local for mac'));
  // Unchanged local text is not pushed again.
  window.dispatchEvent(new Event('focus'));
  await sleep(15);
  assert.equal(session.clipPasted.length, 1);

  // Remote macOS copy writes to local clipboard (retrying on next gesture if initially blocked).
  clip.writeError = Object.assign(new Error('denied'), {name: 'NotAllowedError'});
  session.dispatchEvent(new window.CustomEvent('clipboard', {detail: {text: 'copied on mac'}}));
  await sleep(15);
  assert.equal(clip.writtenTexts.includes('copied on mac'), false);
  clip.writeError = null;
  d.stage.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, cancelable: true, pointerType: 'mouse', button: 0}));
  await waitUntil(() => clip.writtenTexts.includes('copied on mac'));
  await d.unmount();
});


test('RDP paste cannot outrun a slow or failed clipboard write', async t => {
  const clip = mockClipboard(t, {text: 'fresh'});
  const d = await desktop(t);
  const session = rdp.sessions.at(-1);
  let finish;
  session.onClipboardPaste = () => new Promise(resolve => { finish = resolve; });
  const paste = () => d.canvas.dispatchEvent(keyEvent('keydown', {code: 'KeyV', key: 'v', ctrlKey: true}));
  const count = () => session.events.filter(e => e.type === 'keyReleased' && e.args[0] === 0x2F).length;
  paste();
  await waitUntil(() => !!finish);
  await sleep(420);
  assert.equal(count(), 0);
  finish();
  await waitUntil(() => count() === 1);
  session.onClipboardPaste = async () => { throw new Error('write failed'); };
  clip.text = 'other';
  paste();
  await sleep(100);
  assert.equal(count(), 1);
  await d.unmount();
});

for (const [platform, protocol] of [['windows', 'rdp'], ['darwin', 'vnc']]) {
  test(`OBd ${protocol} uses the connected framebuffer and a per-server profile`, async t => {
    const key = `openbear.obd.display.${protocol}.fixture`;
    const reports = [];
    window.obdDesktop = {reportSize: (...args) => reports.push(args)};
    t.after(() => { delete window.obdDesktop; localStorage.removeItem(key); });
    localStorage.setItem(key, JSON.stringify({resolution: 'auto', width: 1440, height: 900, mode: 'fit'}));
    const request = t.mock.method(rdp.SessionBuilder.prototype, 'desktopSize');
    const {pane, stage} = await desktop(t, platform);
    if (protocol === 'rdp') {
      const size = request.mock.calls[0].arguments[0];
      assert.deepEqual([size.width, size.height], [1440, 900]);
    }
    Object.defineProperties(stage, {clientWidth: {value: 800}, clientHeight: {value: 450}});
    pane.value.setScaleMode('pct:75');
    await settle();
    assert.deepEqual(reports.at(-1).slice(0, 3), [protocol, 1280, 720]);
    assert.equal(JSON.parse(localStorage.getItem(key)).zoom, 75);
  });
}
