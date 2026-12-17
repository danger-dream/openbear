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
function makeSyntheticEnvScript({ mode = 'ok', control = true, platform = 'windows', name = '设计工作站', errorMsg = '目标机器未开启原生桌面', errorCode = 'not_ready' }) {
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
          const img = paintSyntheticDesktop(1920, 1080, tick);
          img.displayWidth = 1920;
          img.displayHeight = 1080;
          img.timestamp = chunk.timestamp;
          img.close = () => {};
          this._output(img);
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
            monitor: 0, width: 1920, height: 1080, encoder: 'Synthetic-H264', audio: true, control: ${Boolean(control)},
          });
          await sendJson({ t: 'stats', rtt: 4, kbps: 4200, fps: 30, dropped: 0 });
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
