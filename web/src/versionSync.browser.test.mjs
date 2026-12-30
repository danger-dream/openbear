import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {startBrowserTestServer} from './browserTestServer.mjs';
import {createToolFileBackend, uuid} from './toolFileOpenFixture.mjs';
const {chromium} = createRequire(import.meta.url)('./testing/playwright.cjs');

test('a missed version push still prompts a visible editor without reloading its draft', {skip: !chromium, timeout: 90000}, async t => {
  const initial = '1111111111111111', updated = '2222222222222222';
  const server = await startBrowserTestServer(t, {
    name: 'version-sync', entries: ['/src/main.js', '/src/App.vue'],
    plugins: [{name: 'test-build-id', config: () => ({define: {__OPENBEAR_BUILD_ID__: JSON.stringify(initial)}})}],
  });
  t.after(() => server.close());
  const browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
  t.after(() => browser.close());
  const page = await browser.newPage(), backend = createToolFileBackend();
  let marker = initial, checks = 0, documents = 0;
  page.on('request', request => { if (request.resourceType() === 'document') documents++; });
  await page.addInitScript(() => localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed'));
  await page.route('**/assets/build-id.txt', route => route.fulfill({body: marker}));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/system/version') {
      checks++;
      return route.fulfill({json: {ok: true, phase: 'idle', frontend: {buildId: marker}}});
    }
    return route.fulfill(backend.handle({path}));
  });
  await page.routeWebSocket('**/api/**', backend.socket);
  await page.goto(`${server.base}/chat?id=${uuid}`);
  const editor = page.locator('.composer-box [contenteditable=true]').first();
  await editor.fill('还没发送的草稿');
  await page.waitForFunction(async () => {
    const {referenceCatalog} = await import('/src/references/catalog.js');
    return referenceCatalog.connected && referenceCatalog.ready;
  });
  const nextProbe = () => page.waitForResponse('**/assets/build-id.txt', {timeout: 9000});
  await nextProbe();
  const before = checks;
  marker = updated;
  const keep = page.getByRole('button', {name: '保留当前编辑', exact: true});
  await keep.click({timeout: 8500});
  await nextProbe();
  await keep.waitFor({state: 'hidden'});
  assert.equal(checks, before + 1, 'only a new build needs a full snapshot');
  assert.equal(documents, 1);
  assert.equal(await editor.innerText(), '还没发送的草稿');
  const banner = page.getByTestId('frontend-refresh-required');
  assert.ok(await banner.isVisible());

  await page.addStyleTag({path: fileURLToPath(new URL('../desktop/ui/frame.css', import.meta.url))});
  await page.evaluate(() => document.documentElement.classList.add('obd', 'obd-pc', 'obd-win', 'obd-native'));
  const [bar, controls] = await banner.evaluate(el => ['--obd-bar', '--obd-controls'].map(key => parseFloat(getComputedStyle(el).getPropertyValue(key))));
  const reload = await banner.locator('button').boundingBox();
  assert.equal((await banner.boundingBox()).height, bar);
  assert.ok(Math.abs(reload.y + reload.height / 2 - bar / 2) <= 1);
  assert.ok(reload.x + reload.width <= page.viewportSize().width - controls);
  const header = page.locator('.console-header').first();
  assert.ok((await header.boundingBox()).y >= bar);
  assert.ok(await header.evaluate(el => parseFloat(getComputedStyle(el).paddingRight)) < controls);
});
