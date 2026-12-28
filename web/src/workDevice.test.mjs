import test from 'node:test';
import assert from 'node:assert/strict';
import {authMode} from './authMode.js';
import {applyFeatureSettings, resetFeatureTogglesForTest} from './featureToggles.js';
import {draftWorkTarget, newConversationWorkDevice, workDevicesEnabled} from './workDevice.js';

const here = {serverId: 'pc', name: '开发 Windows', enrolledAtMs: 23};
const controller = {serverId: '', name: '主控', online: true, cwd: '/workspace'};

test('only ordinary new controller chats with hosts enabled receive an OBd creation hint', t => {
  const previous = globalThis.window, mode = authMode.value;
  t.after(() => {
    if (previous === undefined) delete globalThis.window; else globalThis.window = previous;
    authMode.value = mode;
    resetFeatureTogglesForTest();
  });
  const hint = () => newConversationWorkDevice('local:new', 'console');
  globalThis.window = {obd: {currentDevice: () => here}};
  authMode.value = 'controller';
  assert.deepEqual(hint(), {});
  applyFeatureSettings({'features.servers': false});
  assert.equal(workDevicesEnabled.value, false);
  assert.deepEqual(hint(), {});
  applyFeatureSettings({'features.servers': true});
  assert.deepEqual(hint(), {defaultWorkServerId: 'pc', defaultWorkEnrolledAtMs: 23});
  const choice = {serverId: '', cwd: '/chosen'};
  assert.deepEqual(newConversationWorkDevice('local:new', 'console', choice), {workDevice: choice});
  assert.deepEqual(newConversationWorkDevice('existing'), {});
  assert.deepEqual(newConversationWorkDevice('local:assistant', 'assistant'), {});
  for (const child of ['managed', 'gateway']) {
    authMode.value = child;
    assert.equal(workDevicesEnabled.value, false);
    assert.deepEqual(hint(), {});
  }
  authMode.value = 'controller';
  globalThis.window.obd.currentDevice = () => null;
  assert.deepEqual(hint(), {});
  delete globalThis.window.obd;
  assert.equal(workDevicesEnabled.value, true);
  assert.deepEqual(hint(), {});
});

test('draft preview keeps configured controller paths and inherited devices, including offline ones', () => {
  const devices = [controller, {...here, online: true}];
  const folder = {override: null, effective: controller, devices};
  assert.equal(draftWorkTarget(folder, null), controller);
  assert.equal(draftWorkTarget({...folder, configured: false}, here).serverId, 'pc');
  assert.equal(draftWorkTarget({...folder, configured: true}, here), controller);
  const explicit = {serverId: '', cwd: ''};
  assert.equal(draftWorkTarget({...folder, override: explicit, effective: explicit}, here), explicit);
  const remote = {serverId: 'other', online: false, cwd: '/project'};
  assert.equal(draftWorkTarget({...folder, effective: remote}, here), remote);
});


test('a replacement or an old desktop without its enrollment is never the current computer', async () => {
  const {isCurrentDevice} = await import('./workDevice.js');
  const replacement = {...here, enrolledAtMs: 99, online: true};
  const folder = {effective: controller, configured: false, devices: [controller, replacement]};
  for (const old of [here, {serverId: here.serverId}]) {
    assert.equal(draftWorkTarget(folder, old).online, false);
    assert.equal(isCurrentDevice(replacement, old), false);
  }
  assert.equal(isCurrentDevice(replacement, replacement), true);
});

test('same-name device labels distinguish even ids with the same suffix', async () => {
  const {workDeviceName} = await import('./workDevice.js');
  const twins = ['a-123456', 'b-123456'].map(serverId => ({serverId, name:'Twin', platform:'linux'}));
  assert.equal(workDeviceName(twins[0], [twins[0], controller]), 'Twin');
  assert.notEqual(workDeviceName(twins[0], twins), workDeviceName(twins[1], twins));
});
