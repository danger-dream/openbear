import test from 'node:test';
import assert from 'node:assert/strict';
import playwright from './testing/playwright.cjs';
import {startBrowserTestServer} from './browserTestServer.mjs';
import {createToolFileBackend, uuid} from './toolFileOpenFixture.mjs';

const {chromium} = playwright;
const other = '1be21f8e-9055-47ec-a75a-f125d0ee9abb';
const root = `/api/conversations/${uuid}`;
const reportPath = 'workspace/artifacts/运行小结.md';
const resources = [
  ['generated', 'artifact', '运行小结.md', {snapshot: true, fileState: 'changed', hasDiff: true, operationId: 'assistant:turn-files:1', path: reportPath}],
  ['uploaded', 'upload', '参数.txt', {path: '', operationId: 'msg:m1'}],
  ['project', 'edit', 'main.py', {changes: 3, path: '/srv/' + 'long-directory/'.repeat(8) + 'main.py', fileState: 'changed', hasDiff: true}],
  ['project', 'write', 'moved.py', {changes: 1, missing: true, hasDiff: true}],
  ['project', 'edit', 'replaced.py', {missing: true, fileState: 'changed'}],
  ['tools', 'log', '命令记录.log'], ['tools', 'cache', '预览缓存.txt'], ['tools', 'temporary', '临时文件.json'],
  ...Array.from({length: 42}, (_, i) => ['generated', 'output', ['趋势.png', '时段.png'][i] || `图表-${i}.png`, {image: true}]),
  ['project', 'write', 'blocked.key', {canOpen: false}],
].map(([group, kind, fileName, extra], i) => ({id: `r:${i}`, createdAt: Math.floor(Date.now() / 1000) - (i >= 8 ? 86400 : 0), group, kind, fileName, path: `/tmp/${fileName}`,
  turnUuid: 'turn-files', operationId: 'tool:call-write', canOpen: true, sizeBytes: 2048, ...extra}));

// Serve the real App, with all HTTP and WS conversation data (including deletion) confined to this fixture.
function mockBackend() {
  const base = createToolFileBackend();
  const recent = base.handle({path: '/api/conversation-tree/status'}).json.recentItems;
  recent.push({...recent[0], lastInteractionAtMs: 2000, id: other, conversationUuid: other, title: '历史构建记录'});
  const resp = json => ({status: 200, json: {ok: true, ...json}});
  const expired = {status: 409, json: {ok: false, error: 'cleanup_preview_expired', message: '清理清单已失效，请重新确认删除范围。'}};
  const state = {calls: [], socket: base.socket, preview: 'all', revision: 0, handle(request) {
    const {path, query, method, body} = request;
    state.calls.push(request);
    if (path === '/api/conversations/resources/cleanup-preview') {
      if (body.tokens && state.expirePage) { state.expirePage = false; return expired; }
      if (state.preview === 'error') return {status: 500, json: {ok: false}};
      if (state.preview === 'paged') {
        if (!body.tokens) state.revision++;
        const {offset = 0} = body;
        const ids = body.tokens ? Object.keys(body.tokens) : [...body.conversationIds].reverse();
        const items = Array.from({length: 206}, (_, i) => ({conversationUuid: ids[Math.floor(i * ids.length / 206)], kind: 'temporary',
          fileName: '结果.txt', relativePath: `清单${state.revision}/${i + 1}/结果.txt`, sizeBytes: 2048}));
        return resp({count: items.length, sizeBytes: items.length * 2048, items: items.slice(offset, offset + 200),
          truncated: offset + 200 < items.length, tokens: Object.fromEntries(ids.map(id => [id, `v${state.revision}:${id}`]))});
      }
      if (state.preview === 'none') return resp({count: 0, items: [], tokens: {}});
      const items = body.conversationIds.flatMap(conversationUuid => resources.filter(row => row.group === 'tools')
        .map(({kind, fileName, sizeBytes}) => ({kind, fileName, conversationUuid, sizeBytes})));
      return resp({count: items.length, sizeBytes: items.length * 2048, items,
        tokens: Object.fromEntries(body.conversationIds.map(id => [id, `token:${id}`]))});
    }
    if (state.expireDelete && (method === 'DELETE' || path === '/api/conversations/batch')) {
      state.expireDelete = false;
      return expired;
    }
    if (method === 'DELETE') return resp(query.cleanupToken ? {cleanup: {deleted: 1, skipped: 1, failed: 1}} : {});
    if (path === '/api/conversations/batch') return resp({succeeded: body.conversationIds.length,
      results: body.conversationIds.map(conversationUuid => ({conversationUuid, ok: true, cleanup: {deleted: 2, skipped: 1, failed: 0}}))});
    if (path === `/api/conversations/${other}/state`) return resp({conversationUuid: other, conversation: recent[1], messages: [], operations: []});
    if (path === `/api/conversations/${other}/resources`) return resp({items: [], counts: {}});
    if (path === `${root}/resources`) {
      if (query.q === '发布' && query.view === 'project') {
        if (query.cursor === 'old' || state.conflict) {
          state.restarted = true;
          return {status: 409, json: {ok: false, error: 'resource_page_changed'}};
        }
        const rows = Array.from({length: 82}, (_, i) => ({...resources[2], id: `file:${i}`, fileName: `发布${state.restarted ? '新' : '旧'}清单-${i + 1}.py`}));
        return resp({view: query.view, items: query.cursor ? rows.slice(80) : rows.slice(0, 80), counts: {project: rows.length},
          nextCursor: query.cursor ? '' : state.restarted ? 'new' : 'old'});
      }
      const found = resources.filter(f => (f.fileName + f.path).includes(query.q || ''));
      const filtered = found.filter(f => query.view === 'files' ? ['generated', 'uploaded'].includes(f.group)
        : query.view === 'images' ? f.image : query.view === 'all' || query.view === f.group);
      return resp({items: filtered, view: query.view, nextCursor: ''});
    }
    const match = path.match(/\/resources\/([^/]+)(\/content|\/thumbnail|\/diff)?$/);
    if (match) {
      const row = resources.find(f => f.id === decodeURIComponent(match[1]));
      if (row.image && match[2]) return base.handle({path: `${root}/operations/tool%3Acall-read/file/content`});
      if (match[2] === '/diff') return resp({source: 'snapshot', diff: '@@ -1 +1 @@\n-return 0\n+return 1'});
      if (match[2] === '/content') return {status: 200, headers: {'content-type': 'text/plain'}, body: row.snapshot ? '# 运行小结\n\n已交付文本' : 'return 3'};
      return resp({artifact: {...row, source: 'resource', artifactUuid: row.id, conversationUuid: uuid, contentUrl: `${path}/content`,
        downloadUrl: `${path}/content?download=1`, diffUrl: `${path}/diff`, mimeType: 'text/plain'}});
    }
    return base.handle(request);
  }};
  return state;
}

test('conversation resources and optional cleanup in the real App', {skip: !chromium, timeout: 180000}, async t => {
  const fixture = await startBrowserTestServer(t, {name: 'conversation-resources', entries: ['/src/main.js', '/src/App.vue'], plugins: []});
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
  browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox']});
  for (const width of [1440, 320]) await t.test(`${width}px`, {timeout: 65000}, async t => {
    const phone = width < 761;
    const context = await browser.newContext({viewport: {width, height: phone ? 640 : 844}, hasTouch: phone, isMobile: phone,
      colorScheme: phone ? 'dark' : 'light', permissions: ['clipboard-read', 'clipboard-write']});
    t.after(() => context.close());
    const page = await context.newPage(), errors = [], backend = mockBackend();
    page.setDefaultTimeout(10000); page.setDefaultNavigationTimeout(30000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed'));
    await page.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url());
      await route.fulfill(backend.handle({path: url.pathname, query: Object.fromEntries(url.searchParams), method: req.method(), body: req.postDataJSON()}));
    });
    await page.routeWebSocket('**/api/**', backend.socket);
    await page.goto(`${fixture.base}/chat?id=${uuid}`);
    const message = page.locator('[data-search-op-id="msg:m1"]');
    await message.waitFor({timeout: 30000});
    const drawer = page.locator('.resources-drawer');
    const button = (scope, name) => scope.getByRole('button', {name, exact: true});
    const openFile = name => drawer.getByText(name, {exact: true}).click();
    const zoom = page.locator('.artifact-preview-dialog'), details = page.locator('.resource-info-body');
    const back = async () => { await button(zoom, '关闭附件预览').click(); await zoom.waitFor({state: 'hidden'}); };
    const closeDetails = async () => { await button(details, '关闭文件信息').click(); await details.waitFor({state: 'hidden'}); };
    async function open() {
      if (phone) {
        await button(page, '更多会话操作').click();
        await button(page.locator('.mobile-tool-actions'), '会话资源').click();
      } else await page.locator('.resources-entry').click();
      await drawer.locator('.resource-row').first().waitFor();
    }
    const ball = page.locator('.assistant-ball');
    const before = !phone && await ball.isVisible() ? await ball.boundingBox() : null;
    await open();
    assert.equal(backend.calls.find(r => r.path === `${root}/resources` && !r.query.overview).query.limit, '80');
    assert.equal(await drawer.getByRole('button', {name: /删除/}).count(), 0);
    assert.equal(await drawer.getByText('命令记录.log').count(), 0);
    assert.equal(await drawer.locator('.resources-panel').evaluate(el => el.scrollWidth - el.clientWidth), 0);
    assert.equal(await drawer.getByText('main.py').count(), 0);
    assert.equal(await drawer.locator('.resource-group').count(), 2);
    assert.equal(await button(drawer, '会话文件').getAttribute('aria-pressed'), 'true');
    assert.doesNotMatch(await drawer.locator('.resource-rows').innerText(), /轮|操作|修改|来源|工具日志/);
    assert.ok((await drawer.locator('.resource-meta').allTextContents()).every(line => /^\d\d:\d\d2\.0 KB$/.test(line)));
    await drawer.locator('img.ready').first().waitFor();
    if (before) {
      await page.waitForFunction(() => !document.querySelector('.resources-drawer').getAnimations().length);
      assert.deepEqual(await ball.boundingBox(), before, 'the drawer must not move the assistant');
    }
    assert.equal(backend.calls.filter(c => c.path.startsWith(root + '/resources/') && c.path.endsWith('/content')).length, 0);
    await button(drawer, '图片').click();
    await drawer.locator('.resource-photos img.ready').first().waitFor();
    assert.equal(await drawer.locator('.resource-row').count(), 42);
    assert.ok(!backend.calls.some(c => c.path.endsWith('r%3A49/thumbnail')), 'do not fetch offscreen thumbnails');
    const boxImage = page.locator('.resource-lightbox');
    await openFile('趋势.png');
    await boxImage.locator('.image-lightbox-img').waitFor();
    await button(boxImage, '放大图片').click();
    assert.match(await boxImage.locator('.image-lightbox-img').getAttribute('style'), /scale\(1\.25/);
    await button(boxImage, '下一张图片').click();
    await boxImage.getByText('时段.png', {exact: true}).waitFor();
    await button(boxImage, '文件信息和操作').click();
    await details.getByText('/tmp/时段.png').waitFor();
    await page.keyboard.press('Escape'); await details.waitFor({state: 'hidden'});
    assert.ok(await boxImage.isVisible());
    await button(boxImage, '关闭图片预览').click(); await boxImage.waitFor({state: 'hidden'});
    await drawer.locator('.resource-rows').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await drawer.locator('.resource-row').last().locator('img.ready').waitFor();
    const position = await drawer.locator('.resource-rows').evaluate(el => el.scrollTop);
    await drawer.locator('.resource-open').last().click(); await boxImage.locator('.image-lightbox-img').waitFor();
    await page.keyboard.press('Escape'); await boxImage.waitFor({state: 'hidden'});
    assert.equal(await drawer.locator('.resource-rows').evaluate(el => el.scrollTop), position);
    await button(drawer, '工具').click(); await drawer.getByText('临时文件.json').waitFor();
    await button(drawer, '项目').click();
    await openFile('main.py');
    await zoom.getByText(/记录后已更改/).waitFor();
    await button(zoom, '最近改动').click();
    await zoom.locator('pre').filter({hasText: '+return 1'}).waitFor();
    await button(zoom, '当前内容').click(); await zoom.getByText('return 3').waitFor();
    await back(); await openFile('moved.py');
    await zoom.getByText(/文件已经不在原来的位置/).waitFor();
    await zoom.locator('pre').filter({hasText: '+return 1'}).waitFor();
    await back(); await openFile('replaced.py');
    await zoom.getByText(/无法打开或下载/).waitFor();
    assert.equal(await zoom.locator('a[download]').count(), 0);
    await back(); await openFile('blocked.key');
    await details.getByText(/此记录无法打开/).waitFor();
    assert.equal(await details.locator('a[download]').count(), 0);
    await closeDetails();
    await drawer.getByRole('textbox').fill('发布');
    await drawer.getByText('发布旧清单-80.py', {exact: true}).waitFor();
    backend.conflict = phone;
    await button(drawer, '加载更多').click();
    if (phone) {
      // Even if the recovery request fails with another 409, never loop or retry the old cursor.
      await button(drawer, '重试').waitFor();
      assert.equal(await drawer.locator('.resource-row').count(), 0);
      backend.conflict = false;
      await button(drawer, '重试').click();
    }
    await drawer.getByText('发布新清单-1.py', {exact: true}).waitFor();
    assert.equal(await drawer.getByRole('textbox').inputValue(), '发布');
    assert.equal(await button(drawer, '项目').getAttribute('aria-pressed'), 'true');
    await button(drawer, '加载更多').click();
    await drawer.getByText('发布新清单-82.py', {exact: true}).waitFor();
    assert.equal(await drawer.locator('.resource-row').count(), 82);
    const cursors = backend.calls.filter(r => r.path === `${root}/resources` && r.query.q === '发布').map(r => r.query.cursor);
    assert.deepEqual(cursors, phone ? ['', 'old', '', '', 'new'] : ['', 'old', '', 'new']);
    await button(drawer, '清空搜索').click(); await button(drawer, '会话文件').click();
    await drawer.getByRole('textbox').fill('参数'); await openFile('参数.txt');
    await button(zoom, '文件信息和操作').click(); await details.waitFor();
    assert.equal(await button(details, '引用到输入框').count(), 0);
    await closeDetails(); await back(); await button(drawer, '清空搜索').click();
    await drawer.getByRole('textbox').fill('main.py');
    await drawer.locator('.resource-row').filter({hasText: 'main.py'}).locator('.details').click();
    assert.equal(await details.evaluate(el => el.scrollWidth - el.clientWidth), 0);
    await button(details, '定位来源').click();
    await page.locator('.search-hit-highlight').waitFor(); await drawer.waitFor({state: 'hidden'});
    await button(page, '返回原位置').click();
    await open(); await openFile('运行小结.md');
    await zoom.locator('.artifact-preview-document').getByText(/已交付文本/).waitFor();
    assert.ok((await zoom.boundingBox()).width >= width * .75);
    assert.equal(await zoom.locator('.artifact-preview-tabs').count(), 1);
    await button(zoom, '最近改动').click(); await zoom.locator('pre').filter({hasText: '+return 1'}).waitFor();
    await button(zoom, '文档预览').click();
    await zoom.getByText(/原文件已更改或不存在/).waitFor();
    await zoom.getByRole('link', {name: '下载会话副本'}).waitFor();
    await back();
    const more = button(drawer, '更多操作：运行小结.md');
    await more.click(); await button(details, '复制路径').click();
    await page.getByText('路径已复制').waitFor(); await details.waitFor({state: 'hidden'});
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), reportPath);
    await more.click();
    const [download] = await Promise.all([page.waitForEvent('download'), details.getByRole('link', {name: '下载'}).click()]);
    assert.ok(download.url().endsWith(`${root}/resources/r%3A0/content?download=1`));
    await button(details, '引用到输入框').click(); await drawer.waitFor({state: 'hidden'});
    await page.locator('.reference-editor-content').filter({hasText: reportPath}).first().waitFor();
    if (phone) {
      await open();
      await page.waitForFunction(() => !document.querySelector('.resources-drawer').getAnimations().length);
      const r = await drawer.locator('header').boundingBox();
      await page.mouse.move(35, r.y + 24); await page.mouse.down();
      for (const d of [10, 55, 170]) await page.mouse.move(35, r.y + 24 + d);
      assert.ok((await drawer.boundingBox()).y > r.y + 140);
      await page.mouse.up(); await drawer.waitFor({state: 'hidden'});
    }
    const go = id => page.evaluate(conversationUuid => window.dispatchEvent(new CustomEvent('openbear:open-conversation', {detail: {conversationUuid}})), id);
    await open(); await openFile('运行小结.md'); await zoom.locator('.artifact-preview-document').waitFor();
    await go(other); await drawer.waitFor({state: 'hidden'}); await zoom.waitFor({state: 'hidden'});
    assert.equal(await drawer.locator('.resource-row').count(), 0);
    await go(uuid); await message.waitFor();
    async function menu(id, action) {
      const row = page.locator(`[data-tree-id="recent:${id}"]`);
      if (phone) {
        if (!await row.isVisible()) await button(page, '打开导航').first().click();
        await row.locator('.tree-touch-more').click();
      } else await row.click({button: 'right'});
      await page.getByRole('menuitem', {name: action, exact: true}).click();
    }
    await menu(other, '查看资源'); await drawer.locator('.resource-empty').waitFor();
    await button(drawer, '关闭资源面板').click(); await drawer.waitFor({state: 'hidden'});
    const box = page.locator('.conversation-delete-box'), checkbox = box.getByRole('checkbox');
    for (const state of ['none', 'error']) {
      backend.preview = state;
      await menu(uuid, '删除会话'); await box.waitFor();
      assert.equal(await checkbox.count(), 0);
      if (state === 'error') await box.getByText(/仅删除会话/).waitFor();
      await button(box, '取消').click(); await box.waitFor({state: 'hidden'});
    }
    const deletions = () => backend.calls.filter(r => r.method === 'DELETE' || r.path === '/api/conversations/batch');
    const previews = () => backend.calls.filter(r => r.path.endsWith('/cleanup-preview'));
    const cleanupRows = box.locator('.cleanup-row');
    assert.equal(deletions().length, 0);

    // Expiry while inspecting details must invalidate the old scope, even if refreshing fails.
    backend.preview = 'paged';
    await menu(uuid, '删除会话'); await button(box, '明细').click();
    backend.expirePage = true; backend.preview = 'error';
    await button(box, '加载更多').click();
    await box.getByText(/未能更新清单/).waitFor();
    assert.equal(await button(box, '删除').isDisabled(), true);
    assert.equal(await cleanupRows.count(), 0);
    backend.preview = 'paged';
    await button(box, '重试').click();
    await cleanupRows.filter({hasText: '清单2/1/结果.txt'}).waitFor();
    await button(box, '取消').click(); await box.waitFor({state: 'hidden'});
    assert.equal(deletions().length, 0);

    async function expireOnConfirmation(ids) {
      const batch = ids.length > 1, before = deletions().length;
      backend.preview = 'paged';
      if (batch) await button(page.locator('.selection-bar'), '删除').click();
      else await menu(uuid, '删除会话');
      await checkbox.waitFor();
      assert.ok(await checkbox.isChecked());
      assert.equal(await cleanupRows.count(), 0);
      assert.deepEqual(previews().at(-1).body, {conversationIds: ids});
      const tokens = Object.fromEntries(ids.map(id => [id, `v${backend.revision}:${id}`]));
      await button(box, '明细').click();
      assert.equal(await cleanupRows.count(), 200);
      await button(box, '加载更多').click();
      await cleanupRows.filter({hasText: `清单${backend.revision}/206/结果.txt`}).waitFor();
      assert.equal(await cleanupRows.count(), 206);
      assert.equal(await button(box, '加载更多').count(), 0);
      assert.deepEqual(previews().at(-1).body, {conversationIds: ids, tokens, offset: 200});
      assert.deepEqual(Object.keys(previews().at(-1).body.tokens), [...ids].reverse(), 'preserve snapshot grouping order');
      assert.equal(await box.locator('.cleanup-list').evaluate(el => el.scrollWidth - el.clientWidth), 0);
      backend.expireDelete = true;
      backend.preview = 'all'; // new preview has fewer items and different tokens
      const oldDialog = await box.elementHandle();
      await button(box, '删除').click();
      await oldDialog.waitForElementState('hidden');
      await box.getByText(/清理清单已失效/).waitFor();
      assert.equal(deletions().length, before + 1, 'never resubmit deletion automatically');
      const attempt = deletions().at(-1);
      if (batch) assert.deepEqual(attempt.body, {action: 'delete', conversationIds: ids, cleanupTokens: tokens});
      else assert.deepEqual(attempt.query, {cleanupToken: tokens[uuid]});
      assert.deepEqual(previews().at(-1).body, {conversationIds: ids});
      assert.ok(await checkbox.isChecked());
    }
    await expireOnConfirmation([uuid]);
    assert.ok(await checkbox.isChecked());
    assert.equal(await box.locator('.cleanup-row').count(), 0);
    await box.getByText(/预计释放/).waitFor();
    await button(box, '明细').click(); await box.locator('.cleanup-row').filter({hasText: '临时文件.json'}).waitFor();
    if (phone) { await checkbox.uncheck(); await box.getByText(/仅删除会话/).waitFor(); }
    await button(box, '删除').click(); await box.waitFor({state: 'hidden'});
    await page.getByText(phone ? /会话已删除/ : /项清理失败/).waitFor();
    assert.equal(deletions().length, 2);
    assert.deepEqual(deletions().at(-1).query, phone ? {} : {cleanupToken: `token:${uuid}`});
    await menu(uuid, '多选');
    await page.locator(`[data-tree-id="recent:${other}"] .tree-check`).click();
    await expireOnConfirmation([uuid, other]);
    await button(box, '明细').click();
    assert.equal(await box.locator('.cleanup-row').count(), 6);
    if (!phone) await checkbox.uncheck();
    await button(box, '删除').click();
    await page.getByText(phone ? /跳过 2 项/ : /已删除 2 个会话/).waitFor();
    assert.equal(deletions().length, 4);
    const {body} = deletions().at(-1);
    assert.deepEqual(body.cleanupTokens, phone ? {[uuid]: `token:${uuid}`, [other]: `token:${other}`} : undefined);
    assert.deepEqual(errors, []);
  });
});
