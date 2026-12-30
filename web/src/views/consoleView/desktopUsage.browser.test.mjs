import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from '../../browserTestServer.mjs';
import {createSelectionBackend} from '../../conversationSelectionFixture.mjs';

const {chromium} = createRequire(import.meta.url)('../../testing/playwright.cjs');
const shots = process.env.OPENBEAR_SCREENSHOT_DIR;

test('composer usage floats above desktop input and keeps the mobile sheet', {skip: !chromium, timeout: 120000}, async t => {
  const fixture = await startBrowserTestServer(t, {name:'desktop-usage', plugins:[], entries:['/src/main.js','/src/App.vue']});
  const browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args:['--no-sandbox']});
  t.after(async () => { try { await browser.close(); } finally { await fixture.close(); } });
  for (const width of [1480, 390, 844]) await t.test(`${width}px`, async t => {
    const touch = width !== 1480, backend = createSelectionBackend(), errors = [];
    const page = await browser.newPage({viewport:{width,height:width === 844 ? 390 : 844}, hasTouch:touch, isMobile:touch, reducedMotion:'reduce'});
    page.setDefaultTimeout(12000);
    page.on('pageerror', e => errors.push(e.message));
    t.after(async () => {
      if (shots && !t.passed) await page.screenshot({path:`${shots}/usage-${width}-failed.png`});
      await page.close();
    });
    await page.addInitScript(() => localStorage.setItem('openbear.notifications.prompt.v1','dismissed'));
    await page.route('**/api/**', route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname;
      const result = backend.handle({path, query:Object.fromEntries(url.searchParams), body:req.postDataJSON()});
      if (path === '/api/conversations/manual/state') Object.assign(result.json, {
        contextUsage:{known:true, tokens:46000, compactionCount:3}, timelineTotalDurationMs:12164123,
        usage:{input_tokens:2900000, cache_read_tokens:72096000, cache_write_tokens:104000,
          output_tokens:400201, cost_usd:3.45678},
      });
      return route.fulfill(result);
    });
    await page.routeWebSocket('**/api/**', backend.socket);
    await page.goto(fixture.base + '/chat?id=manual', {timeout:30000});
    const composer = page.locator('.composer-shell:not(.is-compact)'), bar = composer.locator('.composer-totals');
    const popup = page.getByRole('dialog', {name:'会话累计用量', exact:true}).filter({has:page.getByText('自定义显示',{exact:true})});
    const setting = name => popup.getByRole('checkbox',{name, exact:true});
    const fields = () => bar.locator('[data-usage]').evaluateAll(nodes => nodes.map(n => n.dataset.usage));
    const defaults = ['total','cache','duration','cost'];
    const layout = () => composer.evaluate(el => ['.composer-box','.composer-usage-summary'].map(sel => {
      const r = el.querySelector(sel).getBoundingClientRect(); return [r.top, r.bottom];
    }));
    await bar.filter({hasText:'75.5M'}).waitFor({timeout:30000});
    if (touch) {
      assert.deepEqual(await fields(), []);
      await bar.tap();
      await page.locator('.usage-sheet:visible').waitFor();
      assert.equal(await popup.count(), 0);
      const mobile = await page.locator('.usage-sheet:visible').innerText();
      for (const value of ['75,500,201', '400,201', '$3.45678']) assert.ok(mobile.includes(value), value);
      assert.deepEqual(errors, []);
      return;
    }
    assert.deepEqual(await fields(), defaults);
    const initial = await layout();
    await bar.click();
    await popup.waitFor();
    const panel = await popup.boundingBox();
    assert.ok(panel.y >= 0 && panel.y + panel.height < (await bar.boundingBox()).y);
    assert.deepEqual(await layout(), initial);
    const text = await popup.innerText();
    const exact = ['75,500,201', '75,100,000', '400,201', '72,096,000', '96.0%', '3 次', '202 分 44.123 秒', '$3.45678'];
    for (const item of exact) assert.ok(text.includes(item), item);
    assert.ok(await popup.locator('.usage-details').evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: {writeText: async text => {window.copiedUsage = text;}},
    }));
    await popup.getByRole('button', {name: '复制明细'}).press('Enter');
    const copied = await page.evaluate(() => window.copiedUsage);
    for (const item of exact) assert.ok(copied.includes(item), item);
    if (shots) await page.screenshot({path:`${shots}/usage-details.png`});
    await popup.getByText('自定义显示').click();
    await setting('全部显示').check();
    assert.deepEqual(await fields(), ['total','input','output','cache','compress','duration','cost']);
    assert.deepEqual(await layout(), initial);
    if (shots) await page.screenshot({path:`${shots}/usage-settings.png`});
    await setting('输入').uncheck();
    await setting('压缩次数').uncheck();
    await page.keyboard.press('Escape');
    await popup.waitFor({state:'hidden'});
    assert.ok(await bar.evaluate(el => document.activeElement === el));
    await page.reload();
    await bar.filter({hasText:'75.5M'}).waitFor();
    assert.deepEqual(await fields(), ['total','output','cache','duration','cost']);
    await bar.click();
    await popup.getByText('自定义显示').click();
    await setting('全部显示').check();
    const content = composer.locator('.composer-content');
    await content.evaluate(el => { el.style.width = '240px'; });
    const narrow = await layout();
    await setting('全部显示').uncheck();
    assert.deepEqual(await layout(), narrow, 'clearing the strip must not move the editor');
    await content.evaluate(el => { el.style.width = ''; });
    await bar.getByText('会话用量').waitFor();
    await bar.click();
    await popup.waitFor({state:'hidden'});
    await page.reload();
    await bar.getByText('会话用量').waitFor();
    await bar.press('Enter');
    await popup.getByText('自定义显示').click();
    await popup.getByText('恢复默认').click();
    assert.deepEqual(await fields(), defaults);
    await composer.locator('.reference-editor-content').click({position:{x:6,y:6}});
    await popup.waitFor({state:'hidden'});
    assert.deepEqual(errors, []);
  });
});
