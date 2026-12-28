import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {startBrowserTestServer} from '../browserTestServer.mjs';

const {chromium} = createRequire(import.meta.url)('../testing/playwright.cjs');
const entry = `
import '/src/monaco-worker.js';
import {createApp, h, KeepAlive, ref} from 'vue';
import {installGlobalComponents} from 'virtual:openbear-global-components';
import 'element-plus/dist/index.css';
import 'element-plus/theme-chalk/dark/css-vars.css';
import '/src/style.css';
import '/src/dark-theme.css';
import '/src/mobile-inputs.css';
import '/src/views/settings-ui.css';
import TemplateView from '/src/views/TemplateView.vue';
import {setThemeMode} from '/src/theme.js';
import {editor} from 'monaco-editor';
const visible = ref(true);
window.showTemplates = value => { visible.value = value; };
window.theme = setThemeMode;
window.code = () => editor.getEditors()[0];
const app = createApp({render: () => h(KeepAlive, null, () => visible.value ? h(TemplateView, {desktopSettings: true}) : h('div', '其他分区'))});
installGlobalComponents(app);
app.mount('#app');`;
const html = `<!doctype html><html class="obd obd-preferences obd-win" lang="zh"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body><main id="app" class="settings-ui"></main><script type="module" src="/@id/__x00__virtual:desktop-templates"></script></body></html>`;

test('desktop templates: long document navigation, isolated drafts, save races and KeepAlive guards', {skip: !chromium, timeout: 180000}, async t => {
  const fixture = await startBrowserTestServer(t, {name: 'desktop-templates', entries: ['virtual:desktop-templates'], plugins: [{
    name: 'desktop-templates',
    resolveId: id => id === 'virtual:desktop-templates' ? `\0${id}` : undefined,
    load: id => id === '\0virtual:desktop-templates' ? entry : undefined,
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== '/fixture') return next();
        res.setHeader('content-type', 'text/html');
        res.end(html);
      });
    },
  }]});
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
  browser = await chromium.launch({headless: true, executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
  const page = await browser.newPage({viewport: {width: 1140, height: 742}});
  const errors = [], writes = [], previews = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  // Static HTTP fixtures only: mount the real settings branch, API client,
  // Monaco, Markdown renderer and browser selection/highlight implementation.
  const content = '# 清单\n\n[[ workspaceDir ]]\n\n' + '## Review\n\n核对**记录**。\n\n'.repeat(160);
  const items = [{id: 1, name: '主模板', content, is_active: 1}, {id: 2, name: '检查员', content: 'Agent', is_agent_active: 1}];
  let offline = false, release;
  const saved = new Promise(resolve => { release = resolve; });
  await page.route('**/api/**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (offline) return route.abort();
    if (path === '/api/memory/templates' && req.method() === 'GET') return route.fulfill({json: {ok: true, items, promptParams: {workspaceDir: '/work'}}});
    if (path === '/api/memory/templates/personas') return route.fulfill({json: {items: []}});
    if (path === '/api/memory/preview') {
      previews.push(req.postDataJSON());
      return route.fulfill({json: {ok: true, prompt: '# 清单\n\n/work\n\n' + '## Review\n\n核对**记录**。\n\n'.repeat(160)}});
    }
    writes.push([req.method(), path, req.postDataJSON()]);
    if (req.method() === 'PUT' && path === '/api/memory/templates/1') {
      await saved;
      Object.assign(items[0], req.postDataJSON());
      return route.fulfill({json: {ok: true, id: 1}});
    }
    return route.fulfill({status: 403, json: {error: 'forbidden'}});
  });
  await page.goto(`${fixture.base}/fixture`);
  const button = name => page.getByRole('button', {name, exact: true});
  const guard = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', {cancelable: true})));
  const title = page.getByLabel('模板名称');
  const entries = page.locator('.tpl-entry');
  await entries.first().waitFor();
  assert.equal(await guard(), false);
  assert.equal(previews.length, 0, 'the library does not render the active template on load');
  await page.getByLabel('按用途筛选').selectOption({label: '主控'});
  assert.equal(await entries.count(), 1);
  await entries.first().click();
  await page.locator('.tpl-md').waitFor();
  await page.locator('.tpl-code .monaco-editor').waitFor();
  assert.deepEqual(previews[0], {templateName: '主模板', templateContent: content, params: {workspaceDir: '/work'}});
  const grip = page.getByRole('separator', {name: '调整正文和预览宽度'});
  const {x, y} = await grip.boundingBox();
  await page.mouse.move(x + 5, y + 160);
  await page.mouse.down();
  await page.mouse.move(x + 85, y + 160, {steps: 5});
  await page.mouse.up();
  assert.ok(Math.abs((await grip.boundingBox()).x - x - 80) < 2);
  await grip.dblclick();
  assert.equal((await grip.boundingBox()).x, x);
  await page.keyboard.press('Control+f');
  const find = page.getByLabel('查找内容');
  await find.fill('review');
  await find.press('Shift+Enter');
  await page.locator('.doc-find output').getByText('160 / 160').waitFor();
  await page.waitForFunction(() => window.code().getPosition().lineNumber > 630 && document.querySelector('.tpl-result').scrollTop > 3000);
  await button('区分大小写').click();
  await page.locator('.doc-find output').getByText('无结果').waitFor();
  await page.getByLabel('查找位置').selectOption('output');
  await find.fill('核对记录');
  await find.press('Shift+Enter');
  await page.locator('.doc-find output').getByText('160 / 160').waitFor();
  assert.equal(await page.evaluate(() => CSS.highlights.get('ob-tpl-hit').values().next().value.toString()), '核对记录');
  await find.press('Control+g');
  assert.equal(await page.evaluate(() => CSS.highlights.has('ob-tpl-hit')), false);
  await page.getByLabel('跳到行').fill('315');
  await page.keyboard.press('Enter');
  await button('第 315 行').waitFor();
  await page.getByLabel('按标题跳转').selectOption('5');
  await button('第 5 行').waitFor();
  await title.fill('第一份草稿');
  assert.equal(await guard(), true);
  for (const width of [572, 390, 320]) {
    await page.setViewportSize({width, height: 514});
    await grip.waitFor({state: 'hidden'});
    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => window.theme(theme), theme);
      for (const view of ['预览', '正文']) {
        await button(view).click();
        assert.ok(await page.evaluate(() => [...document.querySelectorAll('.tpl-tools,.tpl-ident,.tpl-card,.tpl-bar,.tpl-foot')]
          .every(el => !el.clientWidth || el.scrollWidth <= el.clientWidth + 1)), `${width} ${theme} ${view}`);
      }
    }
  }
  offline = true;
  await button('保存').click();
  await page.locator('.tpl-editor > [role="alert"]').getByText(/保存失败/).waitFor();
  await page.evaluate(() => window.showTemplates(false));
  await page.getByText('其他分区').waitFor();
  assert.equal(await guard(), true, 'the unload guard outlives the active editor');
  assert.ok(await page.evaluate(() => ['s', 'f', 'g'].every(key => document.body.dispatchEvent(new KeyboardEvent('keydown', {key, ctrlKey: true, cancelable: true, bubbles: true})))));
  offline = false;
  await page.evaluate(() => window.showTemplates(true));
  assert.equal(await title.inputValue(), '第一份草稿');
  await button('模板库').click();
  await button('新建模板').click();
  await title.fill('第二份草稿');
  await button('模板库').click();
  await page.getByLabel('按用途筛选').selectOption({label: '未保存'});
  assert.equal(await entries.count(), 2);
  assert.deepEqual(writes, []);
  await entries.filter({hasText: '第二份草稿'}).click();
  await button('保存').click();
  await page.locator('.tpl-editor > [role="alert"]').getByText(/没有执行此操作的权限/).waitFor();
  await button('放弃新建').click();
  await button('放弃').click();
  await entries.filter({hasText: '第一份草稿'}).click();
  const saving = page.waitForRequest(req => req.method() === 'PUT');
  await title.press('Control+s');
  await saving;
  await title.fill('保存期间继续输入');
  release();
  await page.locator('.tpl-save:enabled').waitFor();
  assert.equal(await title.inputValue(), '保存期间继续输入');
  assert.deepEqual(writes[1], ['PUT', '/api/memory/templates/1', {name: '第一份草稿', content}]);
  assert.equal(await guard(), true);
  await button('还原到上次保存').click();
  await button('还原').click();
  assert.equal(await title.inputValue(), '第一份草稿');
  assert.equal(await guard(), false);
  assert.deepEqual(errors, []);
});
