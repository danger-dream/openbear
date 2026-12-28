import test from 'node:test';
import assert from 'node:assert/strict';
import {createNative, native, provideNative} from './index.js';
import {watchDesktopDownloads} from '../desktopClient.js';

for (const kind of ['preload', 'contract']) test(`only a recent success drives the download checkmark (${kind})`, t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:10000});
  const win = new EventTarget(), shown = [];
  let state = {count:0, completedAt:0}, notify;
  if (kind === 'preload') win.obd = {downloadState:() => state};
  else t.after(provideNative({role:'application', transfers:{
    observe(fn) { notify = fn; fn(state); return () => { notify = null; }; },
  }}, win));
  const subscribe = () => watchDesktopDownloads(snapshot => shown.push(snapshot), native(win));
  const emit = next => {
    state = {count:0, completedAt:0, ...next};
    if (kind === 'preload') win.dispatchEvent(new Event('obd:transfers'));
    else notify?.(state);
  };
  const done = () => shown.at(-1).completed;
  let stop = subscribe();
  assert.equal(done(), false);
  emit({completedAt:Date.now()}); // may be no preceding count > 0
  assert.equal(done(), true);
  t.mock.timers.tick(1700);
  stop(); stop = subscribe();
  assert.equal(done(), true);
  t.mock.timers.tick(1299);
  assert.equal(done(), true);
  t.mock.timers.tick(1);
  assert.equal(done(), false);
  emit(state); // the same timestamp cannot restart an expired timer
  assert.equal(done(), false);
  emit({completedAt:Date.now()});
  emit({count:1, received:70, total:100, completedAt:Date.now()});
  assert.equal(done(), false);
  assert.equal(shown.at(-1).received, 70);
  emit({}); // failure/cancellation
  assert.equal(done(), false);
  emit({completedAt:Date.now()});
  emit({completed:true, completedAt:0}); // save dialog; legacy compatibility bit must not win
  assert.equal(done(), false);
  emit({completedAt:Date.now()});
  t.mock.timers.tick(1500);
  emit({completedAt:Date.now()});
  t.mock.timers.tick(1500);
  assert.equal(done(), true);
  stop();
  const count = shown.length;
  t.mock.timers.tick(4000); emit({count:2});
  assert.equal(shown.length, count);
});

test('transfers are independent from shortcuts, except for legacy snapshots with no timestamp', () => {
  for (const modern of [true, false]) {
    const win = new EventTarget(), shown = [];
    let keys = 0, reads = 0;
    win.obd = {newChatShortcut:() => null, downloadState:() => {
      reads++;
      return {count:0, completed:true, ...(modern ? {completedAt:0} : {})};
    }};
    const host = native(win);
    const stop = watchDesktopDownloads(row => shown.push(row), host);
    const stopKeys = host.shortcuts.onChange(() => keys++);
    assert.equal(shown[0].completed, !modern);
    win.dispatchEvent(new Event('obd:shortcuts'));
    assert.equal(reads, modern ? 1 : 2);
    win.dispatchEvent(new Event('obd:transfers'));
    assert.equal(reads, 2);
    assert.equal(keys, 1);
    stop(); stopKeys();
    win.dispatchEvent(new Event('obd:shortcuts'));
    win.dispatchEvent(new Event('obd:transfers'));
    assert.equal(keys, 1); assert.equal(reads, 2);
  }
});

function downloadPage() {
  const events = [], timers = [], navigation = new EventTarget();
  const request = (url, name) => navigation.dispatchEvent(Object.assign(new Event('navigate'), {destination:{url}, downloadRequest:name}));
  const win = {
    navigation, location:new URL('https://example.test/chat'), setTimeout:fn => timers.push(fn),
    URL:{createObjectURL(blob) { events.push(blob); return 'blob:https://example.test/1'; }, revokeObjectURL:url => events.push(['release',url])},
    document:{body:{appendChild(){}}, createElement() {return {
      click() { events.push(['click',this.href,this.download]); request(this.href, this.download); }, remove(){},
    }; }},
  };
  return {win, request, events, timers};
}

test('file and generated saves hint once in the same action, without passing URLs or bytes to native', () => {
  const {win, request, events, timers} = downloadPage();
  win.obd = {prepareSave(hint) { events.push(hint); return hint.directory !== 'documents'; }};
  const sdk = native(win), {files} = sdk;
  const stop = watchDesktopDownloads(assert.fail, sdk);
  assert.equal(sdk.supports('files.prepareSave'), true);
  assert.equal(files.prepareSave({name:'x', directory:'/tmp'}), false);
  assert.equal(files.prepareSave({name:'../x', directory:'ask'}), false);
  assert.equal(files.download('/stream', {name:'video.mp4', directory:'downloads'}), true);
  const blob = new Blob(['body']);
  assert.equal(files.save(blob, {name:'reply.md', directory:'documents'}), true);
  assert.deepEqual(events, [
    {name:'video.mp4', directory:'downloads'}, ['click','/stream','video.mp4'],
    blob, {name:'reply.md', directory:'documents'}, ['click','blob:https://example.test/1','reply.md'],
  ], 'a declined hint still leaves one browser click');
  timers[0]();
  assert.deepEqual(events.pop(), ['release','blob:https://example.test/1']);
  events.length = 0;
  request('/stream?download=1', '');
  request('blob:https://example.test/2', 'file.csv');
  request('/settings', null);
  request('https://other.test/stream', 'foreign');
  stop(); request('/file', 'gone');
  assert.deepEqual(events, [{name:'', directory:'ask'}, {name:'file.csv', directory:'ask'}]);
});

test('ordinary browsers and hosts without hints keep link and Blob saves', () => {
  for (const adapter of [{}, {role:'application'}]) {
    const {win, events} = downloadPage(), sdk = createNative(adapter, win);
    assert.equal(sdk.supports('files.prepareSave'), false);
    assert.equal(sdk.supports('files.download'), true);
    sdk.files.download('/file');
    sdk.files.save(new Blob(['{}']), {name:'data.json'});
    assert.deepEqual(events.filter(Array.isArray), [['click','/file',''], ['click','blob:https://example.test/1','data.json']]);
  }
});
