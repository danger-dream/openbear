import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from './browserTestServer.mjs';
import {createSelectionBackend} from './conversationSelectionFixture.mjs';

const {chromium} = createRequire(import.meta.url)('./testing/playwright.cjs');

test('work-device picker on the real conversation page: desktop, folder defaults and touch web', {skip: !chromium, timeout: 180000}, async t => {
  const fixture = await startBrowserTestServer(t, {name: 'work-device', plugins: [],
    entries: ['/src/main.js', '/src/App.vue', '/src/views/consoleView/ConsoleView.vue']});
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
  browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox']});
  for (const width of [1240, 320]) await t.test(`${width}px`, async t => {
    const phone = width === 320;
    const context = await browser.newContext({viewport: {width, height: 820}, isMobile: phone, hasTouch: phone});
    t.after(() => context.close());
    const page = await context.newPage(), errors = [], writes = [], backend = createSelectionBackend();
    page.setDefaultTimeout(15000);
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(phone => {
      localStorage.setItem('openbear:conversation-sidebar-view', 'folders');
      localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed');
      if (phone) localStorage.setItem('openbear.theme.v1', 'dark');
      else window.obd = {currentDevice: () => ({serverId: 'pc', name: '工作站', enrolledAtMs: 23}), chooseDirectory: async () => 'D:\\Projects'};
    }, phone);
    const devices = [{serverId: '', name: '主控', online: true, platform: 'linux'},
      {serverId: 'pc', name: '工作站', enrolledAtMs: 23, online: !phone, platform: 'windows', region: 'CN'},
      {serverId: 'remote', name: '开发节点', online: true, platform: 'linux', region: 'SG'}];
    const model = {key: 'test/astra', id: 'astra', provider: 'test', label: 'GPT-6.3 Astra', thinkingLevels: ['high', 'max'], supportsFast: true, contextWindow: 1000000, rolloverTriggerTokens: 500000};
    const folderUrl = '/api/conversation-folders/discord/properties', listings = [];
    let legacy = false, events, holdSnapshot = false, deviceReads = 0, failDevice = false;
    const overrides = {manual: {serverId: 'pc', cwd: 'C:\\Data'}};
    await page.route('**/api/**', route => {
      const req = route.request(), url = new URL(req.url()), method = req.method();
      const path = url.pathname, query = Object.fromEntries(url.searchParams), body = req.postDataJSON();
      if (path === '/api/work-device/directories') {
        listings.push(body);
        return route.fulfill({json: {ok: true, path: body.path || '/home/dev', directories: body.path ? [] : ['项目'], canSelect: true}});
      }
      if (path === folderUrl) {
        if (method === 'PUT') { writes.push(body); overrides.discord = body.workDevice; }
        const inherited = {...devices[0], cwd: '/workspace'};
        const effective = overrides.discord ? {...devices.find(d => d.serverId === overrides.discord.serverId), ...overrides.discord} : inherited;
        return route.fulfill({json: {ok: true, name: 'Discord监控', path: 'Discord监控', workspace: {local: ''},
          ...(!legacy ? {workDevice: {devices, canBrowseDirectories: true, effective, inherited, override: overrides.discord || null}} : {})}});
      }
      if (path === '/api/rath/options') return route.fulfill({json: {ok: true, models: [model], primaryModel: model.key, agents: []}});
      if (path === '/api/conversations/manual/state') {
        const result = backend.handle({path, query, method, body});
        Object.assign(result.json, {model: model.key, effectiveThinkingLevel: 'max', fastMode: true, contextUsage: {known: true, tokens: 463300}});
        return route.fulfill(result);
      }
      if (path !== '/api/work-device') return route.fulfill(backend.handle({path, query, method, body}));
      if (method === 'GET') {
        deviceReads++;
        if (failDevice) return route.abort('failed');
      }
      const scope = method === 'PUT' ? body : query, key = scope.conversationUuid || scope.folderId;
      if (method === 'PUT') { writes.push(body); overrides[key] = body.override; }
      const override = overrides[key] || null;
      const effective = override || overrides.discord || {serverId: '', cwd: '/workspace'};
      return route.fulfill({json: {ok: true, override, devices, canBrowseDirectories: !legacy, effective: {...devices.find(d => d.serverId === effective.serverId), ...effective}}});
    });
    await page.routeWebSocket('**/api/**', ws => {
      if (new URL(ws.url()).pathname === '/api/events/ws') {
        events = ws;
        if (!holdSnapshot) backend.socket(ws);
        ws.onMessage(s => {
          if (JSON.parse(s).type === 'ping') ws.send(JSON.stringify({type: 'pong'}));
        });
      } else backend.socket(ws);
    });
    await page.goto(fixture.base + '/chat?id=manual');
    const composer = page.locator('.composer-shell:not(.is-compact) .composer-content');
    const trigger = composer.locator('.composer-status .work-device-trigger');
    await trigger.waitFor({timeout: 30000});
    await composer.locator('.run-config-chip-model').filter({hasText: model.label}).waitFor();
    assert.match(await trigger.getAttribute('title'), /工作站.*C:\\Data/);
    const device = await trigger.boundingBox(), chip = await composer.locator('.run-config-chip').boundingBox();
    assert.ok(device.x + device.width <= chip.x && Math.abs(device.y - chip.y) < 4);
    if (phone) {
      assert.ok(await trigger.locator('.device-name').isVisible());
      assert.equal(await composer.locator('.context-inline-percent').innerText(), '92.7%');
    } else {
      const editor = composer.locator('.reference-editor-content'), clear = composer.locator('.composer-clear');
      const full = composer.locator('.run-context-full'), short = composer.locator('.run-context-short');
      await full.waitFor();
      assert.equal(await full.innerText(), '463.3K / 500K（92.7%）');
      assert.equal(await clear.count(), 0);
      await editor.fill('保留设备选择');
      await clear.locator('svg.lucide-eraser').waitFor();
      assert.equal((await trigger.boundingBox()).x, device.x);
      await clear.click();
      await clear.waitFor({state: 'detached'});
      assert.equal((await editor.innerText()).trim(), '');
      await composer.locator('input[type=file]').setInputFiles({name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('note')});
      await clear.click();
      await composer.locator('.attachment-strip').waitFor({state: 'detached'});
      await composer.evaluate(el => { el.style.width = '540px'; });
      await short.waitFor();
      assert.equal(await short.innerText(), '92.7%');
      assert.equal(await short.getAttribute('title'), '463.3K / 500K（92.7%）');
      assert.ok(await composer.locator('.composer-totals').isVisible());
      await composer.evaluate(el => { el.style.width = ''; });
      await full.waitFor();
      assert.ok(!await short.isVisible());
    }
    const dialog = page.locator('.work-device-sheet:visible'), field = dialog.getByRole('textbox', {name: '工作目录'});
    const choose = name => dialog.locator('.device-choice').filter({hasText: name}).click();
    const apply = async () => { await dialog.locator('.device-apply').click(); await dialog.waitFor({state: 'hidden'}); };
    await trigger.click({timeout: 30000});
    await field.waitFor();
    const browse = dialog.getByRole('button', {name: '选择本机目录'});
    const system = dialog.getByRole('checkbox', {name: '使用节点系统账号'});
    assert.equal(await system.isChecked(), false);
    assert.equal(await dialog.locator('.device-choice').filter({hasText: '开发节点'}).locator('.device-flag').textContent(), '🇸🇬');
    if (phone) {
      assert.equal(await browse.count(), 0);
      assert.ok(await dialog.locator('.device-apply').isDisabled());
      assert.match(await dialog.innerText(), /设备已离线/);
    } else {
      await system.check();
      await dialog.getByText(/执行身份：节点系统账号/).waitFor();
      await browse.click();
      await page.waitForFunction(() => document.querySelector('.work-device-sheet input')?.value === 'D:\\Projects');
    }
    await choose('主控');
    assert.equal(await system.count(), 0);
    assert.equal(await browse.count(), 0);
    assert.equal(await field.inputValue(), '', 'a path on the PC is never reused on another device');
    await field.fill('/project');
    if (phone) {
      await page.setViewportSize({width, height: 345});
      assert.equal(await field.evaluate(el => getComputedStyle(el).fontSize), '16px');
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await page.setViewportSize({width, height: 820});
    } else {
      await choose('工作站');
      assert.equal(await system.isChecked(), false);
      assert.equal(await field.inputValue(), 'D:\\Projects');
      await choose('主控');
    }
    await apply();
    assert.deepEqual(writes[0], {conversationUuid: 'manual', override: {serverId: '', cwd: '/project'}});
    await trigger.filter({hasText: '主控'}).waitFor();
    await page.locator('[data-link="online"]').waitFor();
    const notice = page.locator('.controller-notice .controller-message');
    const original = events, editor = composer.locator('.reference-editor-content');
    await editor.fill('重连保留这条草稿');
    holdSnapshot = true;
    const failed = page.waitForEvent('requestfailed', r => new URL(r.url()).pathname === '/api/work-device');
    failDevice = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await failed;
    failDevice = false;
    const before = deviceReads;
    original.send(JSON.stringify({type:'reconnect'}));
    await notice.waitFor();
    assert.match(await notice.innerText(), /秒后重连/);
    assert.match(await trigger.getAttribute('title'), /主控重启中/);
    const button = notice.getByRole('button', {name:'立即重连'});
    if (phone) await button.tap(); else await button.click();
    await notice.getByText('正在同步').waitFor();
    assert.ok(await button.isDisabled());
    assert.notEqual(events, original);
    const reread = page.waitForResponse(r => new URL(r.url()).pathname === '/api/work-device');
    events.send(JSON.stringify({type:'snapshot', epoch:'second', seq:1, items:[]}));
    await notice.getByText('连接已恢复').waitFor();
    assert.doesNotMatch(await trigger.getAttribute('class'), /is-offline|is-reconnecting/);
    assert.doesNotMatch(await trigger.getAttribute('title'), /Network Error|重启中|未能读取/);
    await reread;
    assert.equal(deviceReads, before + 1);
    assert.equal((await editor.innerText()).trim(), '重连保留这条草稿');
    await trigger.filter({hasText: '主控'}).click();
    await dialog.getByRole('button', {name: '跟随目录设置'}).click();
    await apply();
    assert.deepEqual(writes[1], {conversationUuid: 'manual', override: null});
    const properties = page.locator('.folder-properties-dialog:visible');
    const openFolder = async () => {
      if (phone) await page.locator('[data-tree-id="discord"] .tree-touch-more').tap();
      else await page.locator('[data-tree-id="discord"] .tree-node-main').click({button: 'right'});
      await page.getByRole('menuitem', {name: '目录属性'}).click();
      await properties.locator(legacy ? '.legacy-device-entry' : '.device-trigger').waitFor();
    };
    if (phone) await page.getByRole('button', {name: '打开导航', exact: true}).filter({visible: true}).tap();
    await openFolder();
    assert.equal(await properties.locator('.legacy-device-entry').count(), 0);
    await properties.locator('.device-trigger').click();
    const remote = properties.locator('.device-choice').filter({hasText: '开发节点'});
    assert.equal(await remote.locator('.device-flag').textContent(), '🇸🇬');
    await remote.click();
    await properties.getByRole('button', {name: '选择工作目录'}).click();
    await properties.getByRole('button', {name: '项目'}).click();
    await properties.getByRole('button', {name: '选择此目录'}).click();
    assert.deepEqual(listings.at(-1), {folderId: 'discord', serverId: 'remote', path: '/home/dev/项目', asSystem: false});
    assert.equal(await properties.locator('.device-field input').inputValue(), '/home/dev/项目');
    await properties.getByRole('button', {name: '取消', exact: true}).click();
    await properties.waitFor({state: 'hidden'});
    assert.equal(writes.length, 2, 'folder changes are only staged until Save');
    await openFolder();
    await properties.locator('.device-trigger').click();
    await remote.click();
    await properties.getByRole('checkbox', {name: '使用节点系统账号'}).check();
    await properties.getByRole('button', {name: '保存', exact: true}).click();
    await properties.waitFor({state: 'hidden'});
    assert.deepEqual(writes[2].workDevice, {serverId: 'remote', cwd: '', asSystem: true});
    assert.equal('workspaceDir' in writes[2], false);
    if (!phone) {
      await trigger.filter({hasText: '开发节点'}).click();
      await field.waitFor();
      assert.match(await trigger.getAttribute('title'), /节点系统账号/);
      assert.ok(await system.isChecked());
      await system.uncheck();
      await apply();
      assert.deepEqual(writes[3], {conversationUuid: 'manual', override: {serverId: 'remote', cwd: ''}});
    }
    legacy = true;
    await openFolder();
    const legacyField = properties.locator('.property-field input');
    await legacyField.fill('/unsaved');
    await properties.getByRole('button', {name: '工作设备'}).click();
    await choose('主控');
    await field.fill('/explicit');
    await apply();
    assert.deepEqual(writes.at(-1), {folderId: 'discord', override: {serverId: '', cwd: '/explicit'}});
    assert.equal(await legacyField.inputValue(), '/unsaved');
    await properties.getByRole('button', {name: '取消', exact: true}).click();
    assert.deepEqual(errors, []);
  });

  for (const width of [1240, 390]) await t.test(`moving a parent updates the active chat, ${width}px`, async t => {
    const phone = width <= 760;
    const context = await browser.newContext({viewport: {width, height: 820}, isMobile: phone, hasTouch: phone});
    t.after(() => context.close());
    const page = await context.newPage(), backend = createSelectionBackend(), errors = [];
    page.setDefaultTimeout(15000);
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(phone => {
      localStorage.setItem('openbear:conversation-sidebar-view', 'folders');
      localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed');
      localStorage.setItem('openbear.theme.v1', phone ? 'dark' : 'light');
    }, phone);
    const devices = [{serverId: '', name: '主控', online: true, platform: 'linux'},
      ...['111111', '222222'].map((id, index) => ({serverId: `srv-${id}`, name: '工作站', online: true, platform: 'linux', enrolledAtMs: index + 1}))];
    const before = {...devices[1], cwd: '/project', asSystem: false};
    const after = {...devices[2], cwd: '/next', asSystem: true};
    const destination = {kind: 'folder', folderId: 'other', parentId: '', path: '新项目', name: '新项目'};
    const item = {kind: 'folder', folderId: 'discord', parentId: 'other', path: '新项目 / Discord监控', name: 'Discord监控'};
    let moves = 0;
    await page.route('**/api/**', route => {
      const req = route.request(), {pathname: path, searchParams} = new URL(req.url());
      const body = req.postDataJSON();
      const ok = fields => route.fulfill({json: {ok: true, ...fields}});
      if (path === '/api/work-device') return ok({devices, override: null, effective: moves ? after : before});
      if (path === '/api/conversation-tree/folders') return ok({items: [destination]});
      if (path === '/api/conversation-tree/move/impact') return ok({affectedCount: 1, updatableCount: 1,
        deviceChangedCount: 1, deviceChanges: [{before, after, count: 1}]});
      if (path === '/api/conversation-tree/move') {
        assert.equal(body.kind, 'folder'); assert.equal(body.id, 'discord'); assert.equal(body.targetFolderId, 'other');
        moves++;
        return ok({organization: {item, folderPath: ['other', 'discord'], folderItems: [destination, item]}});
      }
      return route.fulfill(backend.handle({path, query: Object.fromEntries(searchParams), method: req.method(), body}));
    });
    await page.routeWebSocket('**/api/**', ws => backend.socket(ws));
    await page.goto(fixture.base + '/chat?id=manual');
    const trigger = page.locator('.composer-shell:not(.is-compact) .work-device-trigger');
    await trigger.filter({hasText: '111111'}).click({timeout: 30000});
    const sheet = page.locator('.work-device-sheet:visible');
    const choices = sheet.locator('.device-choice').filter({hasText: '工作站'});
    await choices.first().waitFor();
    assert.match(await choices.nth(0).innerText(), /111111/);
    assert.match(await choices.nth(1).innerText(), /222222/);
    await sheet.getByRole('button', {name: '取消'}).click();
    await sheet.waitFor({state: 'hidden'});
    if (phone) {
      await page.getByRole('button', {name: '打开导航', exact: true}).filter({visible: true}).tap();
      await page.locator('[data-tree-id="discord"] .tree-touch-more').tap();
    } else await page.locator('[data-tree-id="discord"] .tree-node-main').click({button: 'right'});
    await page.getByRole('menuitem', {name: '移动到…'}).click();
    await page.locator('.folder-picker').getByRole('button', {name: '新项目'}).click();
    await page.getByRole('button', {name: '移动', exact: true}).click();
    const warning = page.locator('.device-impact');
    await warning.waitFor();
    assert.match(await warning.innerText(), /111111.*\/project[\s\S]*222222.*节点系统账号.*\/next/);
    assert.equal(moves, 0);
    await page.getByRole('button', {name: '仅移动，不更新'}).click();
    await page.waitForFunction(() => document.querySelector('.work-device-trigger')?.title.includes('222222'));
    assert.equal(moves, 1);
    if (phone) await page.locator('.app-sidebar .sidebar-close:visible').tap();
    await trigger.filter({hasText: '222222'}).waitFor();
    assert.match(await trigger.getAttribute('title'), /222222.*节点系统账号.*\/next/);
    assert.deepEqual(errors, []);
  });
});
