import {createNative} from './sdk.js';
import {nativeForWindow} from './obdAdapter.js';

export {createNative};
const provided = new WeakMap();

// Inject before mounting the application. Each view gets a complete contract,
// never a merge with capabilities of the default host.
export function provideNative(adapter, win = globalThis.window) {
  const key = win ?? globalThis;
  const previous = provided.get(key);
  const sdk = createNative(adapter, win);
  provided.set(key, sdk);
  return () => {
    if (provided.get(key) !== sdk) return;
    if (previous) provided.set(key, previous);
    else provided.delete(key);
  };
}

export function native(win = globalThis.window) {
  return provided.get(win ?? globalThis) ?? nativeForWindow(win);
}
