'use strict';
// Run under a private Xvfb display (see extension/README.md). Chromium itself
// grants activeTab on the toolbar click; there are no mocked extension APIs.
process.env.PW_CHROMIUM_ATTACH_TO_OTHER = '1';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const ext = path.resolve(__dirname, '../extension');
const manifest = require('../extension/manifest.json');
assert.deepEqual(manifest.permissions, ['activeTab', 'scripting']);
for (const key of ['background', 'content_scripts', 'host_permissions', 'optional_permissions',
  'optional_host_permissions', 'externally_connectable', 'web_accessible_resources']) assert.ok(!(key in manifest));
const id = createHash('sha256').update(ext).digest('hex').slice(0, 32)
  .replace(/./g, n => String.fromCharCode(97 + parseInt(n, 16)));
const text = 'Only the selected visible article. 这一段是公开的。';
const fixture = `<!doctype html><meta charset="UTF-8"><title>OB-Extension-Fixture</title>
  <p id="article">${text}</p><p id="private" data-private>private fixture</p>
  <form><span id="form">form fixture</span><input type="password" id="password" value="fixture-only"></form>
  <p id="editor" contenteditable>editing fixture</p><p id="masked" style="-webkit-text-security:disc">masked fixture</p>
  <p id="hidden">before<span hidden>hidden fixture</span>after</p><p id="email">test@example.invalid</p>
  <p id="covered" style="position:relative">occluded fixture<span style="position:absolute;inset:0;background:white"></span></p>
  <p id="outside" style="position:absolute;top:1400px">offscreen fixture</p>
  <p id="long">${'字'.repeat(1201)}</p><textarea id="paste" style="position:fixed;right:0;top:0">clipboard-seed</textarea>`;

async function run() {
  // Never read or disturb another desktop's clipboard or windows.
  assert.equal(process.env.OB_EXTENSION_XVFB, '1', 'use a dedicated xvfb-run display');
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=UTF-8');
    res.end(fixture);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-extension-'));
  const requests = [];
  let context;
  try {
    fs.mkdirSync(path.join(profile, 'Default'));
    fs.writeFileSync(path.join(profile, 'Default/Preferences'), JSON.stringify({ extensions: { pinned_extensions: [id] } }));
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(), headless: false, viewport: null,
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--window-position=0,0',
        '--window-size=1100,760', '--force-device-scale-factor=1', '--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--auto-select-tab-capture-source-by-title=OB-Extension-Fixture'],
    });
    context.setDefaultTimeout(5000);
    context.on('request', req => {
      if (!req.url().startsWith(`chrome-extension://${id}/`)) requests.push(req.url());
    });
    const page = context.pages()[0];
    await page.goto(`${origin}/`);
    await page.bringToFront();
    const paste = page.locator('#paste');
    await paste.selectText();
    await page.keyboard.press('Control+c');
    await paste.fill('');

    async function open(key) {
      await page.evaluate(key => {
        document.activeElement.blur();
        const selection = getSelection();
        selection.removeAllRanges();
        if (!key) return;
        const element = document.getElementById(key);
        if (key === 'password') return element.select();
        const start = element.firstChild;
        const end = key === 'hidden' ? element.lastChild : start;
        selection.setBaseAndExtent(start, 0, end, end.length);
      }, key);
      const opening = context.waitForEvent('page');
      execFileSync('xdotool', ['search', '--onlyvisible', '--name', 'OB-Extension-Fixture', 'windowfocus',
        'mousemove', '951', '63', 'sleep', '.15', 'click', '1']);
      const popup = await opening;
      await popup.waitForURL(`chrome-extension://${id}/popup.html`);
      assert.equal(await popup.locator('#state').innerText(), '未读取');
      assert.equal(await popup.locator('#quote').textContent(), '');
      if (key !== undefined) await popup.locator('#read').click();
      return popup;
    }
    async function close(popup) {
      await Promise.all([popup.waitForEvent('close'), popup.locator('#stop').click()]);
    }
    async function pasted() {
      await paste.fill('');
      await paste.focus();
      await page.keyboard.press('Control+v');
      return paste.inputValue();
    }

    let popup = await open('article');
    await popup.locator('#copy').waitFor();
    assert.equal(await popup.locator('#quote').textContent(), text);
    await close(popup);
    assert.equal(await pasted(), 'clipboard-seed', 'preview or stopping must not change the clipboard');
    for (const key of ['', 'password', 'form', 'editor', 'private', 'masked', 'hidden', 'covered', 'outside', 'email', 'long']) {
      popup = await open(key);
      await popup.locator('#error').waitFor();
      assert.equal(await popup.locator('#quote').textContent(), '', key);
      assert.ok(await popup.locator('#copy').isHidden(), key);
      await close(popup);
    }
    popup = await open('article');
    await popup.locator('#copy').waitFor();
    await page.locator('#article').evaluate(el => { el.textContent = 'changed after authorization'; });
    assert.equal(await popup.locator('#quote').textContent(), text);
    await popup.locator('#copy').click();
    await popup.waitForSelector('[data-state="copied"]');
    assert.equal(await popup.locator('#quote').textContent(), '');
    await close(popup);
    assert.equal(await pasted(), text);
    // The native picker has exactly one eligible test tab. There is no fake
    // video input: verify the actual page's colour through the pasted PNG.
    await page.setContent('<title>OB-Extension-Fixture</title><body style="background:#e46421">Public tab fixture</body>');
    popup = await open();
    const opening = context.waitForEvent('page');
    await popup.locator('#share').click();
    const share = await opening;
    await share.waitForURL(`chrome-extension://${id}/share.html`);
    assert.equal(await share.locator('#state').innerText(), '未分享');
    async function start() {
      await share.bringToFront();
      await share.locator('#choose').click();
      await share.waitForSelector('[data-state="live"] #freeze:enabled');
      assert.equal(await share.evaluate(() => {
        window.testTrack = document.querySelector('video').srcObject.getVideoTracks()[0];
        return window.testTrack.getSettings().displaySurface;
      }), 'browser');
    }
    const stopped = () => share.evaluate(() => window.testTrack.readyState === 'ended' && !document.querySelector('video').srcObject);
    await start();
    await share.locator('#stop').click();
    assert.ok(await stopped());
    await start();
    await share.bringToFront();
    await share.locator('#freeze').click();
    assert.ok(await stopped());
    assert.ok(await share.locator('#confirm').isDisabled());
    await share.locator('#safe').check();
    await share.locator('#confirm').click();
    await share.getByText('图片已复制，尚未发送').waitFor();
    assert.equal(await share.locator('canvas').evaluate(el => el.width), 0);
    await page.bringToFront();
    await page.evaluate(() => {
      document.addEventListener('paste', async e => {
        const png = e.clipboardData.files[0];
        const image = await createImageBitmap(png);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0, 1, 1);
        window.pasted = { type: png.type, rgb: [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3) };
      }, { once: true });
    });
    await page.keyboard.press('Control+v');
    await page.waitForFunction(() => window.pasted);
    const image = await page.evaluate(() => window.pasted);
    assert.equal(image.type, 'image/png');
    // Allow RGB/YUV conversion and video colour space differences.
    assert.ok(image.rgb.every((v, i) => Math.abs(v - [228, 100, 33][i]) < 16), `unexpected tab pixels ${image.rgb}`);
    // Simulate picker mistakes without ever selecting a desktop or window.
    // Real, disposable canvas tracks let us check they are immediately stopped.
    for (const surface of ['window', 'monitor', undefined]) {
      await share.evaluate(surface => {
        navigator.mediaDevices.getDisplayMedia = async () => {
          const stream = document.createElement('canvas').captureStream();
          window.testTrack = stream.getVideoTracks()[0];
          window.testTrack.getSettings = () => ({ displaySurface: surface });
          return stream;
        };
      }, surface);
      await share.locator('#choose').click();
      await share.getByText('未接受这个来源').waitFor();
      assert.ok(await stopped());
    }
    await share.evaluate(() => { delete navigator.mediaDevices.getDisplayMedia; });
    await start();
    // Keep only a reference to the track in a same-origin test view so we
    // can observe its state after the real capture window has been closed.
    const witness = await context.newPage();
    await witness.goto(`chrome-extension://${id}/popup.html`);
    await witness.evaluate(() => {
      const viewer = chrome.extension.getViews().find(view => view.location.pathname === '/share.html');
      window.observed = viewer.document.querySelector('video').srcObject.getVideoTracks()[0];
    });
    assert.equal(await witness.evaluate(() => window.observed.readyState), 'live');
    await share.close();
    await witness.waitForFunction(() => window.observed.readyState === 'ended');
    await witness.close();
    assert.deepEqual(requests, [`${origin}/`]);
    console.log('OpenBear extension: activeTab, exclusions, real tab preview, stop, confirmed frame and manual text/PNG paste passed.');
  } finally {
    await context?.close();
    server.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
