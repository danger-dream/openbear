import test from 'node:test';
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

// Inject a synthetic WebCodecs VideoDecoder that renders an ordinary synthetic desktop canvas frame
// (no real host, no credentials) plus a same-origin WebSocket mock implementing the BearDesk ticket handshake.
function makeSyntheticEnvScript({ mode = 'ok', control = true, viewport = false, frameWidth = 1920, platform = 'windows', name = '设计工作站', errorMsg = '目标机器未开启原生桌面', errorCode = 'not_ready' }) {
  return `
  (() => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const ticket = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_';
    const nonce = 'synthetic-review-nonce';

    async function makePeerCrypto(dir) {
      const key = await crypto.subtle.importKey('raw', enc.encode(ticket), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const bits = await crypto.subtle.sign('HMAC', key, enc.encode('BearDesk/1/' + dir + '/' + nonce));
      const encrypt = dir === 'out';
      const aes = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, [encrypt ? 'encrypt' : 'decrypt']);
      let seq = 0n;
      return async data => {
        const iv = new Uint8Array(12);
        new DataView(iv.buffer).setBigUint64(4, ++seq);
        if (!encrypt) return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aes, data.subarray(12)));
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, data);
        const out = new Uint8Array(12 + ct.byteLength);
        out.set(iv); out.set(new Uint8Array(ct), 12);
        return out;
      };
    }

    function paintSyntheticDesktop(w, h, tick) {
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const g = cv.getContext('2d');
      const grad = g.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, '#163547');
      grad.addColorStop(0.55, '#27596f');
      grad.addColorStop(1, '#3b7f82');
      g.fillStyle = grad;
      g.fillRect(0, 0, w, h);

      // Top status bar
      g.fillStyle = 'rgba(245, 249, 250, 0.92)';
      g.fillRect(0, 0, w, 44);
      g.fillStyle = '#182b33';
      g.font = '600 20px sans-serif';
      g.fillText(${JSON.stringify(name)} + ' · 合成普通桌面', 28, 29);
      g.fillStyle = '#117f70';
      g.fillText('已授权 · 帧 #' + tick, w - 210, 29);

      // Synthetic document card
      g.fillStyle = '#fffdf8';
      g.beginPath();
      g.roundRect(140, 120, 860, 560, 18);
      g.fill();
      g.fillStyle = '#ece9e1';
      g.fillRect(140, 120, 860, 56);
      g.fillStyle = '#ef7b6c'; g.beginPath(); g.arc(178, 148, 9, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#f0ba47'; g.beginPath(); g.arc(208, 148, 9, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#62ba78'; g.beginPath(); g.arc(238, 148, 9, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#243033';
      g.font = '600 36px sans-serif';
      g.fillText('BearDesk 独立页合成桌面', 190, 246);
      g.fillStyle = '#5c6b6a';
      g.font = '24px sans-serif';
      g.fillText('仅用于离线浏览器交互与视觉验收，不连接真机', 190, 296);

      // Animated motion indicator bar
      const barX = 190 + ((tick * 36) % 520);
      g.fillStyle = '#e5f2ee';
      g.fillRect(190, 345, 720, 54);
      g.fillStyle = '#117f70';
      g.fillRect(barX, 345, 200, 54);
      g.fillStyle = '#ffffff';
      g.font = '600 22px monospace';
      g.fillText('60Hz SYNC', barX + 36, 380);

      // Right info panel
      g.fillStyle = 'rgba(255,255,255,0.14)';
      g.beginPath();
      g.roundRect(1080, 120, 680, 560, 18);
      g.fill();
      g.fillStyle = '#edf7f5';
      g.font = '600 28px sans-serif';
      g.fillText('双向快捷键与文件面板已就绪', 1126, 194);
      g.font = '22px sans-serif';
      g.fillStyle = 'rgba(237,247,245,0.86)';
      g.fillText('• 默认按授权直接进入控制', 1126, 256);
      g.fillText('• 支持文件上传 / 拖拽上传 / 下载', 1126, 304);
      g.fillText('• Win / Mac 复制粘贴撤销重做自动映射', 1126, 352);
      g.fillText('• 竖屏可一键铺满高度', 1126, 400);

      // Dock bar
      g.fillStyle = 'rgba(255,255,255,0.22)';
      g.beginPath();
      g.roundRect(620, h - 110, 680, 82, 24);
      g.fill();
      const colors = ['#55b7f5', '#2ec97f', '#f4b942', '#eb6a5a', '#7c8ef5', '#344756'];
      colors.forEach((c, i) => {
        g.fillStyle = c;
        g.beginPath();
        g.roundRect(664 + i * 102, h - 94, 54, 54, 14);
        g.fill();
      });
      return cv;
    }

    let frameTick = 0;
    window.EncodedVideoChunk = class SyntheticChunk {
      constructor(init) { Object.assign(this, init); }
    };
    window.VideoDecoder = class SyntheticDecoder {
      constructor({ output }) {
        this._output = output;
        this.state = 'unconfigured';
        this.decodeQueueSize = 0;
      }
      configure() { this.state = 'configured'; }
      decode(chunk) {
        const tick = ++frameTick;
        queueMicrotask(() => {
          if (this.state === 'closed') return;
          const img = paintSyntheticDesktop(${frameWidth}, 1080, tick);
          this._output(new VideoFrame(img, { timestamp: chunk.timestamp }));
        });
      }
      close() { this.state = 'closed'; }
    };

    const RealWS = window.WebSocket;
    window.__bdSentHost = [];
    window.WebSocket = class MockNativeWS {
      constructor(url) {
        if (!String(url).includes('/desktop/native')) return new RealWS(url);
        this.url = url;
        this.readyState = 1;
        this.binaryType = '';
        this._closed = false;
        this._listeners = new Map();
        queueMicrotask(() => this.onopen?.());
      }
      addEventListener(t, fn) {
        const list = this._listeners.get(t) || [];
        list.push(fn); this._listeners.set(t, list);
      }
      close() {
        if (this._closed) return;
        this._closed = true;
        this.readyState = 3;
        clearInterval(this._timer);
      }
      async send(data) {
        if (typeof data === 'string') {
          const msg = JSON.parse(data);
          if (msg.t === 'open') {
            if (${JSON.stringify(mode)} === 'error') {
              queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'error', message: ${JSON.stringify(errorMsg)}, code: ${JSON.stringify(errorCode)} }) }));
              return;
            }
            this._seal = await makePeerCrypto('out');
            this._open = await makePeerCrypto('in');
            this.onmessage?.({ data: JSON.stringify({ t: 'hello', ticket, nonce, rtc: false }) });
          }
          return;
        }
        if (!this._open || this._closed) return;
        const plain = dec.decode(await this._open(new Uint8Array(data)));
        if (plain === 'start') {
          const sendJson = async obj => {
            if (this._closed) return;
            const raw = enc.encode(JSON.stringify(obj));
            const pkt = new Uint8Array(1 + raw.length);
            pkt[0] = 3; pkt.set(raw, 1);
            this.onmessage?.({ data: (await this._seal(pkt)).buffer });
          };
          const sendFrame = async () => {
            if (this._closed) return;
            const idr = new Uint8Array([0,0,0,1,0x67,0x42,0xe0,0x1f,0,0,0,1,0x68,0xce,0x38,0x80,0,0,0,1,0x65,0x88]);
            const pkt = new Uint8Array(1 + idr.length);
            pkt[0] = 1; pkt.set(idr, 1);
            this.onmessage?.({ data: (await this._seal(pkt)).buffer });
          };
          await sendJson({ t: 'policy', name: ${JSON.stringify(name)}, platform: ${JSON.stringify(platform)}, control: ${Boolean(control)} });
          await sendJson({
            t: 'display',
            monitors: [{ name: '主显示器', width: 1920, height: 1080 }, { name: '扩展屏', width: 2560, height: 1440 }],
            monitor: 0, width: ${frameWidth}, height: 1080, viewport: ${Boolean(viewport)}, encoder: 'Synthetic-H264', audio: true, control: ${Boolean(control)},
          });
          await sendJson({ t: 'stats', rtt: 4, kbps: 4200, fps: 30, targetKbps: 4500, targetFps: 30, dropped: 0 });
          await sendFrame();
          this._timer = setInterval(() => { void sendFrame(); }, 120);
        } else {
          try { window.__bdSentHost.push(JSON.parse(plain)); } catch {}
        }
      }
    };
  })();
  `;
}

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
