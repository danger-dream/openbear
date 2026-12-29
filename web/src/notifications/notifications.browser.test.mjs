import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from '../browserTestServer.mjs';
import {createSelectionBackend} from '../conversationSelectionFixture.mjs';

const {chromium} = createRequire(import.meta.url)('../testing/playwright.cjs');

test('phone notification drawer keeps its header visible and scrolls the long list by touch', {skip: !chromium, timeout: 120000}, async t => {
  const fixture = await startBrowserTestServer(t, {name: 'notice-scroll', plugins: [], entries: ['/src/main.js', '/src/App.vue']});
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
  browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
  const page = await browser.newPage({viewport: {width: 402, height: 874}, hasTouch: true, isMobile: true});
  const backend = createSelectionBackend();
  const items = Array.from({length: 25}, (_, i) => ({id: String(i), type: 'completed', title: `任务 ${i}`, body: '任务已完成', read: i > 3}));
  await page.addInitScript(() => localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed'));
  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/api/notifications') return route.fulfill({json: {ok: true, unread: 4, items}});
    return route.fulfill(backend.handle({path: url.pathname, method: request.method(), query: Object.fromEntries(url.searchParams), body: request.postDataJSON()}));
  });
  await page.routeWebSocket('**/api/**', backend.socket);
  await page.goto(fixture.base + '/chat?id=manual');
  await page.getByRole('button', {name: '打开导航', exact: true}).filter({visible: true}).last().tap();
  await page.locator('.inbox-entry').tap();
  const list = page.locator('.notice-list');
  await list.locator('article').last().waitFor();
  await page.locator('.notice-head').waitFor({state: 'visible'});
  await page.locator('.notice-inbox').evaluate(el => Promise.all(el.getAnimations().map(anim => anim.finished)));
  assert.ok(await list.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight > 0));
  const header = page.locator('.notice-head');
  const top = (await header.boundingBox()).y;
  assert.ok(top >= 0);
  const session = await page.context().newCDPSession(page);
  const touch = (type, y) => session.send('Input.dispatchTouchEvent', {type, touchPoints: y ? [{x: 150, y}] : []});
  await touch('touchStart', 680);
  for (let y = 660; y >= 380; y -= 20) await touch('touchMove', y);
  await touch('touchEnd');
  await page.waitForFunction(() => document.querySelector('.notice-list').scrollTop > 50);
  assert.equal((await header.boundingBox()).y, top);
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.ok(await list.evaluate(el => el.lastElementChild.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 1));
  await page.getByRole('button', {name: '未读', exact: true}).tap();
  await page.waitForFunction(() => document.querySelectorAll('.notice-list article').length === 4);
  assert.equal(await list.evaluate(el => el.scrollTop), 0);
  await page.getByRole('button', {name: '关闭通知中心'}).tap();
  await list.waitFor({state: 'hidden'});
});
