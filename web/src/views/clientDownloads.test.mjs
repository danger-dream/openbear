import '../domTestEnv.mjs';
import '../testing/appHarness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mount, flushPromises} from '@vue/test-utils';
import {Api} from '../api.js';
import {authMode} from '../authMode.js';
import {clientDownloads} from '../clientDownloads.js';
import {provideNative} from '../native/index.js';

const ClientDownloadsView = (await import('./ClientDownloadsView.vue')).default;
const repo = 'https://github.com/org/alternate/releases/download';
const names = ['win-x64.exe', 'mac-arm64.dmg', 'linux-amd64.deb', 'linux-x86_64.rpm', 'linux-x86_64.AppImage',
  'linux-arm64.deb', 'linux-aarch64.rpm', 'linux-arm64.AppImage'];
const files = Object.fromEntries(names.map(key => [key, `${repo}/client-v1.0.0/OBd-1.0.0-${key}`]));
const data = {version:'1.0.4-rc.1', runtimeVersion:'1.0.0', files};

test('settings downloads use the published installer and the matching signed core release, including after refresh', async t => {
  let calls = 0;
  const requests = [];
  t.mock.method(Api, 'clientInstallers', async refresh => {
    requests.push(refresh);
    calls++;
    if (calls === 1) return data;
    if (calls === 2) return {ok:true, error:'no_client_release'};
    if (calls === 3) throw new Error('unreachable');
    return {...data, version:data.runtimeVersion};
  });
  const page = mount(ClientDownloadsView);
  t.after(() => page.unmount());
  await flushPromises();
  assert.deepEqual(page.findAll('.file-links a').map(a => a.attributes('href')), Object.values(files));
  assert.match(page.text(), /未经 Apple 公证/);
  assert.match(page.text(), /当前主控提供公开版列表/);
  assert.match(page.text(), /更新来源和通道/);
  assert.doesNotMatch(page.text(), /登录即.*更新/);
  assert.equal(page.get('.core-download').attributes('href'), `${repo}/client-v1.0.4-rc.1/core.asar`);
  assert.deepEqual(page.findAll('.metadata a').map(a => a.attributes('href')), ['manifest.json', 'manifest.sig'].map(n => `${repo}/client-v1.0.4-rc.1/${n}`));
  await page.get('.refresh').trigger('click');
  await flushPromises();
  assert.match(page.text(), /还没有可下载/);
  assert.equal(page.findAll('a').length, 0);
  await page.get('.download-state button').trigger('click');
  await flushPromises();
  assert.match(page.text(), /暂时无法获取/);
  assert.equal(page.findAll('a').length, 0);
  await page.get('.refresh').trigger('click');
  await flushPromises();
  assert.deepEqual(requests, [false, true, true, true]);
  assert.match(page.text(), /已包含此版本/);
  assert.equal(page.get('.core-download').attributes('href'), `${repo}/client-v1.0.0/core.asar`);
});

test('only opted-in desktop settings list native development files, independent of the public feed', async t => {
  const previous = authMode.value;
  authMode.value = 'controller';
  const sha256 = 'b'.repeat(64), downloads = [];
  let calls = 0, publicCalls = 0, result = {version: '1.1.0-dev.9', runtimeVersion: '1.1.0-dev.7', files: names, sha256};
  window.obdSettings = {
    developmentFiles: async () => { calls++; return result; },
    downloadDevelopment: async (...args) => { downloads.push(args); return true; },
  };
  t.after(() => { delete window.obdSettings; authMode.value = previous; });
  t.mock.method(Api, 'clientInstallers', async () => { publicCalls++; return data; });
  const page = mount(ClientDownloadsView, {attachTo: document.body, props: {desktopSettings:true, developmentDownloads:true}});
  t.after(() => page.unmount());
  await flushPromises();
  assert.equal(calls, 1);
  assert.equal(publicCalls, 0);
  assert.match(page.text(), /主控开发版/);
  assert.ok(page.text().includes(`当前主控 ${window.location.host} 提供开发版文件`));
  assert.match(page.text(), /只保存文件.*自动更新/);
  assert.match(page.text(), /1\.1\.0-dev\.7/);
  assert.match(page.text(), /1\.1\.0-dev\.9/);
  const buttons = page.findAll('.file-links button, button.core-download, .metadata button');
  assert.equal(buttons.length, 11);
  for (const button of buttons) await button.trigger('click');
  assert.deepEqual(downloads, [...names, 'core.asar', 'manifest.json', 'manifest.sig'].map(name => [sha256, name]));
  await page.findAll('button').find(b => b.text() === '公开版').trigger('click');
  await flushPromises();
  assert.deepEqual(page.findAll('.file-links a').map(a => a.attributes('href')), Object.values(files));
  assert.doesNotMatch(page.text(), /-dev\./);
  result = {...result, files: []};
  await page.findAll('button').find(b => b.text() === '主控开发版').trigger('click');
  await flushPromises();
  assert.equal(page.findAll('.file-links').length, 0);
  assert.ok(page.find('button.core-download').exists());
  result = {error:'no_development_build'};
  await page.get('[aria-label="刷新客户端下载"]').trigger('click');
  await flushPromises();
  assert.match(page.text(), /没有.*开发版/);
  assert.equal(page.findAll('.core-download').length, 0);
  let finish;
  result = new Promise(resolve => { finish = resolve; });
  await page.get('[aria-label="刷新客户端下载"]').trigger('click');
  await page.setProps({developmentDownloads:false});
  finish({version:'1.1.0-dev.9', runtimeVersion:'1.1.0-dev.7', files:names, sha256});
  await flushPromises();
  assert.doesNotMatch(page.text(), /开发版|-dev\./);
  assert.ok(page.text().includes(`当前主控 ${window.location.host} 提供公开版列表`));
  assert.match(page.text(), /仅更新来源主控提供开发文件/);
  assert.equal(page.findAll('.file-links a').length, 8);
  const before = calls;
  const browser = mount(ClientDownloadsView, {props:{developmentDownloads:true}});
  await flushPromises();
  assert.equal(calls, before);
  assert.doesNotMatch(browser.text(), /开发版|-dev\./);
  browser.unmount();
});

test('contract-only panel requires both file operations and sends a revision-bound reference', async t => {
  const previous = authMode.value;
  authMode.value = 'controller';
  t.after(() => { authMode.value = previous; });
  t.mock.method(Api, 'clientInstallers', async () => data);
  const page = () => mount(ClientDownloadsView, {attachTo:document.body, props:{desktopSettings:true, developmentDownloads:true}});
  const reset = provideNative({role:'panel', files:{listReferences:assert.fail}});
  const limited = page();
  await flushPromises();
  assert.equal(limited.find('.download-source').exists(), false);
  assert.equal(limited.findAll('.file-links a').length, names.length);
  limited.unmount(); reset();
  const revision = 'a'.repeat(64), references = [];
  t.after(provideNative({role:'panel', files:{
    listReferences:async () => ({version:'1.2.1-dev.2', runtimeVersion:'1.2.1-dev.1', sha256:revision, files:names}),
    saveReference:async item => { references.push(item); return false; },
  }}));
  const enabled = page();
  t.after(() => enabled.unmount());
  await flushPromises();
  await enabled.get('button.core-download').trigger('click');
  await flushPromises();
  assert.deepEqual(references, [{revision, name:'core.asar'}]);
  assert.match(enabled.get('[role="alert"]').text(), /刷新列表/);
});

test('invalid and development sources cannot become public downloads', () => {
  for (const version of ['1.0.4-dev.1', '../other', 'latest', '', undefined]) assert.equal(clientDownloads({...data, version}), null);
  for (const url of ['javascript:alert(1)', 'https://example.org/file', files[names[0]].replace('client-v', 'node-v'), files[names[0]].replace('github.com/', 'github.com.example.com/')]) {
    assert.equal(clientDownloads({...data, files:{[names[0]]:url}}), null);
  }
  assert.equal(clientDownloads({...data, files:{...files, [names[0]]:files[names[0]].replace('org/', 'different/')}}), null);
  assert.equal(clientDownloads({...data, error:'github_unreachable'}), null);
});
