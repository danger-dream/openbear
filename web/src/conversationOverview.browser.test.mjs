import test from 'node:test';
import assert from 'node:assert/strict';
import playwright from './testing/playwright.cjs';
import {startBrowserTestServer} from './browserTestServer.mjs';
import {createToolFileBackend, uuid} from './toolFileOpenFixture.mjs';

const {chromium} = playwright;
const other = '2f21beaa-702a-4748-99e0-2aeab4c6162e';
const root = `/api/conversations/${uuid}`;
const app = {appId: 'travel', version: 1, latest: 1, title: '大理两日行程地图', trusted: true, view: 'html', html: '<p>龙龛码头 · 才村</p>', snapshot: 'map1'};
function sample() {
  const base = createToolFileBackend(), recent = base.handle({path: '/api/conversation-tree/status'}).json.recentItems;
  recent[0].title = '大理周末慢游计划';
  recent[0].lastInteractionAtMs = Date.now();
  recent.push({...recent[0], id: other, conversationUuid: other, title: '项目笔记', lastInteractionAtMs: Date.now() - 5000000});
  const data = base.handle({path: `${root}/state`}).json;
  data.conversation.title = recent[0].title;
  data.operations = [data.operations[0], data.operations[1], data.operations.at(-1)];
  for (const op of data.operations) op.createdAtMs = op.updatedAtMs = op.terminalAtMs = Date.now() - 10000 + op.displaySeq * 50;
  data.operations[1].payload.text = '周末想去大理待两天，沿洱海骑车，再逛逛古城，帮我排个轻松点的路线。';
  data.operations[2].payload.text = '建议住在古城西边，**第一天看海，第二天看山**。\n\n### 第一天 · 沿着洱海慢慢骑\n\n从龙龛码头出发，顺着生态廊道往北骑。路上喜欢哪片水杉林就停一停，骑到才村吃午饭。\n\n### 第二天 · 从苍山脚下走回古城\n\n上午去三月街附近吃碗饵丝，到苍山脚下散步，下午留出返程时间。';
  const fileId = 'ae5edcc0-711a-4531-b71e-bcda3d7803c0';
  const file = `${root}/artifacts/${fileId}`;
  data.operations[2].payload.text += `\n\n[行程单.md](${file}/content)`;
  data.operations[2].payload.presentations = [{...app, displayId: 'map1', intent: 'inline'}];
  data.pinnedApps = [];
  const leaves = ['整理沿途休息点', '选定骑行终点', '汇总两日出行清单', '安排古城散步路线', '规划洱海西岸骑行路线'].map((title, i) => ({
    number: `1.${i+1}`, title, status: ['doing','ask','todo','done','done'][i], children: [], revision: 1, statusReason: i === 1 ? '骑到才村，还是继续到磻溪？' : '',
  }));
  const memories = ['旅行偏好 · 慢节奏，少赶路', '住宿选在大理古城西侧', '周日下午返程'].map((name, i) => ({
    scopeType: 'conversation', name, body: '每天只安排一个主要活动。', revision: 1, conversationUuid: uuid, memoryUuid: `memo${i}`, autoReinjectCatalog: true,
  }));
  const notes = ['骑到才村吃午饭，沿着湖边散步。', '记得带上相机和备用电池。'].map((content, i) => ({
    content, noteUuid: `note${i}`, scope: 'session', conversationUuid: uuid, opId: i ? '' : 'msg:m1', turnNumber: 1,
  }));
  const globalSheets = [{sheetUuid: 'global', title: '出行', notes: [{scope: 'global', noteUuid: 'g', content: '下载离线地图'}]}];
  const ok = json => ({status: 200, json: {ok: true, ...json}});
  const reads = [];
  const prior = {...app, appId: 'prior', title: '历史骑行里程表', snapshot: 'route1', html: '<p>往返 16 公里</p>'};
  return {socket: base.socket, reads, handle(request) {
    const {path, body, method, query} = request;
    const resource = `${root}/resources/${fileId}`;
    if (path === file || path === resource) return ok({artifact: {conversationUuid: uuid, artifactUuid: fileId, fileName: '行程单.md', mimeType: 'text/markdown',
      source: path === resource ? 'resource' : 'artifact', sizeBytes: 32, snapshot: true,
      contentUrl: `${path}/content`, downloadUrl: `${path}/content?download=1`}});
    if ([`${file}/content`, `${resource}/content`].includes(path)) return {status: 200, headers: {'content-type': 'text/markdown; charset=utf-8'}, body: '# 假日骑行清单'};
    if (path === `${root}/resources`) {
      reads.push(query);
      if (query.cursor) return ok({view: 'files', total: 3, items: [
        {id: 'earlier', fileName: '上周的路线.txt', group: 'generated', canOpen: true, operationId: 'msg:before', turnUuid: 'before'},
      ]});
      return ok({view: 'files', total: 3, nextCursor: 'older', items: [
        {id: fileId, fileName: '行程单.md', path: 'workspace/artifacts/行程单.md', group: 'generated', canOpen: true, snapshot: true},
        {id: 'photo', fileName: '洱海.png', image: true, group: 'uploaded', canOpen: true, createdAt: 2000},
      ], apps: query.overview ? [
        {appId: app.appId, title: app.title},
        {appId: prior.appId, title: prior.title, operationId: 'presentation:prior', turnUuid: 'prior', createdAt: 1000},
      ] : undefined});
    }
    if (path === `${root}/resources/photo/thumbnail`) return base.handle({path: `${root}/operations/tool%3Acall-read/file/content`});
    if (path === `${root}/operations/msg%3Abefore/window`) return ok({operations: [
      {...data.operations[1], opId: 'msg:before', displaySeq: 1, turnUuid: 'before', turnId: 'before', runRootTurnId: 'before',
        runId: 'before', targetId: 'before', payload: {text: '上周已上传路线文件。'}},
    ]});
    if (path === `${root}/state`) return ok(data);
    if (path === `/api/conversations/${other}/state`) return ok({conversationUuid: other, conversation: recent[1], operations: [], messages: [], pinnedApps: []});
    if (path === '/api/settings') return ok({values: {'ui.notesEnabled': true, 'assistant.enabled': true}});
    if (path === `${root}/work-items`) return ok({tasks: [{number: '1', title: '周末行程', status: 'in_progress', children: leaves, top: true}], running: true, focus: {numbers: ['1']}});
    if (path === `${root}/work-items/1.2`) return ok({item: {...leaves[1], events: [{source: {opId: 'msg:m1'}}]}});
    if (path === `${root}/task-memories`) return ok({items: memories, activeTotal: memories.length, total: memories.length});
    if (path === `${root}/task-memories/memo0`) {
      if (method === 'PATCH') Object.assign(memories[0], body, {revision: 2});
      return ok({memory: memories[0]});
    }
    if (path === '/api/notes' && method === 'POST') {
      const note = {...body, noteUuid: 'added'};
      notes.unshift(note);
      return ok({note});
    }
    if (path === '/api/notes') return ok({globalSheets, sessionNotes: query.conversationUuid === uuid ? notes : []});
    if (path === '/api/inner-apps') return ok({doc: body.appId === prior.appId ? prior : app, apps: [app], versions: [app], pinned: []});
    return base.handle(request);
  }};
}

test('conversation overview: live sections, stored layout, split handoff and phone isolation', {skip: !chromium, timeout: 120000}, async t => {
  const fixture = await startBrowserTestServer(t, {name: 'conversation-overview', entries: ['/src/main.js', '/src/App.vue'], plugins: []});
  const browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
  t.after(async () => { try { await browser.close(); } finally { await fixture.close(); } });
  const page = await browser.newPage({viewport: {width: 1440, height: 900}}), backend = sample(), errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => window === top && localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed'));
  await page.route('**/api/**', route => {
    const req = route.request(), url = new URL(req.url());
    return route.fulfill(backend.handle({path: url.pathname, query: Object.fromEntries(url.searchParams), method: req.method(), body: req.postDataJSON()}));
  });
  await page.routeWebSocket('**/api/**', backend.socket);
  await page.goto(`${fixture.base}/chat?id=${uuid}`, {timeout: 30000});
  const panel = page.locator('.session-overview'), button = (name, area = panel) => area.getByRole('button', {name, exact: true});
  const close = () => button('收起会话概览').click();
  const open = () => button('展开会话概览', page).click();
  const back = () => button('返回会话概览').click();
  await panel.locator('[data-memory=memo0]').waitFor({timeout: 30000});
  await panel.getByText(app.title, {exact: true}).waitFor();
  assert.equal(await panel.locator('.ov-group').count(), 4);
  const files = panel.locator('[data-section=files]');
  await files.getByText('洱海.png', {exact: true}).scrollIntoViewIfNeeded();
  await files.locator('.product img.ready').waitFor();
  assert.equal(await files.locator('.ov-fold small').innerText(), '5');
  assert.equal(await files.locator('.product').count(), 3);
  assert.equal(backend.reads.length, 1);
  assert.equal(backend.reads[0].view, 'files');
  assert.equal(backend.reads[0].overview, '1');
  for (const [selector, main] of [['.product:has(.ov-icon)', '.ov-row'], ['.note-row:has(.ov-icon)', '.note-preview'], ['.ov-heading', '.ov-fold']]) {
    const row = panel.locator(selector).first();
    for (const part of [main, '.ov-icon']) {
      await row.locator(part).first().hover();
      await row.evaluate(async el => Promise.all(el.getAnimations({subtree: true}).filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {}))));
      const paint = await row.evaluate((el, primary) => {
        const main = el.querySelector(primary), side = el.querySelector('.ov-icon');
        const r = el.getBoundingClientRect(), a = main.getBoundingClientRect(), b = side.getBoundingClientRect();
        return [getComputedStyle(el).backgroundColor, getComputedStyle(main).backgroundColor, r.left <= a.left && a.right <= b.left && b.right <= r.right];
      }, main);
      assert.notEqual(paint[0], 'rgba(0, 0, 0, 0)', `${selector}: the whole record owns the background`);
      assert.deepEqual(paint.slice(1), ['rgba(0, 0, 0, 0)', true], `${selector}: separate controls, one background`);
    }
  }
  assert.equal((await page.locator('.conversation-timeline-shell').boundingBox()).width, 752);
  const ball = await page.locator('.assistant-ball').boundingBox();
  const editor = await page.locator('.composer-box').boundingBox();
  assert.ok(editor.x + editor.width <= ball.x, 'assistant clears the composer');
  assert.equal(await panel.locator('.task-progress').getAttribute('aria-valuenow'), '2');
  await panel.getByText('选定骑行终点').click();
  await panel.getByText('骑到才村，还是继续到磻溪？').waitFor();
  await button('在对话中答复').click();
  await page.locator('.reference-editor-content').getByText(/关于 #1.2 选定骑行终点/).waitFor();
  await back();
  // The desktop shell leaves hidden Element dialogs in the document.
  await page.evaluate(() => document.documentElement.classList.add('obd', 'obd-pc'));
  const region = el => getComputedStyle(el).webkitAppRegion;
  assert.equal(await panel.locator('.ov-top').evaluate(region), 'drag');
  assert.equal(await panel.locator('.ov-top button').first().evaluate(region), 'no-drag');
  await panel.locator('[data-memory=memo0]').click();
  await button('编辑').click();
  await page.locator('#task-memory-body').fill('午后留出散步时间。');
  assert.equal(await panel.locator('.ov-top').evaluate(region), 'no-drag');
  await page.evaluate(() => document.documentElement.classList.remove('obd', 'obd-pc'));
  await button('保存', page.locator('.task-memory-editor')).click();
  await panel.getByText('午后留出散步时间。').waitFor();
  await back();
  await button('新增便签').click();
  await panel.locator('textarea').fill('带上帽子');
  await button('保存').click();
  await panel.getByText('带上帽子').waitFor();
  await panel.getByText('行程单.md', {exact: true}).click();
  const preview = page.locator('.artifact-preview-dialog');
  await preview.getByText('假日骑行清单', {exact: true}).first().waitFor();
  await button('关闭附件预览', preview).click();
  await preview.waitFor({state: 'hidden'});
  await button('查看更多（2）', files).click();
  await files.getByText('上周的路线.txt').waitFor();
  assert.equal(backend.reads.at(-1).cursor, 'older');
  assert.equal(await files.locator('.product').count(), 5);
  assert.equal(await files.getByText('行程单.md', {exact: true}).count(), 1);
  assert.equal(await files.getByText(app.title, {exact: true}).count(), 1);
  await button('定位来源消息：历史骑行里程表', files).waitFor();
  assert.equal(await page.locator('[data-search-op-id="msg:before"]').count(), 0);
  const beforeLocate = backend.reads.length;
  await button('定位来源消息：上周的路线.txt', files).click();
  await page.locator('.search-hit-highlight[data-search-op-id="msg:before"]').waitFor();
  assert.equal(backend.reads.length, beforeLocate, 'seeking a history window reuses the current product index');
  await button('更多操作：行程单.md', files).click();
  const details = page.locator('.resource-info-body');
  await details.getByText('下载', {exact: true}).waitFor();
  await button('引用到输入框', details).click();
  await page.locator('.reference-editor-content').getByText(/workspace\/artifacts\/行程单.md/).waitFor();
  await button('打开完整会话资源', files).click();
  await button('关闭资源面板', page).click();
  await files.getByText('历史骑行里程表').click();
  await page.locator('.ia-pane.split .ia-id').getByText('历史骑行里程表').waitFor();
  await button('关闭右栏', page.locator('.ia-pane')).click();
  await panel.waitFor();
  await panel.getByText(app.title, {exact: true}).click();
  await page.locator('.ia-pane.split').waitFor();
  await panel.waitFor({state: 'hidden'});
  await button('关闭右栏', page.locator('.ia-pane')).click();
  await panel.waitFor();
  await panel.locator('[data-section=memory] .ov-fold').click();
  await files.locator('.ov-fold').click();
  await close();
  const beforeReload = backend.reads.length;
  await page.reload({timeout: 30000});
  await open();
  await panel.locator('[data-memory=memo0]').waitFor({state: 'hidden'});
  assert.equal(backend.reads.length, beforeReload, 'closed or folded history stays idle');
  await files.locator('.ov-fold').click();
  await files.getByText('洱海.png', {exact: true}).scrollIntoViewIfNeeded();
  await files.locator('.product img.ready').waitFor();
  assert.equal(backend.reads.length, beforeReload + 1);
  assert.equal(await panel.locator('[data-section=memory] .ov-fold').getAttribute('aria-expanded'), 'false');
  await panel.locator('[data-section=memory] .ov-fold').click();
  await page.locator('.recent-list').getByText('项目笔记', {exact: true}).last().click();
  await page.waitForURL(`**/chat?id=${other}`);
  await panel.getByText('暂无会话记忆').waitFor();
  await files.getByText('暂无会话产物').waitFor();
  assert.doesNotMatch(await panel.innerText(), /才村|带上帽子|周末行程|慢节奏|大理|洱海|历史骑行/);
  await page.setViewportSize({width: 1180, height: 740});
  await panel.waitFor({state: 'hidden'});
  const width = async () => (await page.locator('.conversation-column').boundingBox()).width;
  const before = await width();
  await open();
  await page.locator('.session-overview.is-floating').waitFor();
  assert.equal(await width(), before);
  await page.keyboard.press('Escape');
  await panel.waitFor({state: 'hidden'});
  await open();
  await panel.waitFor();
  await page.setViewportSize({width: 390, height: 844});
  await panel.waitFor({state: 'detached'});
  await page.locator('.mobile-notes-button').waitFor();
  assert.deepEqual(errors, []);
});
