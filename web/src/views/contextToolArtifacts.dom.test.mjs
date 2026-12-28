// The tool-result setting row without a browser, on the real SettingsView: editing it sends one
// PATCH for that setting and shows 0 as "关闭（0 token）"; an older server without the setting
// keeps saving the compaction ratio and shows no tool-result row. The row's fit and contrast in
// light/dark stay in contextToolArtifacts.browser.test.mjs.
import {window} from '../domTestEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {openPage} from '../testing/appHarness.mjs';
import {createSettingsBackend, TOOL_RESULT_PATH} from './contextToolArtifactsFixture.mjs';

window.__OPENBEAR_AUTH_MODE__ = 'controller';
const SettingsView = (await import('./SettingsView.vue')).default;

test('setting disclosure exposes the path, effect and limits; path search reveals the match without saving', async t => {
  const backend = createSettingsBackend();
  const {page, unmount} = await openPage(t, SettingsView, {url: '/settings', handler: backend.handle});
  const row = page.locator('.settings-row', {hasText: '工具结果落盘阈值'});
  const toggle = row.locator('h4 button'), details = row.locator('.settings-technical');
  await row.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await toggle.getAttribute('aria-controls'), await details.getAttribute('id'));
  await toggle.click();
  await details.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const text = await details.textContent();
  for (const part of [TOOL_RESULT_PATH, '下一轮生效', '单位 token', '至少 0 token']) assert.ok(text.includes(part), part);
  await toggle.click();
  await details.waitFor({state: 'hidden'});
  const search = page.locator('.settings-search input');
  await search.fill('  ');
  assert.equal(await page.locator('.settings-intro h2').innerText(), 'Agent');
  assert.equal(await page.locator('.settings-domain').getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('.settings-domain-label').count(), 0);
  await search.fill('  ' + TOOL_RESULT_PATH + '  ');
  await details.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.settings-row').count(), 1);
  await search.fill('unknown_setting');
  await page.locator('.settings-empty').waitFor();
  assert.equal(await page.locator('.settings-row').count(), 0);
  await page.locator('[aria-label="清除搜索"]').click();
  assert.equal(await page.locator('.settings-row').count(), 2);
  assert.equal(backend.calls.length, 0);
  await unmount();
});

// The save path does not depend on width or theme: the rows of the browser test run once each.
for (const newBackend of [true, false]) test(`${newBackend ? 'new' : 'old'} backend saves the setting it knows`, async t => {
  const backend = createSettingsBackend({newBackend}), {calls} = backend;
  const {page, unmount} = await openPage(t, SettingsView, {url: '/__test', width: 390, height: 844, handler: backend.handle});
  const title = newBackend ? '工具结果落盘阈值' : '压缩触发比例';
  const row = page.locator('.settings-row').filter({has: page.locator('h4', {hasText: title})});
  await row.waitFor();
  await row.locator('.value-pill').click();
  const dialog = page.locator(`[role="dialog"][aria-label="${title}"]`);
  await dialog.waitFor();
  assert.equal(await dialog.getAttribute('aria-modal'), 'true');
  assert.equal(await row.locator('input').count(), 0);
  const field = dialog.locator('input');
  assert.equal(await field.inputValue(), newBackend ? '16000' : '0.7');
  await field.fill(newBackend ? '1000' : '0.4');
  await dialog.locator('button', {hasText: '取消'}).click();
  await dialog.waitFor({state:'hidden'});
  assert.equal(calls.length, 0);
  await row.locator('.value-pill').click();
  assert.equal(await field.inputValue(), newBackend ? '16000' : '0.7');
  await field.fill(newBackend ? '0' : '0.6');
  await field.press('Enter');
  await row.locator('.value-pill').filter({hasText: newBackend ? '关闭（0 token）' : '0.6'}).waitFor();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, newBackend ? TOOL_RESULT_PATH : 'agent.compactRatio');
  if (!newBackend) assert.equal(await page.getByText('工具结果落盘阈值', {exact: true}).count(), 0);
  await unmount();
});
