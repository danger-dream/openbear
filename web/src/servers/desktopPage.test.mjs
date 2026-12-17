import {test} from 'node:test';
import assert from 'node:assert/strict';
import {desktopUrl, desktopTab, useLegacyDesktop, desktopState, browserIssue} from './desktopPage.js';
import {pageSession} from '../sessionBoundary.js';

const machine = platform => ({id: 'id&name', name: 'personal', live: {caps: {exec: true}}, node: {caps: {exec: true}, info: {platform}}});
test('desktop links target a separate tab without passing credentials or labels', t => {
  t.after(() => { pageSession.instanceId = pageSession.contextToken = ''; });
  const win = machine('windows');
  assert.deepEqual(desktopTab, {target: '_blank', rel: 'opener'});
  assert.equal(desktopUrl(win), '/servers?desktop=id%26name');
  assert.equal(desktopUrl(win, true), '/servers?desktop=id%26name&protocol=rdp');
  pageSession.instanceId = 'tenant';
  pageSession.contextToken = 'secret';
  assert.equal(desktopUrl(machine('darwin'), true), '/servers?desktop=id%26name&protocol=vnc&_ob_instance=tenant');
});
test('Linux exposes an X11 desktop before the helper starts but never grants device permissions', () => {
  const server = machine('linux');
  assert.equal(desktopUrl(server), '');
  server.live.desktopCapable = true;
  assert.equal(desktopUrl(server), '/servers?desktop=id%26name');
  server.node.info.openwrt = true;
  assert.equal(desktopUrl(server), '');
  delete server.node.info.openwrt;
  delete server.live.desktopCapable;
  server.live.desktopReady = true;
  assert.equal(desktopUrl(server), '/servers?desktop=id%26name');
  server.live.caps.exec = false;
  assert.equal(desktopUrl(server), '');
  assert.equal(desktopUrl({...machine('darwin'), live: null}), '');
});

test('absence or loss of native readiness never selects a legacy protocol', () => {
  for (const platform of ['windows', 'darwin']) {
    const node = machine(platform);
    for (const ready of [undefined, false, true]) {
      node.live.desktopReady = ready;
      for (const request of [undefined, null, '', 'native', 'other']) {
        assert.equal(useLegacyDesktop(node, request), false, `${platform} / ${ready} / ${request}`);
      }
    }
  }
  const win = machine('windows');
  win.live.desktopReady = false;
  assert.equal(useLegacyDesktop(win, 'native'), false);
  win.live.desktopReady = true;
  assert.match(desktopUrl(win), /protocol=native/);
  assert.equal(useLegacyDesktop(win), false);
  assert.equal(useLegacyDesktop(win, 'rdp'), true);
  assert.equal(useLegacyDesktop(win, 'vnc'), false);
  assert.equal(useLegacyDesktop(machine('linux'), 'rdp'), false);
  assert.equal(useLegacyDesktop(machine('darwin'), 'vnc'), true);
});

test('desktop status explains missing requirements without mistaking them for readiness', () => {
  const mac = machine('darwin');
  mac.live.desktopReady = true;
  assert.equal(desktopState(mac).ready, true);
  mac.live.desktopStatus = {state: 'missing_permissions'};
  assert.match(desktopState(mac).detail, /屏幕与系统音频录制、辅助功能/);
  assert.ok(!desktopState(mac).ready && desktopState(mac).fallback);
  for (const state of ['installing', 'updating', 'uninstalling']) {
    mac.live.desktopStatus = {state, progress: 0};
    assert.equal(desktopState(mac).progress, 0);
    assert.equal(desktopState(mac).pending, true);
  }
  mac.live.desktopStatus = {state: 'error', detail: '校验失败'};
  assert.equal(desktopState(mac).detail, '校验失败');
  mac.live.caps.exec = false;
  assert.ok(!desktopState(mac).fallback);
  mac.live = null;
  assert.match(desktopState(mac).title, /离线/);
  assert.ok(!desktopState(mac).fallback);
  const linux = machine('linux');
  linux.live.desktopStatus = {state: 'no_display'};
  assert.equal(desktopState(linux).fallback, false);
  assert.match(desktopState(linux).title, /图形桌面/);
});

test('first enablement is explicit; only an installed component can repair itself', () => {
  const win = machine('windows');
  win.live.features = ['desktop.manage'];
  win.live.desktopStatus = {state: 'not_installed', installed: false, running: false};
  const st = desktopState(win);
  assert.equal(st.canManage, true);
  assert.equal(st.canAutoInstall, false);
  assert.equal(st.first, true);
  assert.equal(st.canInstall, true);
  assert.equal(st.installed, false);

  win.live.desktopStatus = {state: 'ready', installed: true, running: true, version: '1.0.0-dev.1'};
  win.live.desktopReady = true;
  const readySt = desktopState(win);
  assert.equal(readySt.ready, true);
  assert.equal(readySt.installed, true);
  assert.equal(readySt.canManage, true);
  assert.equal(readySt.version, '1.0.0-dev.1');

  const headless = machine('linux');
  headless.live.features = ['desktop.manage'];
  headless.live.desktopStatus = {state: 'no_display', installed: false, running: false};
  assert.equal(desktopState(headless).canAutoInstall, false);
  assert.equal(desktopState(headless).canInstall, false);
});


test('repair, Mac view-only, legacy node upgrade and management after X11 disappears', () => {
  const old = machine('windows');
  assert.equal(desktopState(old).canUpdateNode, true);
  const linux = machine('linux');
  linux.live.features = ['desktop.manage'];
  linux.live.desktopStatus = {state: 'no_display', installed: true};
  assert.ok(desktopUrl(linux));
  assert.equal(desktopState(linux).canManage, true);
  linux.live.desktopStatus = {state: 'error', installed: true, reason: 'missing_encoder'};
  assert.equal(desktopState(linux).canAutoInstall, true);
  const mac = machine('darwin');
  mac.live.features = ['desktop.manage'];
  mac.live.desktopStatus = {state: 'missing_permissions', installed: true, permissions: {control: false, screen: true}};
  assert.equal(desktopState(mac).canView, true);
  mac.live.desktopStatus.permissions.screen = false;
  assert.equal(desktopState(mac).canView, false);
  mac.live.desktopStatus = {state: 'not_installed'};
  mac.node.info.arch = 'amd64';
  assert.ok(!desktopState(mac).canInstall);
});

test('secure context and a usable H.264 decoder are required before any installation', async () => {
  assert.match(await browserIssue({}), /HTTPS/);
  const win = {isSecureContext: true, EncodedVideoChunk: {}, VideoDecoder: {isConfigSupported: async () => ({supported: false})}};
  assert.match(await browserIssue(win), /H.264/);
  win.VideoDecoder.isConfigSupported = async () => ({supported: true});
  assert.equal(await browserIssue(win), '');
});

test('old Linux host opens node update; a current headless node has no misleading link', () => {
  const host = machine('linux');
  host.live.features = ['jobs'];
  host.node.info.arch = 'amd64';
  assert.equal(desktopUrl(host), '/servers?desktop=id%26name');
  assert.equal(desktopState(host).canUpdateNode, true);
  host.live.features.push('desktop.manage');
  assert.equal(desktopUrl(host), '');
  host.live.features.pop();
  host.node.info.openwrt = true;
  assert.equal(desktopUrl(host), '');
});

test('built-in desktops do not offer package operations, even with an old management feature', () => {
  for (const features of [['desktop.builtin'], ['desktop.manage', 'desktop.builtin']]) {
    const server = machine('windows');
    server.live.features = features;
    for (const state of ['not_installed', 'unavailable', 'service_stopped', 'error', 'ready']) {
      server.live.desktopStatus = {state, version: '1.2.3', installed: state !== 'not_installed', reason: 'missing_encoder'};
      const next = desktopState(server);
      assert.equal(next.canManage, false);
      assert.equal(next.version, '');
      assert.ok(!next.canInstall && !next.canUpdateNode && !next.canAutoInstall);
      assert.equal(!!next.ready, state === 'ready');
      assert.ok(next.fallback);
    }
    server.node.info.platform = 'linux';
    server.live.desktopStatus = {state: 'no_display', installed: true};
    assert.equal(desktopUrl(server), '');
    server.node.info.platform = 'darwin';
    server.live.desktopStatus = {state: 'missing_permissions', permissions: {control: false, screen: true}};
    assert.equal(desktopState(server).canView, true);
    assert.match(desktopUrl(server, true), /protocol=vnc/);
  }
});
