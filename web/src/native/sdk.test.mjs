import test from 'node:test';
import assert from 'node:assert/strict';
import {createNative, native, provideNative} from './index.js';
import {desktopProfile} from '../desktopClient.js';
import {pushSupport} from '../pwa/pushClient.js';
import {desktopWindow} from '../servers/desktopWindow.js';
import {appWindowSpec, hasAppWindows, windowTarget} from '../innerApps/shell/appWindow.js';

function browser() {
  return Object.assign(new EventTarget(), {location:new URL('https://example.test/settings?desktop=1'),
    isSecureContext:true, navigator:{serviceWorker:{}}, Notification:{}, PushManager:{}});
}

test('a URL grants no role; injection replaces rather than extends a host and is scoped to one view', () => {
  const win = browser(), other = browser();
  assert.equal(native(win).role, 'browser');
  assert.equal(native(win).supports('panel.onRoute'), false);
  assert.equal(pushSupport(win).supported, true);
  win.obd = {platform:'darwin', version:'2', activity(){}, chooseDirectory(){}, invoke(){}};
  const host = native(win);
  assert.equal(desktopProfile(host).shortcut('Ctrl+N'), '⌘N');
  assert.equal(pushSupport(win).supported, false);
  assert.equal(host.supports('files.pickDirectory'), true);
  assert.equal(host.supports('window.create'), false);
  assert.equal(host.supports('notifications.enabled'), false);
  assert.equal(host.invoke, undefined);
  const restore = provideNative({role:'application', platform:'windows', window:{openMenu(){}, invoke(){}}}, win);
  assert.equal(desktopProfile(native(win)).desktopClient, true);
  assert.equal(desktopProfile(native(win)).shortcut('Ctrl+N'), 'Ctrl+N');
  assert.equal(pushSupport(win).supported, true, 'a host without notifications retains Web Push');
  assert.equal(native(win).supports('files.pickDirectory'), false);
  assert.equal(native(win).supports('window.openMenu'), true);
  assert.equal(native(win).window.invoke, undefined);
  assert.equal(native(other).role, 'browser');
  restore();
  assert.equal(native(win), host);
});

test('window creation only passes declarative options to an available, active same-origin host', async () => {
  const win = browser(), requests = [];
  win.navigator.userActivation = {isActive:true};
  win.obd = {createWindow:async options => { requests.push(options); return true; }};
  const host = native(win);
  assert.equal(host.supports('window.create'), true);
  const options = {id:'page',route:'/docs?item=1',title:'文档',width:900,height:700,minWidth:300,minHeight:280,
    x:0,y:20,resizable:true,remember:false,reuse:true};
  const pending = host.window.create({...options, other:'omitted'});
  assert.deepEqual(requests, [options], 'no asynchronous gap before the host call');
  assert.equal(await pending, true);
  assert.equal(await host.window.create({...options, route:'https://other.test/docs'}), false);
  win.navigator.userActivation.isActive = false;
  assert.equal(await host.window.create(options), false);
  assert.equal(requests.length, 1);
});

test('inner apps have one window per app, with separate targets and role-specific callbacks',()=>{
  const win=browser();
  win.obd={createWindow(){}};
  assert.equal(hasAppWindows(native(win)),false);
  win.obd={createWindow(){},onInnerEvent(){}};
  assert.equal(hasAppWindows(native(win)),true);
  assert.equal(native(win).window.postInnerEvent,undefined);
  const child=browser();child.obd={onInnerTarget(){},postInnerEvent(){},createWindow(){}};
  assert.equal(hasAppWindows(native(child)),false);
  assert.ok(native(child).supports('window.onInnerTarget'));
  const old=appWindowSpec({appId:'app_a',version:1,snapshot:'s_1',text:'private'},'sample');
  assert.deepEqual(windowTarget(new URL(old.route,win.location.href).hash),{conversationUuid:'sample',version:1,snapshot:'s_1'});
  assert.equal(old.id,appWindowSpec({appId:'app_a'},'other').id);
  assert.notEqual(old.id,appWindowSpec({appId:'app_b'}).id);
  assert.ok(old.remember&&old.reuse&&!JSON.stringify(old).includes('private'));
  assert.equal(appWindowSpec({appId:'bad&x'}),null);
});

test('site shortcuts require the main host and pass a single declarative request inside the click', async () => {
  const win = browser(), calls = [];
  const obd = {openSite:async spec => { calls.push(spec); return true; }, forgetSite:async id => { calls.push(id); }};
  for (const other of [win, {obd:{}}, {obd, obdSettings:{}}, {obd, obdDesktop:{}}]) {
    assert.equal(native(other).sites.open, undefined);
    assert.equal(native(other).sites.forget, undefined);
    assert.equal(native(other).supports('sites.open'), false);
  }
  win.obd = obd;
  win.navigator.userActivation = {isActive:true};
  const host = native(win);
  const spec = {id:'site-12345678-abcd-4123-b123-123456789abc', url:'http://example.test/docs', keep:true};
  const pending = host.sites.open({...spec, preload:'ignored', session:'ignored'});
  assert.deepEqual(calls, [spec]);
  assert.equal(await pending, true);
  for (const bad of [{url:'file:///docs'}, {url:'https://me:pw@example.test/'}, {keep:'yes'}]) {
    assert.equal(await host.sites.open({...spec, ...bad}), false);
  }
  win.navigator.userActivation.isActive = false;
  assert.equal(await host.sites.open(spec), false);
  await host.sites.forget(spec.id);
  assert.deepEqual(calls, [spec, spec.id]);
});

test('preference sync is an explicit workspace operation, never inherited by settings or viewer windows', () => {
  const packets = [];
  const obd = {syncPreferences(packet) { packets.push(packet); }};
  for (const win of [browser(), {obd:{settingsStatus(){}}}, {obd,obdDesktop:obd}, {obd,obdSettings:obd}]) {
    assert.equal(native(win).supports('panel.syncPreferences'), false);
    assert.equal(native(win).panel.syncPreferences, undefined);
  }
  const host = native({obd});
  assert.equal(host.supports('panel.syncPreferences'), true);
  host.panel.syncPreferences({type:'wake'});
  assert.deepEqual(packets, [{type:'wake'}]);
});

test('settings, notification, device and update listeners can be removed and mounted again', () => {
  const win = browser(), calls = [];
  let send, subscriptions = 0;
  win.obd = {activity(){}, currentDevice(){}, notificationsEnabled(){}, clientUpdate(){},
    onSettingsEvent(fn) { subscriptions++; send = fn; }};
  const host = native(win);
  const disposers = [host.notifications.onAction(row => calls.push(row.id)),
    host.notifications.onChange(() => calls.push('notices')), host.device.onChange(() => calls.push('device')),
    host.updates.onChange(() => calls.push('update')), host.panel.onMessage(({name}) => calls.push(name))];
  function dispatch() {
    win.dispatchEvent(new CustomEvent('obd:open', {detail:{id:'item'}}));
    for (const name of ['obd:notifications','obd:device','obd:client-update']) win.dispatchEvent(new Event(name));
    send('models');
  }
  dispatch();
  for (const dispose of disposers) dispose();
  dispatch();
  const stop = native(win).panel.onMessage(({name}) => calls.push(name));
  send('settings'); stop();
  assert.deepEqual(calls, ['item','notices','device','update','models','settings']);
  assert.equal(subscriptions, 1, 'an old preload must not accumulate listeners');
  let disconnected = 0;
  const panel = native({obdSettings:{connect:() => () => disconnected++}});
  const disconnect = panel.panel.onRoute(assert.fail);
  disconnect(); disconnect();
  assert.equal(disconnected, 1);
});

test('a reserved HTML preview is one-shot and a denied reservation cannot fall through to direct open', async () => {
  const calls = [], show = async (...args) => { calls.push(args); return true; };
  const preview = native({obd:{previewHtml:assert.fail, reserveHtmlPreview:() => show}}).preview;
  const open = preview.reserveHtml(), content = {title:'page.html', html:'<main></main>'};
  assert.equal(await open(content), true);
  assert.equal(await open(content), false);
  assert.equal(native({obd:{previewHtml:show, reserveHtmlPreview:() => null}}).preview.reserveHtml(), null);
  assert.equal(await native({obd:{previewHtml:show}}).preview.reserveHtml()(content), true);
  assert.deepEqual(calls, [[content.title,content.html],[content.title,content.html]]);
});

test('standalone viewers only report changed geometry; no workspace or settings powers', t => {
  const win = browser(), actual = [], storage = new Map();
  const globals = {window:win, document:{fullscreenElement:null}, getComputedStyle:() => ({paddingLeft:'5px', paddingBottom:'10px'}),
    localStorage:{getItem:key => storage.get(key), setItem:(key,value) => storage.set(key,value)}};
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true, value});
    t.after(() => { if (before) Object.defineProperty(globalThis,key,before); else delete globalThis[key]; });
  }
  const start = () => desktopWindow('box', 'rdp');
  assert.equal(start(), null);
  Object.assign(win, {innerWidth:800,innerHeight:600,devicePixelRatio:2, obd:{activity(){},chooseDirectory(){}},
    obdSettings:{logout(){}, developmentFiles(){}}, obdDesktop:{reportSize:(...args) => actual.push(args)}});
  const host = native(win);
  assert.equal(host.role, 'viewer');
  assert.equal(desktopProfile(host).desktopClient, false);
  for (const capability of ['session.requestLogout','files.listReferences','files.pickDirectory','notifications.post']) {
    assert.equal(host.supports(capability), false);
  }
  function drive(view) {
    const stage = {clientWidth:750,clientHeight:550};
    view.report(stage, {width:1920,height:1080}, true);
    view.report(stage, {width:1920,height:1080}, true);
    document.fullscreenElement = stage;
    view.report(stage, {width:960,height:540});
    document.fullscreenElement = null;
  }
  drive(start());
  assert.deepEqual(actual, [['rdp',1920,1080,55,60,true]]);
  start().save({height:720});
  const reports = [];
  t.after(provideNative({role:'viewer', window:{reportContentSize:record => reports.push(record)}}, win));
  assert.deepEqual(start().saved, {height:720});
  drive(start());
  assert.deepEqual(reports, [{key:'rdp', width:1920, height:1080, padX:55, padY:60, follow:true}]);
  assert.equal(createNative({role:'viewer'}).supports('window.reportContentSize'), false);
});
