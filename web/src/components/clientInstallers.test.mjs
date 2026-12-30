import '../domTestEnv.mjs';
import '../testing/appHarness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mount, flushPromises} from '@vue/test-utils';
import {Api} from '../api.js';

const ClientInstallers = (await import('./ClientInstallers.vue')).default;

test('only an explicit download lookup gets release assets; retry and show the actual installer version', async t => {
  const names = ['win-x64.exe', 'mac-arm64.dmg', 'linux-amd64.deb', 'linux-x86_64.rpm', 'linux-x86_64.AppImage',
    'linux-arm64.deb', 'linux-aarch64.rpm', 'linux-arm64.AppImage'];
  const files = Object.fromEntries(names.map(n => [n, `https://github.com/unit/obd/releases/download/client-v1.0.0/OBd-1.0.0-${n}`]));
  let calls = 0;
  t.mock.method(Api, 'clientInstallers', async () => ++calls === 1 ? {ok: true, error: 'no_client_release'} :
    {ok: true, version: '1.0.2', runtimeVersion: '1.0.0', files});
  const wrapper = mount(ClientInstallers);
  t.after(() => wrapper.unmount());
  assert.equal(calls, 0);
  wrapper.element.open = true;
  await wrapper.trigger('toggle');
  await flushPromises();
  assert.match(wrapper.text(), /还没有可下载/);
  assert.equal(wrapper.findAll('.installer-links a').length, 0);
  await wrapper.get('button').trigger('click');
  await flushPromises();
  assert.equal(wrapper.get('.release-version').text(), '公开版 v1.0.2');
  assert.match(wrapper.text(), /安装包内置 v1\.0\.0/);
  assert.match(wrapper.text(), /已安装.*检查更新/);
  assert.doesNotMatch(wrapper.text(), /登录后可更新/);
  assert.deepEqual(wrapper.findAll('.installer-links a').map(a => a.attributes('href')), Object.values(files));
  assert.equal(wrapper.findAll('.installer-row').length, 4);
  assert.equal(calls, 2);
});
