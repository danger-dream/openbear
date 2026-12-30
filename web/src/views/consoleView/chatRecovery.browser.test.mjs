import assert from 'node:assert/strict';
import test from 'node:test';
import playwright from '../../testing/playwright.cjs';
import {startBrowserTestServer} from '../../browserTestServer.mjs';
import {createToolFileBackend, uuid} from '../../toolFileOpenFixture.mjs';

const {chromium} = playwright;
const base = `/api/conversations/${uuid}`;
const visibility = {conversationUuid: uuid, revision: 0, hiddenIds: [], items: []};
const original = createToolFileBackend().handle({path: `${base}/state`}).json.operations;
function history(n) {
  return Array.from({length: n}, (_, i) => [original[0], original[1], original.at(-1)].map((op, k) => {
    const seq = 3 * i + 1 + k, turn = `t${i + 1}`;
    return {...op, opId: ['run:', 'q:', 'a:'][k] + turn, revision: 1, operationOrder: seq, displaySeq: seq,
      turnUuid: turn, turnId: turn, runRootTurnId: turn, targetId: turn, runId: turn,
      transcriptMessageIds: [seq], createdAtMs: seq * 1000, updatedAtMs: seq * 1000, terminalAtMs: seq * 1000,
      payload: {...op.payload, text: `${k === 1 ? '需求' : '结论'}-${i + 1}-`, turnId: turn, runId: turn, transcriptMessageIds: [seq]}};
  })).flat();
}

async function open(t, browser, origin, {desktop = false, failOnce = false} = {}) {
  const backend = createToolFileBackend(), errors = [];
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'});
  const model = {page, ops: history(200), navReads: 0, fileReads: 0, files: [], memories: 1, before: [], connections: 0};
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(native => {
    localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed');
    if (native) window.obd = {platform: 'linux'};
  }, desktop);
  await page.routeWebSocket('**/api/**', socket => {
    if (new URL(socket.url()).pathname !== `${base}/ws`) return backend.socket(socket);
    model.socket = socket;
    model.connections++;
    model.send = data => socket.send(JSON.stringify(data));
    socket.onMessage(text => { if (JSON.parse(text).type === 'ping') model.send({type: 'pong'}); });
    model.onConnect?.();
    model.send({type: 'bootstrap', messageVisibility: visibility, frameSeq: model.frameSeq ?? model.ops.length});
  });
  await page.route('**/api/**', route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname, {ops} = model;
    const ok = data => route.fulfill({json: {ok: true, ...data}});
    const chunk = end => {
      const start = Math.max(0, end - 201);
      return {operations: ops.slice(start, end), hasMoreBefore: start > 0, nextBeforeDisplaySeq: start ? start + 1 : null};
    };
    if (path === `${base}/state`) return ok({...backend.handle({path}).json, ...chunk(ops.length), frameSeq: model.frameSeq ?? ops.length, messageVisibility: visibility});
    if (path === `${base}/operations`) {
      const cursor = Number(url.searchParams.get('beforeDisplaySeq'));
      model.before.push(cursor);
      return ok(chunk(cursor - 1));
    }
    if (path === `/api/reference-history/${uuid}`) {
      model.navReads++;
      if (failOnce && model.navReads === 1) return route.fulfill({status: 503, json: {ok: false}});
      return ok({view: 'navigation', conversationUuid: uuid, items: ops.filter(op => op.opType === 'user_message')
        .map(op => ({opId: op.opId, label: op.payload.text, displaySeq: op.displaySeq}))});
    }
    if (path.endsWith('/window')) {
      const opId = decodeURIComponent(path.split('/').at(-2));
      const i = ops.findIndex(op => op.opId === opId);
      if (i < 0) return route.fulfill({status: 404, json: {ok: false, error: 'operation_not_found'}});
      const start = Math.max(0, Math.floor((i - 19) / 3) * 3);
      return ok({operations: ops.slice(start, Math.ceil((i + 21) / 3) * 3), nextBeforeDisplaySeq: start + 1});
    }
    if (path.endsWith('/suffix')) {
      assert.equal(req.method(), 'GET', 'preview only; this fixture never deletes');
      return ok({turnCount: 200, version: 'v1'});
    }
    if (path === `${base}/resources`) {
      model.fileReads++;
      return ok({view: 'files', items: model.files, total: model.files.length});
    }
    if (path === `${base}/task-memories`) return ok({total: model.memories, activeTotal: model.memories, items: []});
    const result = backend.handle({path, query: Object.fromEntries(url.searchParams)});
    if (path === '/api/auth/session') result.json.chatId = 42;
    return route.fulfill(result);
  });
  model.hide = hidden => page.evaluate(value => {
    Object.defineProperty(document, 'hidden', {configurable: true, value});
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: value ? 'hidden' : 'visible'});
    document.dispatchEvent(new Event('visibilitychange'));
    if (!value) window.dispatchEvent(new Event('focus'));
  }, hidden);
  await page.goto(`${origin}/chat?id=${uuid}`);
  const nav = page.locator('.turn-minimap');
  model.heading = nav.locator('.turn-nav-heading');
  await model.heading.filter({hasText: failOnce ? '仅显示已加载的' : '共 200 轮'}).waitFor();
  model.seek = async i => {
    await nav.locator('.turn-minimap-rail').hover();
    await nav.getByRole('searchbox').fill(`需求-${i}-`);
    await nav.locator('.turn-nav-row').click();
    await page.locator(`[data-search-op-id="q:t${i}"]`).waitFor();
  };
  model.up = async () => {
    await page.waitForTimeout(500); // end the programmatic scroll guard before simulating user input
    await page.locator('.console-scroll').first().hover();
    await page.mouse.wheel(0, -50000);
    await page.waitForTimeout(400);
  };
  return model;
}

function progress(model, count, completed = true) {
  const [run, prompt, answer] = history(201).slice(-3);
  const start = {...run, action: 'start', lifecycle: 'active', status: 'running', payload: {...run.payload, status: 'running'}};
  const tools = Array.from({length: count}, (_, i) => ({...original[4], opId: `tool:resume${i}`, revision: 1,
    turnId: run.turnId, turnUuid: run.turnId, runId: run.runId, runRootTurnId: run.turnId, displaySeq: 603 + i,
    payload: {...original[4].payload, toolCallId: `resume${i}`, runId: run.runId, previewArguments: JSON.stringify({description: `检查文件 ${i}`})}}));
  answer.displaySeq += count;
  run.revision = 2;
  model.ops.push(completed ? run : start, prompt, ...tools, ...(completed ? [answer] : []));
  const frames = [start, prompt, ...tools, ...(completed ? [answer, run] : [])];
  model.frameSeq = 600 + frames.length;
  return () => frames.forEach((op, i) => model.send({type: 'frame', frame: {action: 'end', ...op, frameSeq: 601 + i}}));
}

const report = {id: 'f1.aaaaaaaaaaaaaaaaaaaa', fileName: 'report.txt', group: 'generated', kind: 'write',
  path: '/tmp/report.txt', canOpen: true, operationId: 'tool:report', turnUuid: 't17', createdAt: 1};

test('real chat: state recovery and disjoint history windows', {skip: !chromium, timeout: 200000}, async t => {
  const server = await startBrowserTestServer(t, {name: 'chat-recovery', plugins: [], entries: ['/src/main.js', '/src/App.vue']});
  const browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
  t.after(async () => { await browser.close(); await server.close(); });
  const start = (t, options) => open(t, browser, server.base, options);
  await t.test('the first distant prompt previews all roots, not just mounted turns', async t => {
    const {page, seek} = await start(t);
    await seek(1);
    const first = page.locator('.timed-row-user').first();
    await first.locator('.message-user').hover();
    await first.getByRole('button', {name: '从此处重来'}).click();
    assert.match(await page.locator('.el-message-box__message').innerText(), /共 200 轮/);
    await page.getByRole('button', {name: '取消', exact: true}).last().click();
  });
  await t.test('paging above a seek cannot advance the original tail cursor', async t => {
    const {page, seek, up, before} = await start(t);
    for (const button of ['返回原位置', '最新消息']) {
      before.length = 0;
      await seek(100);
      await up();
      await page.getByRole('button', {name: button, exact: true}).click();
      await up(); await up();
      const ids = await page.locator('.timed-row-user').evaluateAll(rows => rows.map(row => row.dataset.searchOpId));
      assert.deepEqual(ids, Array.from({length: 200}, (_, i) => `q:t${i + 1}`));
      assert.equal(before[1], 400);
      if (button === '返回原位置') await page.reload();
    }
  });
  await t.test('disjoint resync tail refreshes the directory and fills the gap on upward scroll', async t => {
    const model = await start(t);
    model.ops = history(320);
    model.send({type: 'resync_required', afterFrameSeq: 600, frameSeq: 960});
    await model.page.locator('[data-search-op-id="q:t320"]').waitFor();
    await model.up();
    assert.equal(await model.heading.innerText(), '共 320 轮');
    assert.deepEqual(model.before, [760]);
    await model.seek(201);
  });
  await t.test('overflow replaces the directory from the authoritative snapshot, not a truncated replay', async t => {
    const model = await start(t);
    model.onConnect = () => {
      model.ops = history(1230);
      model.frameSeq = 600;
      // 1030 complete runs, 4120 frames, above the 4096-frame handshake cap.
      for (let i = 600; i < model.ops.length; i += 3) {
        const [run, question, answer] = model.ops.slice(i, i + 3);
        const send = op => model.send({type: 'frame', frame: {action: 'end', ...op, frameSeq: ++model.frameSeq}});
        send({...run, action: 'start', status: 'running', lifecycle: 'active', payload: {...run.payload, status: 'running'}});
        send(question); send(answer);
        run.revision = 2;
        send(run);
      }
    };
    await model.socket.close({code: 1013});
    await model.page.locator('[data-search-op-id="q:t1230"]').waitFor({timeout: 25000});
    await model.heading.filter({hasText: '共 1230 轮'}).waitFor();
    await model.seek(201);
  });
  await t.test('transient directory error retries after reconnect without a reload', async t => {
    const model = await start(t, {failOnce: true});
    await model.socket.close({code: 1013});
    await model.heading.filter({hasText: '共 200 轮'}).waitFor();
    assert.equal(model.navReads, 2);
  });
  await t.test('one complete replayed turn refreshes generated files and locates a folded old tool', async t => {
    const model = await start(t), {page} = model;
    const files = page.locator('.session-overview [data-section=files]');
    await files.getByText('暂无会话产物').waitFor();
    const prior = model.ops[49];
    model.ops[50] = {...original[3], opId: report.operationId, displaySeq: 51, turnUuid: 'child', turnId: 'child', runRootTurnId: prior.turnId};
    model.onConnect = () => {
      model.files = [report];
      const [run, prompt, answer] = history(201).slice(-3);
      const write = {...original[3], revision: 1, turnId: run.turnId, turnUuid: run.turnId,
        runRootTurnId: run.turnId, opId: 'tool:generated', displaySeq: 603};
      answer.displaySeq++;
      model.ops.push(run, prompt, write, answer);
      const start = {...run, action: 'start', status: 'running', lifecycle: 'active', payload: {...run.payload, status: 'running'}};
      run.revision = 2;
      model.frameSeq = 605;
      [start, prompt, write, answer, run].forEach((op, i) => model.send({type: 'frame', frame: {action: 'end', ...op, frameSeq: 601 + i}}));
    };
    await model.socket.close({code: 1013});
    await files.getByText('report.txt').waitFor();
    assert.equal(model.fileReads, 2);
    await files.getByRole('button', {name: '更多操作：report.txt'}).click();
    await page.getByRole('button', {name: '定位来源', exact: true}).click();
    await page.locator('[data-search-op-id="q:t17"].search-hit-highlight').waitFor();
  });
  await t.test('OBd reveals the reconnect gap in bounded steps, folds once and does not replay on focus', async t => {
    const model = await start(t, {desktop: true}), {page} = model;
    await page.emulateMedia({reducedMotion: 'no-preference'});
    await model.hide(true);
    model.onConnect = progress(model, 16);
    await page.evaluate(() => {
      window.paints = [];
      function sample() {
        const tail = document.querySelector('[data-search-op-id="q:t201"]')?.closest('.turn-block');
        const count = tail?.querySelectorAll('.conversation-process').length || 0;
        const done = !!tail?.querySelector('[data-search-op-id="a:t201"]');
        if ((count || done) && window.paints.at(-1)?.count !== count) window.paints.push({count, at: performance.now()});
        if (!done) requestAnimationFrame(sample);
        else window.arrived = performance.now();
      }
      requestAnimationFrame(sample);
    });
    await model.hide(false);
    const answer = page.locator('[data-search-op-id="a:t201"]');
    await answer.waitFor({timeout: 6500});
    await page.waitForFunction(() => window.arrived);
    const {paints, arrived} = await page.evaluate(() => ({paints: window.paints, arrived: window.arrived}));
    assert.ok(paints.length >= 3 && paints.length <= 8, JSON.stringify(paints));
    assert.ok(paints[0].count > 0 && paints[0].count < 16);
    assert.ok(arrived - paints[0].at < 3200, JSON.stringify(paints));
    const block = page.locator('.turn-block').last();
    await block.locator('.work-heading[aria-expanded=false]').waitFor();
    await block.locator('.conversation-process').first().waitFor({state: 'detached'});
    model.onConnect = null;
    await model.hide(true); await model.hide(false);
    await page.waitForTimeout(350);
    assert.equal(await answer.count(), 1);
    assert.equal(await block.locator('.conversation-process').count(), 0);
    assert.equal(await page.locator('.scroll-bottom-button').count(), 0);
  });
  await t.test('a fresh HTTP snapshot can catch up without socket replay and a confirmation takes priority', async t => {
    const model = await start(t), {page} = model;
    await page.emulateMedia({reducedMotion: 'no-preference'});
    await model.hide(true);
    progress(model, 8, false);
    await model.hide(false);
    const jump = page.getByRole('button', {name: '回到最新消息', exact: true});
    await page.locator('[data-search-op-id="q:t201"]').waitFor();
    const partial = await page.locator('.turn-block').last().locator('.conversation-process').count();
    assert.ok(partial > 0 && partial < 8, `expected a partial group, saw ${partial} rows`);
    await jump.waitFor({timeout: 3500});
    model.send({type: 'web_confirmation', confirmations: [{confirmationId: 'resume', action: 'prompt', title: '确认恢复', revision: 1}]});
    await page.getByRole('textbox', {name: '确认恢复', exact: true}).waitFor({timeout: 1500});
    await jump.waitFor({state: 'hidden', timeout: 1000});
    assert.equal(await page.locator('.turn-block').last().locator('.conversation-process').count(), 8);
  });
  await t.test('a connected web tab holds its last paint until return, then jumps to the latest live row on demand', async t => {
    const model = await start(t), {page} = model;
    await page.emulateMedia({reducedMotion: 'no-preference'});
    const send = progress(model, 1, false);
    send();
    const block = page.locator('.turn-block').last();
    await block.getByText('检查文件 0', {exact: true}).waitFor();
    await model.hide(true);
    const append = i => {
      const tool = model.ops[602];
      const next = {...tool, opId: `tool:new${i}`, displaySeq: 603 + i, payload: {...tool.payload,
        toolCallId: `new${i}`, previewArguments: JSON.stringify({description: `新增步骤 ${i}`})}};
      model.ops.push(next);
      model.send({type: 'frame', frame: {action: 'end', ...next, frameSeq: ++model.frameSeq}});
    };
    for (let i = 1; i <= 8; ++i) append(i);
    await page.waitForTimeout(180);
    assert.equal(await block.locator('.conversation-process').count(), 1);
    await model.hide(false);
    const jump = page.getByRole('button', {name: '回到最新消息', exact: true});
    await jump.waitFor();
    append(9);
    await jump.click();
    await block.getByText('新增步骤 9', {exact: true}).waitFor({timeout: 1000});
    assert.equal(await block.locator('.conversation-process').count(), 10);
    append(10);
    await block.getByText('新增步骤 10', {exact: true}).waitFor({timeout: 1000});
  });
  await t.test('OBd exit probe protects unsubmitted and folded forms but allows a cleared answer', async t => {
    const model = await start(t, {desktop: true}), {page} = model;
    const allowed = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', {cancelable: true})));
    model.send({type: 'web_confirmation', confirmations: [{confirmationId: 'text', action: 'prompt', title: '请输入', revision: 1}]});
    const input = page.getByRole('textbox', {name: '请输入', exact: true});
    await input.fill('未交回答');
    assert.equal(await allowed(), false);
    await page.locator('.pi-fold-btn').click();
    assert.equal(await allowed(), false);
    await page.locator('.pi-dock-pill').click();
    await input.fill('');
    assert.equal(await allowed(), true);
  });
  await t.test('OBd hide/resume revalidates the closed memory badge without a changed event', async t => {
    const model = await start(t, {desktop: true}), {page} = model;
    const show = model.hide;
    const badge = page.locator('.task-memory-badge');
    await badge.filter({hasText: '1'}).waitFor({state: 'attached'});
    await show(true);
    model.memories = 2;
    await show(false);
    await page.getByRole('button', {name: '更多会话操作', exact: true}).click();
    await badge.filter({hasText: '2'}).waitFor();
    assert.equal(model.connections, 2);
  });
});
