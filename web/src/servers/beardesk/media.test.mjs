import assert from 'node:assert/strict';
import test from 'node:test';
import { videoPlayer } from './media.js';

test('GL takes all frame rates, keeps only the newest frame and survives a lost context', t => {
  const raf = new Map();
  let id = 0, output, lost;
  const replace = (name, value) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  };
  replace('requestAnimationFrame', fn => { raf.set(++id, fn); return id; });
  replace('cancelAnimationFrame', i => raf.delete(i));
  replace('VideoDecoder', class {
    constructor(init) { output = init.output; }
    configure() {}
    close() {}
    decode(data) { this.timestamp = data.timestamp; }
  });
  replace('EncodedVideoChunk', class { constructor(data) { Object.assign(this, data); } });
  const rendered = [], closed = [];
  const gl = new Proxy({
    getParameter: () => 'Hardware GPU', getExtension: () => null, isContextLost: () => false,
    getShaderParameter: () => true, getProgramParameter: () => true,
    texImage2D: (...args) => rendered.push(args.at(-1).id),
  }, { get: (o, k) => o[k] ?? (() => ({})) });
  replace('document', { hidden: false, createElement: () => ({
    getContext: () => gl, setAttribute() {}, remove() {}, removeEventListener() {},
    addEventListener(type, fn) { if (type === 'webglcontextlost') lost = fn; },
  }) });
  const canvas = { after() {}, getContext: () => ({ drawImage: frame => rendered.push(`2d-${frame.id}`) }) };
  const sizes = [];
  const player = videoPlayer(canvas, () => {}, (w, h) => sizes.push([w, h]), assert.fail, () => true);
  const key = Uint8Array.of(0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 1, 0x68, 0, 0, 1, 0x65, 1);
  const frame = id => ({ id, displayWidth: 20, displayHeight: 10, timestamp: id, close: () => closed.push(id) });
  player.push(key);
  output(frame(1));
  output(frame(2));
  assert.deepEqual(closed, [1]);
  assert.deepEqual(sizes, [], 'queued GL output must not enable input before the paint');
  for (const fn of [...raf.values()]) fn();
  assert.deepEqual(rendered, [2]);
  assert.deepEqual(sizes, [[20, 10]]);
  output(frame(3));
  let prevented = false;
  lost({ preventDefault() { prevented = true; } });
  assert.ok(prevented);
  assert.deepEqual(rendered, [2, '2d-3']);
  player.destroy();
  assert.deepEqual(closed, [1, 2, 3]);
  const low = videoPlayer(canvas, () => {}, () => {}, assert.fail, () => false);
  low.push(key);
  output(frame(4));
  for (const fn of [...raf.values()]) fn();
  assert.equal(rendered.at(-1), 4);
  low.destroy();

  globalThis.document.createElement = () => ({ setAttribute() {}, getContext: () => null });
  const unavailable = videoPlayer({ getContext: () => null }, () => {}, () => sizes.push('blank'), assert.fail);
  unavailable.push(key);
  output(frame(5));
  for (const fn of [...raf.values()]) fn();
  assert.equal(sizes.includes('blank'), false, 'an unavailable canvas did not present a frame');
  unavailable.destroy();
});

test('slow decoder startup keeps its keyframe; repeated stalls prefer software', t => {
  let now = 0, paints = 0;
  const modes = [], messages = [], callbacks = [], timestamps = [];
  const replace = (name, value) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  };
  replace('document', { hidden: false });
  replace('performance', { now: () => now });
  replace('requestAnimationFrame', () => 1);
  replace('cancelAnimationFrame', () => {});
  replace('VideoDecoder', class {
    constructor({ output }) { callbacks.push(output); }
    configure(options) { modes.push(options.hardwareAcceleration); }
    decode(chunk) { timestamps.push(chunk.timestamp); }
    close() {}
  });
  replace('EncodedVideoChunk', class { constructor(data) { Object.assign(this, data); } });
  const key = Uint8Array.of(0, 0, 1, 103, 66, 0, 30, 0, 0, 1, 104, 9, 0, 0, 1, 101, 200);
  const delta = Uint8Array.of(0, 0, 1, 65, 135);
  const player = videoPlayer({ getContext: () => ({ drawImage() { paints++; } }) }, () => {}, () => {}, m => messages.push(m));
  player.push(key);
  for (now = 33; now <= 230; now += 33) player.push(delta);
  assert.equal(player.sample(1).queue, 7);
  for (const timestamp of timestamps) callbacks[0]({ timestamp, displayWidth: 2, displayHeight: 2, close() {} });
  assert.equal(paints, 1);
  player.refresh();
  for (let i = 0; i < 2; i++) {
    player.push(key);
    now += 1100;
    player.sample(1);
  }
  player.push(key);
  assert.equal(modes.at(-1), 'prefer-software');
  assert.match(messages[0], /软件解码/);
  player.destroy();
});
