import test from 'node:test';
import assert from 'node:assert/strict';
import playwright from '../../testing/playwright.cjs';
import {startBrowserTestServer} from '../../browserTestServer.mjs';
import {createToolFileBackend, uuid} from '../../toolFileOpenFixture.mjs';

const {chromium} = playwright;
const base = `/api/conversations/${uuid}`;
const label = i => ({1: '第一版需求', 42: '讨论工期安排', 990: '已隐藏标题', 1001: '实时新增'}[i] || `进度 ${i}`);
const prompt = i => ({conversationUuid: uuid, opId: `q:${i}`, opType: 'user_message', displaySeq: i * 10,
  turnId: `turn-${i}`, revision: 1, status: 'completed', payload: {text: label(i)}});
const prompts = Array.from({length: 1000}, (_, i) => prompt(i + 1));

// Load the real ConsoleView with a small tail, not a synthetic list of 1,000 rendered turns.
test('minimap seeks across disjoint windows, follows live/hidden prompts and rejects legacy mixed history',
  {skip: !chromium, timeout: 150000}, async t => {
    const fixture = await startBrowserTestServer(t, {name: 'turn-nav', plugins: [], entries: [
      '/src/main.js', '/src/App.vue', '/src/views/consoleView/ConsoleView.vue',
      '/src/views/consoleView/TurnMinimap.vue', '/src/views/consoleView/turnNavigation.js',
    ]});
    let browser;
    t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
    browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox']});
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'});
    const backend = createToolFileBackend(), calls = [], windows = [], errors = [];
    let socket, legacy = false;
    const visibility = {conversationUuid: uuid, revision: 1, hiddenIds: ['q:990'], items: []};
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(30000);
    await page.addInitScript(() => localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed'));
    await page.routeWebSocket('**/api/**', ws => {
      if (new URL(ws.url()).pathname === `${base}/ws`) socket = ws;
      backend.socket(ws);
    });
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url()), path = url.pathname, query = Object.fromEntries(url.searchParams);
      const respond = data => route.fulfill({status: 200, json: {ok: true, ...data}});
      if (path === `${base}/state`) return respond({...backend.handle({path}).json, operations: prompts.slice(-12),
        messageVisibility: visibility, hasMoreBefore: true, nextBeforeDisplaySeq: prompts.at(-12).displaySeq});
      if (path === `/api/reference-history/${uuid}`) {
        calls.push(query);
        if (legacy) return respond({items: [{kind: 'message', label: '不应读取的助手回答'}], hasMore: true});
        return respond({view: 'navigation', conversationUuid: uuid,
          items: prompts.filter(op => !visibility.hiddenIds.includes(op.opId)).map(op => ({opId: op.opId, displaySeq: op.displaySeq, label: op.payload.text}))});
      }
      if (path.endsWith('/window')) {
        const id = decodeURIComponent(path.split('/').at(-2));
        windows.push(id);
        const op = prompts.find(item => item.opId === id);
        return respond({operations: [op], nextBeforeDisplaySeq: id === 'q:1' ? 1 : op.displaySeq});
      }
      return route.fulfill(backend.handle({path, query}));
    });
    await page.goto(`${fixture.base}/chat?id=${uuid}`);
    const nav = page.locator('.turn-minimap'), filter = nav.getByRole('searchbox'), rows = nav.locator('.turn-nav-row');
    const message = id => page.locator(`[data-search-op-id="q:${id}"]`);
    await nav.locator('.turn-minimap-rail').hover();
    await nav.getByText('共 999 轮').waitFor();
    assert.ok(await rows.count() < 100 && await nav.locator('.turn-minimap-dot').count() < 100);
    assert.equal(await page.locator('.timed-row-user').count(), 11);
    await filter.fill('已隐藏标题');
    assert.equal(await rows.count(), 0);
    await filter.fill('工期');
    assert.equal(await rows.locator('.turn-nav-index').innerText(), '42');
    await rows.click();
    await message(42).waitFor();
    await rows.filter({hasText: label(42)}).and(nav.locator('[aria-current="true"]')).waitFor();
    await filter.fill('第一版');
    await rows.click();
    await message(1).waitFor();
    assert.equal(await message(42).count(), 0, 'replace, not accumulate, seek windows');
    await filter.fill('工期');
    assert.equal(await rows.count(), 1, 'seeking the first page does not discard the middle');
    socket.send(JSON.stringify({type: 'frame', frame: {...prompt(1001), frameSeq: 1, action: 'start'}}));
    await message(1001).waitFor();
    await filter.fill('实时新增');
    assert.equal(await rows.locator('.turn-nav-index').innerText(), '1000');
    await page.getByRole('button', {name: '返回原位置'}).click();
    await message(1).waitFor({state: 'detached'});
    assert.deepEqual(calls, [{view: 'navigation', offset: 'all'}]);
    assert.deepEqual(windows, ['q:42', 'q:1']);
    legacy = true;
    await page.reload();
    await nav.locator('.turn-minimap-rail').hover();
    await nav.getByText('仅显示已加载的 11 轮').waitFor();
    assert.doesNotMatch(await nav.innerText(), /不应读取|已隐藏标题/);
    assert.deepEqual(errors, []);
  });
