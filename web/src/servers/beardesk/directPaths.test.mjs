import assert from 'node:assert/strict';
import test from 'node:test';
import { connectWithin, localNetworkPermission } from './localNetwork.js';
import { directPaths } from './directPaths.js';

function status(state) {
  const permission = new EventTarget();
  permission.state = state;
  permission.set = value => {
    permission.state = value;
    permission.dispatchEvent(new Event('change'));
  };
  return permission;
}

function replace(t, key, value) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => saved ? Object.defineProperty(globalThis, key, saved) : delete globalThis[key]);
}

test('the network deadline starts on grant, not when the browser opens a permission prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const permission = status('prompt');
  const signal = new AbortController().signal;
  let finish;
  const pending = connectWithin(() => new Promise(resolve => { finish = resolve; }), {
    signal, permission, timeout: 3300, promptTimeout: 90000,
  });
  await Promise.resolve();
  t.mock.timers.tick(21000);
  permission.set('granted');
  t.mock.timers.tick(3200);
  finish('connected');
  assert.equal(await pending, 'connected');
  const stalled = connectWithin(() => new Promise(() => {}), { signal, permission, timeout: 3300 });
  t.mock.timers.tick(3301);
  await assert.rejects(stalled, /timeout/);
});

test('denial and close cancel pending attempts; browsers without Permissions still have a deadline', async t => {
  replace(t, 'navigator', { permissions: { query: async () => { throw new TypeError(); } } });
  assert.equal(await localNetworkPermission(), null);
  for (const state of ['denied', 'cancel', 'timeout']) {
    const ctl = new AbortController();
    const permission = state === 'timeout' ? null : status('prompt');
    const wait = connectWithin(() => new Promise(() => {}), { permission, signal: ctl.signal, timeout: 10, promptTimeout: 4000 });
    if (state === 'denied') permission.set('denied');
    if (state === 'cancel') ctl.abort();
    await assert.rejects(wait, new RegExp(state));
  }
});

function fixture(t, permission, create) {
  replace(t, 'navigator', { permissions: { query: async () => permission } });
  replace(t, 'WebTransport', class {
    constructor(url) {
      this.url = url;
      this.closed = new Promise(resolve => { this.close = resolve; });
      this.ready = create(url);
    }
    async createBidirectionalStream() {
      let push;
      const readable = new ReadableStream({ start(controller) { push = b => controller.enqueue(b); } });
      const writable = new WritableStream({ write: push });
      return { readable, writable };
    }
  });
  const ctl = new AbortController();
  const pin = 'A'.repeat(43);
  const paths = directPaths({ handoff: true, lan: [{ url: 'first', pin }, { url: 'second', pin }], mesh: 'overlay', pin }, {
    signal: ctl.signal, receive: assert.fail, lost: assert.fail, show() {},
  });
  t.after(() => ctl.abort());
  return { paths, ctl };
}

test('LAN interfaces race before mesh and a losing or closed probe does not end the winner', async t => {
  const calls = [];
  const { paths, ctl } = fixture(t, status('granted'), async url => {
    calls.push(url);
    if (url === 'first') throw new Error('unavailable');
  });
  const first = await paths.choose(new Set());
  assert.equal(first.via, 'lan');
  assert.deepEqual(calls, ['first', 'second']);
  first.activate();
  first.close();
  const backup = await paths.choose(new Set(['lan']));
  assert.equal(backup.via, 'mesh');
  ctl.abort();
  assert.ok(backup.closed);
});

test('relay does not prompt in the background, wakes on grant and stops probing on disconnect', async t => {
  const permission = status('denied');
  const calls = [];
  const { paths, ctl } = fixture(t, permission, async url => calls.push(url));
  assert.equal(await paths.choose(new Set()), undefined);
  permission.set('prompt');
  assert.equal(await paths.choose(new Set(), true), undefined);
  assert.deepEqual(calls, []);
  const next = new Promise(resolve => paths.watch(async channel => { resolve(channel); return true; }));
  permission.set('granted');
  const winner = await next;
  assert.equal(winner.via, 'lan');
  ctl.abort();
  permission.set('granted');
  await new Promise(resolve => setTimeout(resolve, 130));
  assert.deepEqual(calls, ['first', 'second']);
});
