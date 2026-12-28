import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {workspaceFixture} from '../../innerApps/shell/workspaceFixture.mjs';

const {chromium} = createRequire(import.meta.url)('../../testing/playwright.cjs');

// The workspace fixture drives the real console through operation frames.
test('progress stays readable while tool groups and the finished turn fold independently', {skip: !chromium, timeout: 120000}, async t => {
  const fixture = await workspaceFixture(t);
  let browser;
  t.after(async () => {try {await browser?.close();} finally {await fixture.close();}});
  browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
  for (const width of [1440, 390]) await t.test(`${width}px`, async t => {
    const phone = width < 761;
    const page = await browser.newPage({viewport: {width, height: 800}, isMobile: phone, hasTouch: phone});
    t.after(() => page.close());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10000);
    await page.route('**/api/**', route => route.fulfill({json: {ok: true, items: []}}));
    let socket;
    await page.routeWebSocket('**/api/**', ws => {
      socket = ws;
      ws.send(JSON.stringify({type: 'bootstrap', pendingConfirmations: []}));
    });
    await page.addInitScript(() => {window.scenario = 'live';});
    await page.goto(fixture.base + '/__workspace', {timeout: 30000});
    await page.locator('.turn-block').first().waitFor();
    const send = async (opId, opType, payload) => {
      const packet = await page.evaluate(data => window.frame(data), {opId, opType, payload});
      socket.send(JSON.stringify(packet));
    };
    const prose = (id, text, final = false) => send(id, 'assistant_message', {text, complete: true,
      answerType: final ? 'final' : 'progress', segmentBoundary: !final});
    const command = id => send(id, 'tool', {toolName: 'Bash', arguments: JSON.stringify({command: 'echo ' + id}), resultText: 'ok'});
    const groups = page.locator('.work-group-toggle'), heading = page.locator('.work-heading');
    const settled = () => page.waitForFunction(() => [...document.querySelectorAll('.work-disclosure')].every(el => !el.getAnimations().length && !el.style.overflow));
    const click = async el => {if (phone) await el.tap(); else await el.click(); await settled();};
    await prose('a', '先检查 **目录**。');
    await page.locator('.answer-text strong', {hasText: '目录'}).waitFor();
    for (let i = 0; i < 24; i++) await command('cmd-' + i);
    await groups.getByText('执行命令 24 次').waitFor();
    assert.equal(await groups.first().getAttribute('aria-expanded'), 'true');
    await prose('b', '核对缓存。');
    await page.getByText('核对缓存。').waitFor();
    await settled();
    assert.equal(await page.locator('.work-stack').count(), 0);
    const arrow = groups.first().locator('.work-group-chevron');
    assert.equal(await arrow.evaluate(el => getComputedStyle(el).opacity), '0');
    if (!phone) {
      const label = groups.first().locator('.work-group-label');
      const before = await label.boundingBox();
      await label.hover();
      await page.waitForFunction(() => +getComputedStyle(document.querySelector('.work-group-chevron')).opacity > 0);
      assert.deepEqual(await label.boundingBox(), before);
      await page.mouse.move(0, 0);
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.work-group-chevron')).opacity === '0');
    }
    await command('next');
    await groups.nth(1).waitFor();
    for (const [toolName, action] of [['Present', 'read'], ['CustomExtension', 'get']]) {
      await send('short-' + action, 'tool', {toolName, arguments: JSON.stringify({action}), resultText: 'ok', durationMs: 38});
      const row = page.locator('.process-row').filter({has: page.locator('.process-kind', {hasText: toolName})});
      await row.waitFor();
      assert.equal(await row.locator('.process-preview').innerText(), action);
      assert.ok(await row.locator('.process-kind').evaluate(el => el.scrollWidth <= el.clientWidth), `${toolName} must fit next to ${action}`);
      assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    const live = async (opId, opType, payload) => {
      const packet = await page.evaluate(data => window.frame(data), {opId,opType,action:'update',payload});
      Object.assign(packet.frame,{runRootTurnId:'live',lifecycle:'active',status:'running'});
      socket.send(JSON.stringify(packet));
    };
    const stack = page.locator('.work-stack').last(), pin = stack.locator('.work-pin.is-visible');
    const cursor = async selector => {
      const target = stack.locator(selector);
      await target.waitFor();
      await pin.waitFor();
      await target.evaluate(async el => {
        const track = el.closest('.work-stack').querySelector('.work-track');
        const moves = [el, track, el.querySelector('.thinking-only-summary')].filter(Boolean);
        await Promise.allSettled(moves.flatMap(node => node.getAnimations().map(a => a.finished)));
      });
      const center = el => {const r=el.getBoundingClientRect();return r.y+r.height/2;};
      const y = await target.evaluate(center);
      assert.ok(Math.abs(y - await pin.evaluate(center)) <= 1, 'the dot points at the active row');
      return y - (await stack.boundingBox()).y;
    };
    await cursor('.thinking-only-event');
    await live('phase','status',{modelOutput:{toolNames:['Bash'],receivedBytes:1890,updatedAtMs:Date.now()}});
    const preparing = await cursor('.model-output-progress');
    const payload = {toolName:'Bash',arguments:JSON.stringify({command:'echo ok'})};
    await live('exec','tool',payload);
    const executing = await cursor('.is-running .process-row');
    assert.ok(Math.abs(executing-preparing) <= 1, 'parameter generation and execution occupy the same row');
    assert.equal(await page.locator('.thinking-dots,.model-output-progress').count(),0);
    await send('phase','status',{status:'completed'});
    await send('exec','tool',{...payload,resultText:'ok'});
    await cursor('.thinking-only-event');
    await click(groups.nth(1));
    await click(groups.nth(1));
    const stream = async text => {
      const packet = await page.evaluate(text => window.frame({opId: 'final', action: 'update', payload: {
        text, answerType: 'final', complete: false, live: true, status: 'running',
      }}), text);
      Object.assign(packet.frame, {status: 'running', lifecycle: 'active'});
      socket.send(JSON.stringify(packet));
    };
    await stream('最终');
    await page.locator('.answer-text .md-live-caret').waitFor();
    await page.evaluate(() => {
      const tail = document.querySelector('.answer-text .md-live-caret').previousSibling;
      const selection = getSelection();
      selection.setBaseAndExtent(tail, 0, tail, 2);
      window.inkSamples = [];
      const watch = new MutationObserver(() => {
        const inks = [...CSS.highlights].filter(([key]) => key.startsWith('ob-ink-'));
        window.inkSamples.push({text: tail.data, selected: selection.toString(), inks: inks.length});
      });
      watch.observe(tail, {characterData: true});
    });
    if (phone) await page.emulateMedia({reducedMotion:'reduce'});
    await stream('最终结论。');
    await page.waitForFunction(() => window.inkSamples.at(-1)?.text === '最终结论。');
    const samples = await page.evaluate(() => window.inkSamples);
    assert.ok(samples.every(s => s.selected === '最终'));
    assert.equal(samples.some(s => s.inks > 0), !phone);
    await page.evaluate(() => getSelection().removeAllRanges());
    await prose('final', '最终结论。', true);
    await page.locator('.answer-text .md-live-caret').waitFor({state: 'detached'});
    assert.ok(await page.evaluate(() => ![...CSS.highlights.keys()].some(k => k.startsWith('ob-ink-'))));
    if (phone) await page.emulateMedia({reducedMotion:'no-preference'});
    await page.getByText('最终结论。').waitFor();
    assert.equal(await groups.nth(1).getAttribute('aria-expanded'), 'true', 'explicit expansion survives new prose');
    assert.equal(await page.locator('.work-group .answer-block').count(), 0);
    await click(groups.nth(1));
    await send('run', 'run', {status: 'completed'});
    await heading.waitFor();
    await settled();
    assert.equal(await groups.count(), 0);
    assert.equal(await page.locator('.answer-text').count(), 1);
    await click(heading);
    assert.equal(await page.locator('.answer-text').count(), 3);
    assert.equal(await page.locator('.work-stack').count(), 0);
    const before = await groups.first().boundingBox();
    await click(groups.first());
    assert.equal(await page.locator('.work-stack .process-summary').count(), 24);
    const after = await groups.first().boundingBox();
    assert.ok(Math.abs(before.y - after.y) <= 2, `expanding a long group moved the clicked header from ${before.y} to ${after.y}`);
    assert.equal(await groups.nth(1).getAttribute('aria-expanded'), 'false');
    assert.deepEqual(errors, []);
  });
});
