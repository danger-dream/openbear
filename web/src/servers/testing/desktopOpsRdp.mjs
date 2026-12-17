// Test-only IronRDP boundary: real DesktopPane DOM handlers drive these sessions.
export const sessions = [];
export default async function init() {}
export function setup() {}
export class DesktopSize {
  constructor(width, height) { Object.assign(this, {width, height}); }
  free() {}
}
export class Extension {}
export class InputTransaction {
  events = [];
  addEvent(event) { this.events.push(event); }
}
export const DeviceEvent = Object.fromEntries(['mouseMove', 'mouseButtonPressed', 'mouseButtonReleased', 'keyPressed', 'keyReleased', 'wheelRotations', 'unicodePressed', 'unicodeReleased']
  .map(type => [type, (...args) => ({type, args})]));
export class ClipboardData {
  entries = [];
  addText(mime, text) { this.entries.push({mime, value: text}); }
  addBinary(mime, bytes) { this.entries.push({mime, value: new Uint8Array(bytes)}); }
  isEmpty() { return this.entries.length === 0; }
  items() {
    return this.entries.map(e => ({mimeType: () => e.mime, value: () => e.value, free() {}}));
  }
  free() {}
}
export class SessionBuilder {
  #onRemoteClip = null;
  #onForceClip = null;
  username() {} password() {} serverDomain() {} destination() {} proxyAddress() {} authToken() {}
  desktopSize() {} renderCanvas() {} extension() {} setCursorStyleCallbackContext() {}
  setCursorStyleCallback() {} canvasResizedCallback() {}
  remoteClipboardChangedCallback(fn) { this.#onRemoteClip = fn; }
  forceClipboardUpdateCallback(fn) { this.#onForceClip = fn; }
  async connect() {
    let done;
    const run = new Promise(resolve => { done = resolve; });
    const session = {
      events: [], releases: 0, lockSyncs: [], clipPastes: [],
      desktopSize: () => new DesktopSize(1280, 720),
      applyInputs(tx) { this.events.push(...tx.events); },
      releaseAllInputs() { this.releases++; },
      synchronizeLockKeys(scroll, num, caps, kana) { this.lockSyncs.push({scroll, num, caps, kana}); },
      async onClipboardPaste(data) { this.clipPastes.push(data.entries.map(e => ({...e}))); },
      emitRemoteClipboard: data => this.#onRemoteClip?.(data),
      requestForceClipboard: () => this.#onForceClip?.(),
      run: () => run,
      shutdown: () => done({reason: () => 'closed'}),
      free() {},
    };
    sessions.push(session);
    return session;
  }
}
