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
  const player = videoPlayer(canvas, () => {}, () => {}, assert.fail, () => true);
  const key = Uint8Array.of(0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 1, 0x68, 0, 0, 1, 0x65, 1);
  const frame = id => ({ id, displayWidth: 20, displayHeight: 10, timestamp: id, close: () => closed.push(id) });
  player.push(key);
  output(frame(1));
  output(frame(2));
  assert.deepEqual(closed, [1]);
  for (const fn of [...raf.values()]) fn();
  assert.deepEqual(rendered, [2]);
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
});
