// Desktop links in Chrome where OpenBear is installed as an app. Chrome moves a page opened
// without an opener into the app window; the desktop has to open as a tab of the current window.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {startBrowserTestServer, waitForBrowserReady} from '../browserTestServer.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require('../testing/playwright.cjs')); } catch {}

const ICON = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mN48eYjAAWFAsa2OaO7AAAAAElFTkSuQmCC', 'base64');
const html = '<html><head><link rel="manifest" href="/__app.webmanifest"></head><body><div id="app"></div><script type="module" src="/@id/__x00__virtual:desktop-tab-test"></script></body></html>';
const manifest = JSON.stringify({id: '/', name: 'OpenBear', start_url: '/__app', scope: '/', display: 'standalone',
  icons: [{src: '/__app.png', sizes: '192x192', type: 'image/png'}, {src: '/__app.png', sizes: '512x512', type: 'image/png'}]});
const entry = `import {createApp, h} from 'vue';
import DesktopLink from '/src/servers/DesktopLink.vue';
import {openDesktop} from '/src/servers/desktopPage.js';
const item = {id: 'srv-win', name: 'Win', node: {caps: {exec: true}, info: {platform: 'windows'}}, live: {caps: {exec: true}}};
createApp({render: () => [
  h(DesktopLink, {item, id: 'link'}, () => '查看桌面'),
  h('button', {id: 'menu', onClick: () => openDesktop(item)}, '菜单'),
  h('a', {id: 'control', href: '/servers?desktop=control', target: '_blank', rel: 'noopener'}, '对照'),
]}).mount('#app');`;
const routes = {'/__app': ['text/html', html], '/__app.webmanifest': ['application/manifest+json', manifest], '/__app.png': ['image/png', ICON], '/servers': ['text/html', '<title>Desktop</title>']};

test('desktop opens as a tab of the current window when OpenBear is installed as an app', {skip: !chromium, timeout: 120000}, async t => {
  const {base, close} = await startBrowserTestServer(t, {name: 'desktop-tab', entries: ['virtual:desktop-tab-test', '/src/servers/DesktopLink.vue'], plugins: [{
    name: 'desktop-tab-test',
    resolveId(id) { if (id === 'virtual:desktop-tab-test') return '\0virtual:desktop-tab-test'; },
    load(id) { if (id === '\0virtual:desktop-tab-test') return entry; },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const route = routes[req.url?.split('?')[0]];
        if (!route) return next();
        res.setHeader('content-type', route[0]);
        res.end(route[1]);
      });
    },
  }]});
  const profile = mkdtempSync(join(tmpdir(), 'openbear-desktop-tab-'));
  // Installing an app needs a profile on disk, not the incognito context the other browser tests use.
  const context = await chromium.launchPersistentContext(profile, {executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox']});
  t.after(async () => { try { await context.close(); } finally { rmSync(profile, {recursive: true, force: true}); await close(); } });
  const page = context.pages()[0] || await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/__app');
  await waitForBrowserReady(page, page.locator('#link'), errors);
  const cdp = await context.newCDPSession(page);
  await cdp.send('PWA.install', {manifestId: base + '/', installUrlOrBundleUrl: base + '/__app'});
  // What installing from Chrome's menu gives: the app opens in a window of its own.
  await cdp.send('PWA.changeAppUserSettings', {manifestId: base + '/', displayMode: 'standalone'});
  for (const other of context.pages()) if (other !== page) await other.close();

  const windowOf = async target => {
    const session = await context.newCDPSession(target);
    try { return (await session.send('Browser.getWindowForTarget')).windowId; } finally { await session.detach(); }
  };
  const own = await windowOf(page);
  async function open(selector, options = {}) {
    const [opened] = await Promise.all([context.waitForEvent('page', {timeout: 10000}), page.click(selector, options)]);
    await opened.waitForURL('**/servers?desktop=*');
    try { return {url: new URL(opened.url()).search, sameWindow: await windowOf(opened) === own}; } finally { await opened.close(); }
  }
  // The control link proves the capture happens in this browser at all.
  assert.deepEqual(await open('#control'), {url: '?desktop=control', sameWindow: false});
  assert.deepEqual(await open('#link'), {url: '?desktop=srv-win', sameWindow: true});
  assert.deepEqual(await open('#link', {button: 'middle'}), {url: '?desktop=srv-win', sameWindow: true});
  assert.deepEqual(await open('#menu'), {url: '?desktop=srv-win', sameWindow: true});
  assert.deepEqual(errors, []);
});
