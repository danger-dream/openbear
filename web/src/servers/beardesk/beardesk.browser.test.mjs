import test from 'node:test';
import { makeSyntheticEnvScript } from '../testing/desktopStream.mjs';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startBrowserTestServer, waitForBrowserReady } from '../../browserTestServer.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('../../testing/playwright.cjs')); } catch {}

const SHOTS_DIR = process.env.OPENBEAR_BEARDESK_SHOTS || '';

const TEST_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>BearDesk Browser Review</title>
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/@id/__x00__virtual:beardesk-review"></script>
</body>
</html>`;

const TEST_ENTRY = `
import { createApp, h, ref } from 'vue';
import ElementPlus from 'element-plus';
import * as Icons from '@element-plus/icons-vue';
import 'element-plus/dist/index.css';
import '/src/theme-tokens.css';
import { setThemeMode } from '/src/theme.js';
import '/src/style.css';
import '/src/instances/instances.css';
import '/src/servers/servers.css';
import BearDesk from '/src/servers/beardesk/BearDesk.vue';

const cfg = window.__bdCfg || {};
if (cfg.client) {
  window.__sizes = [];
  window.obdDesktop = {reportSize: (...size) => window.__sizes.push(size)};
}
setThemeMode(cfg.dark ? 'dark' : 'light');

const events = (window.__bdEvents = []);
const root = {
  setup() {
    const props = ref({
      serverId: cfg.serverId || 'demo-srv',
      name: cfg.name || '设计工作站',
      platform: cfg.platform || 'windows',
      files: cfg.files !== false,
    });
    return () => h(BearDesk, {
      ...props.value,
      onLegacy: () => events.push('legacy'),
      onBack: () => events.push('back'),
    });
  },
};

const app = createApp(root);
app.use(ElementPlus);
for (const [k, v] of Object.entries(Icons)) app.component(k, v);
app.mount('#app');
`;

async function openScenario(browser, base, { width, height, dark = false, touch = false, cfg = {}, env = {} }) {
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme: dark ? 'dark' : 'light',
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  await page.addInitScript(([c]) => { window.__bdCfg = c; }, [{ ...cfg, dark }]);
  await page.addInitScript(makeSyntheticEnvScript(env));

  await page.route('**/api/servers/**/files**', async route => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path') || '/';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        path,
        truncated: false,
        entries: [
          { name: 'Documents', dir: true, type: 'dir', size: 0, mtime: 1765800000, mode: '0755' },
          { name: 'release-notes.md', dir: false, type: 'file', size: 4320, mtime: 1765840000, mode: '0644' },
          { name: 'design-spec.pdf', dir: false, type: 'file', size: 284910, mtime: 1765850000, mode: '0644' },
          { name: 'screenshot.png', dir: false, type: 'file', size: 91200, mtime: 1765860000, mode: '0644' },
        ],
      }),
    });
  });

  await page.goto(base + '/__bd_test');
  await waitForBrowserReady(page, page.locator('.bd-root'), errors);
  return { context, page, errors };
}

test('BearDesk desktop & mobile (390px), light & dark, files, shortcuts, portrait fill-height, and explicit legacy error', { skip: !chromium && 'playwright-core not installed' }, async t => {
  const server = await startBrowserTestServer(t, {
    name: 'beardesk-review',
    entries: ['virtual:beardesk-review', '/src/servers/beardesk/BearDesk.vue', '/src/servers/beardesk/DeskFiles.vue'],
    plugins: [{
      name: 'beardesk-review-entry',
      resolveId(id) { if (id === 'virtual:beardesk-review') return '\0virtual:beardesk-review'; },
      load(id) { if (id === '\0virtual:beardesk-review') return TEST_ENTRY; },
      configureServer(s) {
        s.middlewares.use((req, res, next) => {
          if (req.url?.split('?')[0] === '/__bd_test') {
            res.setHeader('content-type', 'text/html');
            res.end(TEST_HTML);
          } else next();
        });
      },
    }],
  });

  const browser = await chromium.launch({
    executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox'],
  });
  t.after(async () => {
    try { await browser.close(); } finally { await server.close(); }
  });
  if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true });
  const shot = async (page, name) => {
    if (!SHOTS_DIR) return;
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${SHOTS_DIR}/${name}.png` });
  };
  const assertNoHorizontalOverflow = async page => {
    const ok = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.equal(ok, true, 'page should have no horizontal overflow');
  };

  {
    const {page, context} = await openScenario(browser, server.base, {
      width: 1400, height: 900, cfg: {client: true, serverId: 'office'},
      env: {viewport: true, monitorWidth: 2560, monitorHeight: 1440},
    });
    await page.waitForFunction(() => window.__sizes.length && window.__bdSentHost.some(m => m.t === 'config'));
    assert.deepEqual(await page.evaluate(() => window.__sizes.at(-1).slice(0, 3)), ['native', 2560, 1440]);
    await page.setViewportSize({width: 950, height: 700});
    await page.waitForTimeout(650);
    assert.ok(await page.evaluate(() => window.__bdSentHost.every(m => !m.viewportWidth && !m.viewportHeight)));
    await page.locator('.bd-header .bd-scale select').selectOption('0.75');
    await page.reload();
    await page.waitForFunction(() => document.querySelector('.bd-header .bd-scale select')?.value === '0.75');
    assert.equal(await page.evaluate(() => localStorage.getItem('openbear.beardesk.desktop')), null);
    await page.evaluate(() => localStorage.setItem('openbear.obd.display.native.office', JSON.stringify({monitor: 7, height: 720})));
    await page.reload();
    await page.waitForFunction(() => window.__sizes.length && window.__bdSentHost.some(m => m.t === 'config'));
    const first = await page.evaluate(() => window.__bdSentHost.find(m => m.t === 'config'));
    assert.deepEqual([first.monitor, first.height, first.viewportWidth], [0, 720, undefined]);
    await context.close();
  }

  // Profiles share an origin, not their controls. Hidden tabs send pause
  // before their first config and catch up with a keyframe on resume.
  {
    const { page, context, errors } = await openScenario(browser, server.base, { width: 390, height: 844, env: { viewport: true } });
    const config = () => page.evaluate(() => window.__bdSentHost.find(m => m.t === 'config'));
    const ready = () => page.waitForFunction(() => window.__bdSentHost.some(m => m.t === 'config'));
    await ready();
    assert.ok((await config()).viewportWidth);
    await page.getByRole('button', { name: '直点', exact: true }).click();
    await page.getByRole('button', { name: '画面设置' }).click();
    await page.getByRole('combobox', { name: '画质与码率' }).selectOption('9000');
    await page.getByRole('combobox', { name: '视频分辨率上限' }).selectOption('720');
    await page.getByRole('button', { name: '45', exact: true }).click();
    await page.getByRole('button', { name: '远程分辨率跟随窗口' }).click();
    await page.reload();
    await ready();
    const phone = await config();
    assert.deepEqual([phone.kbps, phone.fps, phone.height, phone.viewportWidth], [9000, 45, 720, undefined]);
    await page.getByRole('button', { name: '触控板', exact: true }).waitFor();
    await page.setViewportSize({ width: 1480, height: 1000 });
    await page.evaluate(() => localStorage.setItem('openbear.beardesk.desktop', JSON.stringify({ kbps: 9999, fps: '60', followWindow: 'no', height: -1 })));
    await page.addInitScript(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
    await page.reload();
    await ready();
    const desktop = await config();
    assert.deepEqual([desktop.kbps, desktop.fps, desktop.height], [4500, 30, 1080]);
    const sent = await page.evaluate(() => window.__bdSentHost.map(m => m.t));
    assert.ok(sent.indexOf('pause') >= 0 && sent.indexOf('pause') < sent.indexOf('config'));
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => window.__bdSentHost.some(m => m.t === 'pause' && !m.paused) && window.__bdSentHost.some(m => m.t === 'idr'));
    assert.deepEqual(errors, []);
    await context.close();
  }

  for (const [width, height, touch, dark] of [[1718, 1270, false, false], [390, 844, true, true]]) {
    const { context, page, errors } = await openScenario(browser, server.base, {
      width, height, touch, dark, env: { viewport: true },
    });
    const expectConfig = async (kbps, fps, cap) => {
      await page.waitForFunction(([k, f, h]) => {
        const c = window.__bdSentHost.filter(m => m.t === 'config').at(-1);
        return c?.viewportWidth && c.kbps === k && c.fps === f && c.height === h;
      }, [kbps, fps, cap], { timeout: 4000 });
    };
    await expectConfig(4500, 30, touch ? 1080 : 1440);
    await page.getByRole('button', { name: '画面设置' }).click();
    const cap = page.getByRole('combobox', { name: '视频分辨率上限' });
    const quality = page.getByRole('combobox', { name: '画质与码率' });
    await quality.selectOption('2000');
    await expectConfig(2000, 30, 1080);
    await quality.selectOption('9000');
    await expectConfig(9000, 30, 1440);
    await quality.selectOption('16000');
    await expectConfig(16000, 30, 2160);
    await page.getByRole('button', { name: '60', exact: true }).click();
    await expectConfig(16000, 60, 2160);
    await assertNoHorizontalOverflow(page);
    await shot(page, `quality-${width}`);
    await cap.selectOption('720');
    await expectConfig(16000, 60, 720);
    await quality.selectOption('4500');
    await expectConfig(4500, 60, 720);
    await cap.selectOption('0');
    await expectConfig(4500, 60, touch ? 1080 : 1440);
    await page.getByRole('button', { name: '30', exact: true }).click();
    await page.getByRole('button', { name: '关闭面板' }).click();
    await page.locator('.bd-footer button').first().click();
    await page.getByText('4.5 Mbps · 30 fps', { exact: true }).waitFor({ timeout: 3000 });
    await shot(page, `quality-status-${width}`);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 1. Desktop 1440x900 light: default control + shortcuts sheet (macOS target)
  {
    const { context, page, errors } = await openScenario(browser, server.base, {
      width: 1440, height: 900, dark: false,
      cfg: { serverId: 'mac-mini', name: '公司-Mac mini', platform: 'darwin', files: true },
      env: { mode: 'ok', control: true, platform: 'darwin', name: '公司-Mac mini' },
    });
    await page.waitForSelector('.bd-surface:not([hidden])');
    await page.waitForSelector('.bd-control-btn[aria-pressed="true"]');
    await assertNoHorizontalOverflow(page);
    await shot(page, 'desktop-light-control');

    await page.locator('button[aria-label="快捷键"]').click();
    await page.waitForSelector('.bd-shortcut-item');
    const shortcutTexts = await page.locator('.bd-shortcut-item').allInnerTexts();
    assert.ok(shortcutTexts.some(x => x.includes('复制')));
    assert.ok(shortcutTexts.some(x => x.includes('重做')));
    assert.ok(shortcutTexts.every(x => !/安全注意|锁屏|接回|同屏/.test(x)));
    await shot(page, 'desktop-light-shortcuts');
    await page.locator('button[aria-label="关闭面板"]').click();

    assert.deepEqual(errors, []);
    await context.close();
  }

  // 2. Desktop 1440x900 dark: DeskFiles drawer + ordinary input never hijacked
  {
    const { context, page, errors } = await openScenario(browser, server.base, {
      width: 1440, height: 900, dark: true,
      cfg: { serverId: 'work-win', name: '公司-工作Windows', platform: 'windows', files: true },
      env: { mode: 'ok', control: true, platform: 'windows', name: '公司-工作Windows' },
    });
    await page.waitForSelector('.bd-surface:not([hidden])');
    await page.waitForSelector('.bd-control-btn[aria-pressed="true"]');
    await shot(page, 'desktop-dark-control');
    await page.locator('button[aria-label="文件"]').click();
    await page.waitForSelector('.bdf-drawer .fb-name');
    await assertNoHorizontalOverflow(page);
    // Typing in FileBrowser path input must not send remote keystrokes
    const sentBefore = await page.evaluate(() => window.__bdSentHost.length);
    const pathInput = page.locator('.bdf-drawer .fb-path');
    await pathInput.click();
    await page.keyboard.press('Control+KeyA');
    await page.keyboard.type('/srv');
    const sentAfter = await page.evaluate(() => window.__bdSentHost.filter(m => m.t === 'key').length);
    assert.equal(sentAfter, 0, 'file browser path input must not be intercepted as remote keys');
    assert.ok(sentBefore >= 0);
    await shot(page, 'desktop-dark-files');
    assert.deepEqual(errors, []);
    await context.close();
  }

  for (const [width, height, dark] of [[1260, 800, false], [390, 844, true], [320, 680, false]]) {
    const touch = width < 760;
    const {context, page, errors} = await openScenario(browser, server.base, {
      width, height, touch, dark, cfg: {serverId:'mac-guide', platform:'darwin', files:true, name:'Mac mini'},
      env:{mode:'ok', control:true, platform:'darwin', name:'Mac mini'},
    });
    page.setDefaultTimeout(8000);
    const reads = [];
    let granted = false, opened = 0;
    await page.route('**/api/servers/mac-guide/files**', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname.endsWith('/access-guide')) {
        assert.equal(req.method(), 'POST');
        assert.deepEqual(req.postDataJSON(), {});
        opened++;
        return route.fulfill(opened === 1 ? {status:409, json:{error:'desktop_session_locked'}} : {json:{ok:true,opened:true}});
      }
      const path = url.searchParams.get('path');
      reads.push(path);
      if (path.endsWith('/Downloads') && !granted) return route.fulfill({status:403, json:{error:'permission_denied'}});
      const names = path === '/Users' ? ['guest'] : path.endsWith('/Downloads') ? ['Projects'] : ['Desktop', 'Documents', 'Downloads', 'Library'];
      return route.fulfill({json:{ok:true, path, entries:names.map(name=>({name,type:'dir',dir:true,mode:'0755',mtime:1765800000}))}});
    });
    await page.waitForSelector('.bd-control-btn[aria-pressed="true"]');
    const files = touch ? page.locator('.bd-touchbar button', {hasText:'文件'}) : page.locator('button[aria-label="文件"]');
    await files.click();
    const folder = name => page.locator('.fb-row').filter({hasText:name});
    await folder('guest').click(); await folder('Downloads').click();
    const guide = page.getByRole('button',{name:'打开设置并定位节点'});
    await guide.waitFor(); assert.equal(opened,0);
    await shot(page, `access-${width}`);
    assert.ok(await page.locator('.fb-access').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await guide.click(); await page.getByText(/远端 Mac 已锁屏/).waitFor();
    await guide.click(); await page.locator('.bdf-layer').waitFor({state:'hidden'});
    const retry = page.getByRole('button', {name:'重试打开 /Users/guest/Downloads'});
    await retry.waitFor();
    assert.equal(await page.locator('.bdf-backdrop').isVisible(), false);
    assert.ok(await page.evaluate(() => !document.elementFromPoint(innerWidth / 2, innerHeight / 2).closest('.bdf-layer')));
    await shot(page, `resume-${width}`);
    assert.ok(await retry.evaluate(el => document.elementFromPoint(el.getBoundingClientRect().x + 15, el.getBoundingClientRect().y + 15)?.closest('button') === el));
    if (!touch) {
      await page.mouse.move(360, 350); await page.mouse.down();
      await page.mouse.move(730, 425, {steps:5}); await page.mouse.up();
      await page.waitForFunction(() => window.__bdSentHost.some(m => m.t === 'button' && !m.down));
      assert.deepEqual(await page.evaluate(() => window.__bdSentHost.filter(m => m.t === 'button').map(m => m.down)), [true, false]);
    }
    granted=true; await retry.click(); await folder('Projects').waitFor();
    await page.locator('.bdf-close').click(); await files.click(); await folder('Projects').waitFor();
    assert.deepEqual(reads, ['/Users','/Users/guest','/Users/guest/Downloads','/Users/guest/Downloads','/Users/guest/Downloads']);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 3. Desktop error state: explicit legacy protocol button without silent switch
  {
    const { context, page, errors } = await openScenario(browser, server.base, {
      width: 1440, height: 900, dark: false,
      cfg: { serverId: 'win-err', name: '开发 Windows', platform: 'windows', files: true },
      env: { mode: 'error', platform: 'windows', name: '开发 Windows', errorMsg: '原生桌面助手尚未在目标机启动', errorCode: 'not_ready' },
    });
    await page.waitForSelector('.bd-secondary');
    assert.deepEqual(await page.evaluate(() => window.__bdEvents), []);
    await shot(page, 'desktop-error-legacy');
    await page.locator('.bd-secondary').click();
    await page.locator('.bd-ghost').click();
    assert.deepEqual(await page.evaluate(() => window.__bdEvents), ['legacy', 'back']);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 4. Mobile 390x844 light: portrait quick fill-height + zero horizontal overflow
  {
    const { context, page, errors } = await openScenario(browser, server.base, {
      width: 390, height: 844, dark: false, touch: true,
      cfg: { serverId: 'work-win', name: '公司-工作Windows', platform: 'windows', files: true },
      env: { mode: 'ok', control: true, platform: 'windows', name: '公司-工作Windows' },
    });
    await page.waitForSelector('.bd-control-btn[aria-pressed="true"]');
    await page.waitForSelector('.bd-portrait-btn');
    await assertNoHorizontalOverflow(page);
    await shot(page, 'phone-light-portrait');

    // Click portrait fill-height button -> surface expands to height and tip disappears
    await page.locator('.bd-portrait-btn').click();
    await page.waitForFunction(() => !document.querySelector('.bd-portrait-btn'));
    const scaleLabel = await page.locator('.bd-phone-zoom .bd-scale span').textContent();
    assert.equal(scaleLabel, '铺高');
    await assertNoHorizontalOverflow(page);
    await shot(page, 'phone-light-filled');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // A new node advertises resizing; older nodes above keep their local fit controls.
  {
    const { context, page, errors } = await openScenario(browser, server.base, {
      width: 390, height: 844, touch: true, env: { viewport: true, frameWidth: 1440 },
    });
    const resized = () => page.evaluate(() => window.__bdSentHost.filter(m => m.t === 'config' && m.viewportWidth));
    await page.waitForFunction(() => window.__bdSentHost.some(m => m.viewportWidth && m.viewportHeight > m.viewportWidth));
    await page.waitForSelector('.bd-surface:not([hidden])');
    assert.equal(await page.locator('.bd-phone-zoom .bd-scale span').textContent(), '随窗');
    const wholeDesktop = () => page.locator('.bd-stage').evaluate(node => {
      const stage = node.getBoundingClientRect();
      const image = node.querySelector('.bd-surface').getBoundingClientRect();
      const tip = node.querySelector('.bd-portrait-tip')?.getBoundingClientRect();
      return image.width > 0 && image.height > 0 && image.left >= stage.left && image.top >= stage.top &&
        image.right <= stage.right && image.bottom <= stage.bottom && (!tip || tip.top >= image.bottom);
    });
    assert.ok(await wholeDesktop());
    await shot(page, 'phone-follow');
    const cursor = page.locator('.bd-cursor');
    await page.touchscreen.tap(150, 347);
    assert.equal(await cursor.isVisible(), false);
    const tipBox = await page.locator('.bd-portrait-btn').boundingBox();
    const mode = page.locator('.bd-touchbar button').nth(1);
    await mode.tap();
    assert.equal(await cursor.isVisible(), true);
    assert.equal(await page.locator('.bd-portrait-btn').count(), 0);
    const cdp = await context.newCDPSession(page);
    const touch = async (type, ...points) => {
      await cdp.send('Input.dispatchTouchEvent', {type, touchPoints: points.map(([x, y], id) => ({id, x, y}))});
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await page.evaluate(() => { window.__bdSentHost = []; });
    const y = tipBox.y + tipBox.height / 2;
    await touch('touchStart', [194, y]);
    await touch('touchMove', [228, y]);
    await touch('touchEnd');
    await page.waitForFunction(() => window.__bdSentHost.some(m => m.t === 'move' && m.x > 0.5));
    await touch('touchStart', [121, 97], [201, 97]);
    await touch('touchMove', [121, 66], [201, 66]);
    await touch('touchEnd');
    await page.waitForFunction(() => window.__bdSentHost.some(m => m.t === 'wheel' && m.dy > 0));
    await page.touchscreen.tap(95, 661);
    await touch('touchStart', [95, 661]);
    await touch('touchMove', [119, 640]);
    await touch('touchEnd');
    await page.waitForFunction(() => window.__bdSentHost.filter(m => m.t === 'button').length >= 4);
    assert.deepEqual(await page.evaluate(() => window.__bdSentHost.filter(m => m.t === 'button').map(m => m.down)), [true, false, true, false]);
    await shot(page, 'phone-pad');
    await mode.tap();
    assert.equal(await cursor.isVisible(), false);
    const before = (await resized()).length;
    await page.setViewportSize({ width: 680, height: 390 });
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForFunction(() => window.__bdSentHost.some(m => m.viewportWidth > m.viewportHeight));
    assert.equal((await resized()).length, before + 1);
    assert.ok(await wholeDesktop());
    const handle = page.getByRole('button', { name: '显示工具栏' });
    assert.equal(await handle.isVisible(), true);
    const stage = page.locator('.bd-stage');
    const start = await stage.boundingBox();
    assert.equal(start.height, 390);
    const target = (await resized()).at(-1);
    assert.deepEqual([target.viewportWidth, target.viewportHeight], [796, 400]);
    assert.equal(await page.locator('.bd-header').isVisible(), false);
    await shot(page, 'landscape-hidden');
    await handle.tap();
    assert.equal(await page.locator('.bd-header').isVisible(), true);
    assert.deepEqual(await stage.boundingBox(), start);
    await shot(page, 'landscape-overlay');
    const sentCount = await page.evaluate(() => window.__bdSentHost.filter(m => m.t === 'button').length);
    await page.touchscreen.tap(480, 160);
    await handle.waitFor();
    assert.equal(await page.evaluate(() => window.__bdSentHost.filter(m => m.t === 'button').length), sentCount);
    assert.deepEqual(await stage.boundingBox(), start);
    await handle.tap();
    await mode.tap();
    await page.getByRole('button', { name: '收起工具栏' }).tap();
    await handle.waitFor();
    const moveCount = () => page.evaluate(() => window.__bdSentHost.filter(m => m.t === 'move').length);
    const beforeDrag = await moveCount();
    await touch('touchStart', [51, 106]);
    await touch('touchMove', [83, 110]);
    await touch('touchEnd');
    await touch('touchStart', [786, 120]);
    await touch('touchMove', [760, 120]);
    await touch('touchEnd');
    assert.ok((await moveCount()) >= beforeDrag + 2);
    await handle.tap();
    await page.getByRole('button', { name: '键盘', exact: true }).tap();
    await page.locator('.bd-modifiers').waitFor();
    assert.equal(await page.locator('.bd-header').isVisible(), false);
    await handle.tap();
    await page.locator('.bd-modifiers').waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1718, height: 1270 });
    await page.waitForFunction(() => window.__bdSentHost.some(m => m.viewportWidth === 1718));
    assert.ok(await wholeDesktop());
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '仅看', exact: true }).click();
    await page.waitForFunction(() => window.__bdSentHost.filter(m => m.t === 'config').at(-1)?.control === false);
    assert.equal(await page.evaluate(() => window.__bdSentHost.filter(m => m.t === 'config').at(-1).viewportWidth), undefined);
    await page.locator('.bd-control-btn').click();
    await page.waitForFunction(() => window.__bdSentHost.filter(m => m.t === 'config').at(-1)?.viewportWidth);
    await page.getByRole('button', { name: '画面设置' }).click();
    await page.getByRole('button', { name: '远程分辨率跟随窗口' }).click();
    await page.waitForFunction(() => !window.__bdSentHost.filter(m => m.t === 'config').at(-1)?.viewportWidth);
    assert.equal(await page.locator('.bd-phone-zoom .bd-scale span').textContent(), '适应');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 5. Mobile 390x844 dark: DeskFiles bottom sheet
  {
    const { context, page, errors } = await openScenario(browser, server.base, {
      width: 390, height: 844, dark: true, touch: true,
      cfg: { serverId: 'work-win', name: '公司-工作Windows', platform: 'windows', files: true },
      env: { mode: 'ok', control: true, platform: 'windows', name: '公司-工作Windows' },
    });
    await page.waitForSelector('.bd-control-btn[aria-pressed="true"]');
    await page.locator('.bd-touchbar button', { hasText: '文件' }).click();
    await page.waitForSelector('.bdf-drawer .fb-name');
    await assertNoHorizontalOverflow(page);
    await shot(page, 'phone-dark-files');
    assert.deepEqual(errors, []);
    await context.close();
  }
});
