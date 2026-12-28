import test from 'node:test';
import assert from 'node:assert/strict';
import {startBrowserTestServer} from '../browserTestServer.mjs';
import {createToolFileBackend} from '../toolFileOpenFixture.mjs';
import {createServersBackend} from './testing/serversBackend.mjs';
import {chromium, tab, shot} from './testing/serversBrowser.mjs';

test('installed mobile desktop stays in the app and returns to the original server or terminal', {skip: !chromium, timeout: 150000}, async t => {
  const fixture = await startBrowserTestServer(t, {name: 'desktop-navigation', entries: ['/src/main.js', '/src/App.vue', '/src/views/ServersView.vue', '/src/servers/DesktopPage.vue'], plugins: []});
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
  browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
  const home = fixture.base + '/servers';
  await t.test('desktop never fetches old credentials before an explicit choice, even with a saved protocol link', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(12000);
    const app = createToolFileBackend(), servers = createServersBackend();
    const win = servers.items.find(i => i.id === 'srv-delta');
    win.node.info.platform = 'windows';
    let requests = 0, native = 0;
    await page.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname.endsWith('/desktop/config')) requests++;
      const backend = url.pathname.startsWith('/api/servers') ? servers : app;
      await route.fulfill(await backend.handle({url, path: url.pathname, method: req.method(), body: req.postDataJSON(), query: Object.fromEntries(url.searchParams)}));
    });
    await page.routeWebSocket('**/api/**', ws => {
      if (!new URL(ws.url()).pathname.endsWith('/desktop/native')) return app.socket(ws);
      native++;
      ws.onMessage(() => ws.send(JSON.stringify({t: 'error', code: 'not_ready', message: '桌面尚未就绪'})));
    });
    const button = name => page.getByRole('button', {name, exact: true});
    await page.goto(home + '?desktop=srv-delta&protocol=rdp', {timeout: 30000});
    await button('使用原生桌面').waitFor({timeout: 30000});
    assert.equal(requests, 0);
    win.live.desktopStatus = {state: 'updating', progress: 37};
    await button('使用原生桌面').click();
    await page.getByText('37%').waitFor();
    assert.equal(await page.getByRole('progressbar').getAttribute('value'), '37');
    let resume;
    const waiting = new Promise(resolve => { resume = resolve; });
    await page.route('**/beardesk/BearDesk.vue', async route => { await waiting; await route.continue(); });
    win.live.desktopStatus = {state: 'ready'};
    win.live.desktopReady = true;
    try {
      const loading = page.getByText('正在连接远程桌面…', {exact: true});
      await loading.waitFor();
      assert.ok(await loading.evaluate(el => el.getBoundingClientRect().top > innerHeight / 3));
      assert.equal(native, 0);
    } finally { resume(); }
    await page.getByText('无法连接原生桌面').waitFor();
    assert.ok(native > 0);
    await page.getByRole('button', {name: /改用.*RDP/}).click();
    await page.getByText('使用 RDP 会挤掉当前登录用户', {exact: false}).waitFor();
    assert.equal(requests, 0);
    await button('改用 RDP').click();
    await button('断开并返回').waitFor();
    await page.locator('[data-desktop-pane]').waitFor();
    assert.ok(requests > 0);
    await page.reload();
    await button('使用原生桌面').waitFor();
    assert.equal(await page.locator('.legacy-desktop').count(), 0);
  });
  await t.test('RDP first, switch to native and upgrade the node, explicit install once, connect when ready', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(12000);
    const app = createToolFileBackend(), servers = createServersBackend();
    const win = servers.items.find(i => i.id === 'srv-delta');
    win.node.info.platform = 'windows';
    win.live.features = [];
    win.live.desktopReady = false;
    win.live.desktopStatus = {state: 'not_installed', installed: false, running: false};
    let installCalls = 0, nativeCalls = 0, polls = 0;
    await page.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname.endsWith('/node/update') && req.method() === 'POST') {
        assert.deepEqual(req.postDataJSON(), {desktop: true});
        win.live.features = ['desktop.manage'];
        return route.fulfill({json: {ok: true, confirmed: true}});
      }
      if (url.pathname.endsWith('/desktop/install') && req.method() === 'POST') {
        assert.deepEqual(req.postDataJSON(), {enable: true});
        installCalls++;
        win.live.desktopStatus = {state: 'installing', progress: 45, detail: '正在下载原生桌面组件…'};
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, desktopStatus: win.live.desktopStatus})});
        return;
      }
      if (url.pathname === '/api/servers/srv-delta' && req.method() === 'GET' && installCalls > 0) {
        polls++;
        if (polls >= 1) {
          win.live.desktopStatus = {state: 'ready', installed: true, running: true, version: '1.0.0-dev.1'};
          win.live.desktopReady = true;
        }
      }
      const backend = url.pathname.startsWith('/api/servers') ? servers : app;
      await route.fulfill(await backend.handle({url, path: url.pathname, method: req.method(), body: req.postDataJSON(), query: Object.fromEntries(url.searchParams)}));
    });
    await page.routeWebSocket('**/api/**', ws => {
      if (!new URL(ws.url()).pathname.endsWith('/desktop/native')) return app.socket(ws);
      nativeCalls++;
      ws.onMessage(() => ws.send(JSON.stringify({t: 'error', code: 'not_ready', message: '原生桌面服务测试握手'})));
    });
    await page.goto(home + '?desktop=srv-delta', {timeout: 30000});
    const click = name => page.getByRole('button', {name, exact: true}).click();
    await page.getByRole('button', {name: '更新节点'}).waitFor();
    await shot(page, 'desk-old-node');
    await click('改用 RDP');
    await page.locator('[data-desktop-pane]').waitFor();
    await shot(page, 'desk-rdp');
    assert.ok(await page.locator('.legacy-desktop').evaluate(el => el.scrollWidth <= el.clientWidth));
    await click('切换为原生桌面');
    await click('更新节点');
    await page.getByRole('button', {name: '安装并连接'}).waitFor();
    await page.reload();
    await page.getByRole('button', {name: '安装并连接'}).waitFor();
    await shot(page, 'desk-enable');
    assert.equal(installCalls, 0);
    assert.equal(nativeCalls, 0);
    await click('安装并连接');
    await page.getByText('45%').waitFor({timeout: 15000});
    assert.equal(installCalls, 1);
    await page.getByText('无法连接原生桌面').waitFor({timeout: 15000});
    assert.ok(nativeCalls > 0);
  });
  await t.test('mobile view-only does not request control and an unsupported decoder cannot trigger installation', async t => {
    const page = await browser.newPage({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, colorScheme: 'dark'});
    t.after(() => page.close());
    page.setDefaultTimeout(12000);
    const app = createToolFileBackend(), servers = createServersBackend();
    const mac = servers.items.find(i => i.id === 'srv-delta');
    Object.assign(mac.node.info, {platform: 'darwin', arch: 'arm64'});
    Object.assign(mac.live, {features: ['desktop.manage'], desktopReady: false,
      desktopStatus: {state: 'missing_permissions', installed: true, running: true, permissions: {screen: true, control: false}}});
    let installs = 0, control = null;
    await page.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname.endsWith('/desktop/install')) installs++;
      const backend = url.pathname.startsWith('/api/servers') ? servers : app;
      await route.fulfill(await backend.handle({url, path: url.pathname, method: req.method(), body: req.postDataJSON(), query: Object.fromEntries(url.searchParams)}));
    });
    await page.routeWebSocket('**/api/**', ws => {
      if (!new URL(ws.url()).pathname.endsWith('/desktop/native')) return app.socket(ws);
      ws.onMessage(message => {
        if (typeof message === 'string' && JSON.parse(message).t === 'open') control = JSON.parse(message).control;
        ws.send(JSON.stringify({t: 'error', code: 'not_ready', message: '测试握手'}));
      });
    });
    await page.goto(home + '?desktop=srv-delta', {timeout: 30000});
    const view = page.getByRole('button', {name: '仅查看桌面'});
    await view.waitFor();
    await shot(page, 'desk-mac-390');
    await view.click();
    await page.getByText('无法连接原生桌面').waitFor();
    assert.equal(control, false);
    mac.live.desktopStatus = {state: 'not_installed', installed: false};
    await page.reload();
    await page.getByRole('button', {name: '安装并连接'}).waitFor();
    await shot(page, 'desk-enable-390');
    assert.ok(await page.locator('.desktop-status').evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.getByRole('button', {name: '改用 VNC'}).click();
    await page.getByRole('button', {name: '更多桌面操作'}).click();
    await page.getByText('切换为原生桌面', {exact: true}).click();
    await page.getByRole('button', {name: '安装并连接'}).waitFor();
    mac.live.desktopStatus = {state: 'service_stopped', installed: true};
    await page.addInitScript(() => { Object.defineProperty(window, 'VideoDecoder', {value: undefined}); });
    await page.reload();
    await page.getByText('浏览器不支持原生桌面').waitFor();
    await shot(page, 'desk-unsupported-390');
    assert.equal(installs, 0);
  });
  for (const mobile of [false, true]) await t.test(`Mac local guide only on explicit open, mobile=${mobile}`, async t => {
    const context = await browser.newContext({viewport: {width: mobile ? 390 : 1280, height: 820},
      isMobile: mobile, hasTouch: mobile, colorScheme: mobile ? 'dark' : 'light'});
    t.after(() => context.close());
    const app = createToolFileBackend(), servers = createServersBackend();
    const mac = servers.items.find(i => i.id === 'srv-papa');
    Object.assign(mac.node.info, {platform: 'darwin', arch: 'arm64'});
    Object.assign(mac.live, {features: ['desktop.builtin', 'desktop.guide'], desktopReady: false,
      desktopStatus: {state: 'missing_permissions', installed: true, running: true, permissions: {screen: false, control: false, unlocked: true}}});
    const requests = [];
    let native = 0;
    await context.addInitScript(phone => {
      localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed');
      if (phone) Object.defineProperty(navigator, 'standalone', {value: true});
    }, mobile);
    await context.route(/^https:\/\//, route => route.abort());
    await context.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname.endsWith('/desktop/guide')) {
        requests.push([req.method(), url.pathname]);
        return route.fulfill({json: {ok: true, sent: true}});
      }
      const backend = url.pathname.startsWith('/api/servers') ? servers : app;
      await route.fulfill(await backend.handle({url, path: url.pathname, method: req.method(), body: req.postDataJSON(), query: Object.fromEntries(url.searchParams)}));
    });
    await context.routeWebSocket('**/api/**', ws => {
      if (!new URL(ws.url()).pathname.endsWith('/desktop/native')) return app.socket(ws);
      native++;
      ws.onMessage(() => ws.send(JSON.stringify({t: 'error', code: 'not_ready', message: '测试握手'})));
    });
    const source = await context.newPage();
    await source.goto(fixture.base + '/chat');
    await source.locator('[data-search-op-id="msg:m1"]').waitFor();
    await source.evaluate(() => window.dispatchEvent(new CustomEvent('openbear:open-page', {detail: {path: '/servers'}})));
    const card = source.locator('.pb-card').filter({hasText: 'Papa-HK'});
    await card.click();
    const open = source.locator('.sv-detail:visible').getByText('查看桌面', {exact: true}).first();
    await open.waitFor();
    assert.equal(requests.length, 0);
    const [page] = await Promise.all([mobile ? source : context.waitForEvent('page'), open.click()]);
    await page.getByText('需要在 Mac 上授权', {exact: true}).waitFor();
    assert.deepEqual(requests, [['POST', '/api/servers/srv-papa/desktop/guide']]);
    assert.equal(await page.getByRole('button', {name: /开启|请求授权|打开设置/}).count(), 0);
    await shot(page, `guide-missing-${mobile}`);
    if (!mobile) await page.reload();
    await page.getByRole('button', {name: '重新检测'}).click();
    await page.getByText('需要在 Mac 上授权', {exact: true}).waitFor();
    mac.live.desktopStatus.permissions.screen = true;
    await page.getByRole('button', {name: '仅查看桌面'}).waitFor();
    await shot(page, `guide-view-${mobile}`);
    assert.ok(await page.locator('.desktop-status').evaluate(el => el.scrollWidth <= el.clientWidth));
    mac.live.desktopReady = true;
    mac.live.desktopStatus = {state: 'ready', installed: true, running: true};
    await page.locator('.desktop-status').getByRole('button', {name: '查看桌面', exact: true}).waitFor();
    await shot(page, `guide-ready-${mobile}`);
    assert.equal(requests.length, 1);
    assert.equal(native, 0);
    await page.locator('.desktop-status').getByRole('button', {name: '查看桌面', exact: true}).click();
    await page.getByText('无法连接原生桌面').waitFor();
    assert.ok(native > 0);
    assert.equal(requests.length, 1);
  });
  for (const mode of ['ios', 'standalone']) await t.test(mode, async t => {
    const context = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, colorScheme: mode === 'ios' ? 'light' : 'dark'});
    t.after(() => context.close());
    const page = await context.newPage(), errors = [];
    context.on('page', extra => errors.push(`unexpected tab: ${extra.url()}`));
    const app = createToolFileBackend();
    const servers = createServersBackend({tweak(items) {
      const win = items.find(i => i.id === 'srv-delta'), mac = items.find(i => i.id === 'srv-papa');
      win.node.info.platform = 'windows';
      win.live.desktopReady = false;
      mac.node.info.platform = 'darwin'; mac.node.info.arch = 'arm64'; mac.live.desktopReady = true;
    }});
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(10000);
    await page.addInitScript(mode => {
      localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed');
      if (mode === 'ios') Object.defineProperty(navigator, 'standalone', {value: true});
      else {
        const match = window.matchMedia.bind(window);
        window.matchMedia = query => match(query === '(display-mode: standalone)' ? 'all' : query);
      }
      window.attempts = [];
      window.open = url => { window.attempts.push(['open', url]); return null; };
      window.close = () => window.attempts.push(['close']);
    }, mode);
    await page.route(/^https:\/\//, route => route.abort());
    await page.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url());
      const backend = url.pathname.startsWith('/api/servers') ? servers : app;
      const answer = await backend.handle({url, path: url.pathname, method: req.method(), body: req.postDataJSON(), query: Object.fromEntries(url.searchParams)});
      await route.fulfill(answer);
    });
    let terminals = 0, closed = 0, legacyRequests = 0;
    page.on('request', r => { if (r.url().includes('/desktop/config')) legacyRequests++; });
    await page.routeWebSocket('**/api/**', ws => {
      const path = new URL(ws.url()).pathname;
      if (path.endsWith('/terminal')) {
        terminals++; ws.onClose(() => closed++);
        ws.onMessage(servers.openTerminal(data => ws.send(data)));
      } else if (path.endsWith('/desktop/native')) {
        ws.onMessage(() => ws.send(JSON.stringify({t: 'error', code: 'not_ready', message: '桌面尚未就绪'})));
      } else app.socket(ws);
    });
    if (mode === 'ios') {
      await page.goto(fixture.base + '/chat', {timeout: 30000});
      await page.locator('[data-search-op-id="msg:m1"]').waitFor({timeout: 30000});
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('openbear:open-page', {detail: {path: '/servers'}})));
    } else {
      let resume;
      const waiting = new Promise(resolve => { resume = resolve; });
      await page.route('**/servers/DesktopPage.vue', async route => { await waiting; await route.continue(); });
      await page.goto(home + '?desktop=srv-delta&protocol=rdp', {timeout: 30000});
      try {
        const loading = page.locator('.lazy-view-card').filter({hasText: '正在加载远程桌面'});
        await loading.waitFor({timeout: 30000});
        const box = await loading.boundingBox();
        assert.ok(Math.abs(box.y + box.height / 2 - 422) < 4, 'cold desktop navigation should center the loading card');
      } finally { resume(); }
      await page.locator('.desktop-status, .legacy-desktop').waitFor({timeout: 30000});
      assert.equal(await page.locator('.legacy-desktop').count(), 0);
      await page.getByText('使用 RDP 会挤掉当前登录用户', {exact: false}).waitFor();
      assert.equal(legacyRequests, 0);
      await page.goBack();
      await page.waitForURL(home);
    }
    const card = name => page.locator('.pb-card').filter({hasText: name});
    const button = name => page.getByRole('button', {name, exact: true});
    await card('Delta-JP').waitFor({timeout: 30000});
    const position = await page.evaluate(() => history.state.openbearRoutePosition);
    await card('Delta-JP').click();
    await page.locator('.sv-detail:visible').getByRole('button', {name: '查看桌面'}).click();
    assert.deepEqual(await page.evaluate(() => window.attempts), []);
    await page.locator('.desktop-status, .legacy-desktop').waitFor();
    assert.equal(await page.locator('.legacy-desktop').count(), 0);
    await page.getByRole('button', {name: '更新节点', exact: true}).waitFor();
    await page.getByText('使用 RDP 会挤掉当前登录用户', {exact: false}).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('desktop'), 'srv-delta');
    assert.ok(await page.locator('.desktop-status').evaluate(el => el.scrollWidth <= el.clientWidth));
    await shot(page, `installed-${mode}-desktop`);
    await button('改用 RDP').click();
    await button('断开并返回').click();
    await page.waitForURL(home);
    await page.locator('.sv-detail:visible').waitFor();
    assert.equal(await page.evaluate(() => history.state.openbearRoutePosition), position);
    await tab(page, '终端').click();
    await page.locator('.tw-server').filter({hasText: 'Delta-JP'}).click();
    const terminal = page.locator('.tw-tab .tw-status[data-status=open]');
    await terminal.waitFor();
    const draft = page.locator('.xterm-rows').getByText('echo draft', {exact: false});
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('echo draft');
    await draft.waitFor();
    await button('更多终端操作').click();
    await page.getByRole('menuitem', {name: '查看桌面'}).click();
    await button('改用 RDP').waitFor();
    assert.equal(await page.locator('.legacy-desktop').count(), 0);
    await page.goBack();
    await terminal.waitFor();
    await draft.waitFor();
    assert.equal(servers.terminal.input.join(''), 'echo draft');
    await shot(page, `installed-${mode}-terminal`);
    assert.equal(page.url(), home);
    assert.equal(terminals, 1); assert.equal(closed, 0);
    await tab(page, '探针').click();
    await card('Papa-HK').getByRole('button', {name: '打开远程桌面'}).click();
    await page.getByText('无法连接原生桌面').waitFor();
    await shot(page, `installed-${mode}-native`);
    if (mode === 'standalone') {
      await page.getByRole('button', {name: /改用.*VNC/}).click();
      await button('断开并返回').click();
    } else await button('返回服务器').click();
    await card('Papa-HK').waitFor();
    assert.equal(page.url(), home);
    assert.deepEqual(await page.evaluate(() => window.attempts), []);
    assert.deepEqual(errors, []);
  });
});
