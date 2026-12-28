import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as Vue from 'vue';
import {parse} from '@vue/compiler-sfc';
import {createNative, native, provideNative} from '../native/index.js';
import {desktopProfile, watchDesktopDownloads} from '../desktopClient.js';

const settings = fs.readFileSync(new URL('./SettingsHubView.vue', import.meta.url), 'utf8');
const app = fs.readFileSync(new URL('../App.vue', import.meta.url), 'utf8');

test('client button prefers the local settings window, falls back to the old menu and is absent on the web', () => {
  const source = settings.slice(settings.indexOf('const clientSettings ='), settings.indexOf('const confirmRestart ='));
  const entry = host => vm.runInNewContext(`${source}\nclientMenu?.()`, {host, ...desktopProfile(host)});
  const openMenu = () => 'old menu';
  const openSettings = () => 'local settings';
  assert.equal(entry(native({obd:{openMenu, openSettings}})), 'local settings');
  assert.equal(entry(native({obd:{openMenu}})), 'old menu');
  assert.equal(entry(createNative({role:'application', window:{openPreferences:openSettings}})), 'local settings');
  assert.equal(entry(native({})), undefined);
  assert.match(settings, /v-if="clientMenu"[\s\S]*?@click="clientMenu\(\)"/);
});

test('desktop new session follows the local shortcut without swallowing editor, overlay or IME input', async () => {
  const source = app.slice(app.indexOf('function syncClientUpdate()'), app.indexOf('\n}\nconst pendingConversationsOpen'));
  const listeners = new Map(), calls = [];
  let overlay = false, keys = {}, unmount, change, transfer;
  const record = () => calls.push('session');
  const window = {addEventListener:(event,fn) => listeners.set(event,fn), removeEventListener:event => listeners.delete(event)};
  const host = createNative({role:'application',
    shortcuts:{read:() => keys, onChange(fn) { change = fn; return () => { change = null; }; }},
    transfers:{observe(fn) { transfer = fn; return () => { transfer = null; }; }},
  });
  const key = {value: null}, downloads = {value: null};
  vm.runInNewContext(source, {window, host, ...desktopProfile(host), newChatShortcut:key, downloads, watchDesktopDownloads,
    stopMessages:undefined, clientUpdate:{}, openDesktopNotice(){},
    document: {querySelector: () => overlay}, onMounted: fn => fn(), onBeforeUnmount: fn => { unmount = fn; },
    startConsoleNewSession: record, active: {value:'console'}, activeConversationUuid: {value:'new'}, LOCAL_CONVERSATION_UUID:'new',
    consoleViewRef: {value:{focusComposer:()=>calls.push('focus')}}});
  const press = extra => listeners.get('keydown')({code:'KeyN',ctrlKey:true,metaKey:false,altKey:false,shiftKey:false,
    preventDefault:()=>calls.push('prevent'),...extra});
  await press();
  assert.deepEqual(calls, ['prevent','session','focus']);
  calls.length = 0;
  keys = {newChat:{code:'KeyB',control:true,shift:true,alt:false,meta:false,label:'Ctrl+Shift+B'}};
  transfer({count:2, shortcut:true, completedAt:0});
  assert.equal(downloads.value.count, 2);
  assert.equal(key.value.label, 'Ctrl+N');
  change();
  assert.equal(key.value.label,'Ctrl+Shift+B');
  const changed = {code:'KeyB',shiftKey:true};
  await press();
  for (const extra of [{isComposing:true},{repeat:true},{target:{closest:()=>true}},{defaultPrevented:true}]) await press({...changed,...extra});
  overlay = true;await press(changed);overlay = false;
  assert.deepEqual(calls, []);
  await press(changed);
  assert.deepEqual(calls, ['prevent','session','focus']);
  keys = {newChat:null};
  change();
  assert.equal(key.value, null);
  unmount();
  assert.equal(listeners.size, 0);
  assert.equal(change, null);
  assert.equal(transfer, null);
});

// Exercise the actual settings router, not a second list of adapter-side routes.
const settingsRules = JSON.parse(fs.readFileSync(new URL('../../desktop/rules/settings.json', import.meta.url), 'utf8'));
const panelSource = parse(fs.readFileSync(new URL('./DesktopSettings.vue', import.meta.url), 'utf8'))
  .descriptor.scriptSetup.content.replace(/^import .*;\n/gm, '');
for (const adapter of ['preload', 'contract']) test(`settings sections, offline drafts and disposal via ${adapter}`, async t => {
  const win = new EventTarget(), rendered = [], index = [];
  let route, unmount, expired = 0;
  const connect = fn => { route = fn; };
  const callbacks = {rendered:serial => rendered.push(serial), index:rows => index.push(JSON.stringify(rows))};
  if (adapter === 'preload') win.obdSettings = {connect, ...callbacks, expired:() => expired++};
  else t.after(provideNative({role:'panel', panel:{...callbacks,
    onRoute(fn) { connect(fn); return () => { route = null; }; }}, session:{expired:() => expired++}}, win));
  const ctx = vm.createContext({...Vue, settingsRules, window:win, native:() => native(win), document:{querySelectorAll:() => []},
    getThemeState:() => ({mode:'auto'}), controllerRestart:() => () => {}, ElMessage:{closeAll(){}},
    authMode:Vue.ref('controller'), defineLazyView:(load, label) => ({load, label}),
    Api:{settingsSpecs:async () => ({groups:[{title:'系统', paths:['path']}], specs:{path:{title:'标题', value:'draft'}}})},
    onMounted:fn => fn(), onBeforeUnmount:fn => { unmount = fn; }});
  const run = code => vm.runInContext(code, ctx);
  run(panelSource);
  const sections = settingsRules.controller.map(item => item.id);
  assert.deepEqual(Array.from(run('Object.keys(sections)')), sections);
  const send = (section, serial, extra) => route?.({section, serial, theme:'auto', online:true, ...extra});
  // Let the VM's async continuation run after Vue's nextTick in the outer realm.
  const flush = () => new Promise(resolve => setImmediate(resolve));
  for (const [serial, section] of sections.entries()) {
    send(section, serial, {setting:'path', developmentDownloads:section === 'client'});
    await flush();
    assert.equal(run('current.value'), section);
    assert.equal(run('active.value.label'), settingsRules.controller[serial].title);
    assert.equal(run('active.value.load'), run('loaders')[settingsRules.controller[serial].view]);
    assert.equal(run('developmentDownloads.value'), section === 'client');
  }
  assert.equal(run('target.value.path'), 'path');
  assert.deepEqual(rendered, sections.map((_, i) => i));
  assert.equal(index.length, 1);
  assert.match(index[0], /标题/); assert.doesNotMatch(index[0], /draft/);
  const next = sections.length;
  send('channels', next, {online:false});
  assert.equal(run('current.value'), sections.at(-1));
  send('channels', next); send('templates', next + 1);
  await flush();
  assert.deepEqual(rendered.slice(-2), [next - 1, next + 1]);
  send(settingsRules.local[0].id, next + 2);
  await flush();
  assert.equal(run('current.value'), '', 'no local preference view is mounted in the account panel');
  win.dispatchEvent(new Event('openbear:session-ended'));
  send('logs', next + 3);
  unmount();
  send('channels', next + 4);
  await flush();
  win.dispatchEvent(new Event('openbear:session-ended'));
  assert.equal(expired, 1);
  assert.equal(rendered.at(-1), next + 2, 'no late acknowledgement after teardown');
  assert.equal(run('current.value'), 'logs');
});
