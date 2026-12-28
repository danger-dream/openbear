import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {workspaceFixture} from './workspaceFixture.mjs';
const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require('../../testing/playwright.cjs')); } catch {}

test('real chat, answer and workspace: move, edit, recover, close and restore', {skip:!chromium, timeout:180000}, async t => {
  const fixture = await workspaceFixture(t);
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
  browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args:['--no-sandbox']});
  async function open(t, width, scenario) {
    const phone = width < 761;
    const context = await browser.newContext({viewport:{width,height:844}, isMobile:phone, hasTouch:phone, permissions:['clipboard-read','clipboard-write']});
    t.after(() => context.close());
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/**', route => route.fulfill({json:{ok:true,items:[]}}));
    let socket, ready;
    const bootstrap = new Promise(resolve => { ready = resolve; });
    await page.routeWebSocket('**/api/**', ws => {
      socket = ws;
      ws.send(JSON.stringify({type:'bootstrap',pendingConfirmations:[]}));
      ready();
    });
    await page.addInitScript(value => {
      window.scenario = value;
      if (value === 'legacyPins') localStorage.setItem('openbear.innerApps.pinned.sample','1');
    }, scenario);
    await page.goto(fixture.base + '/__workspace');
    await page.locator('.turn-block').first().waitFor();
    const frame = async data => {
      await bootstrap;
      const event = await page.evaluate(op => window.frame(op), data);
      socket.send(JSON.stringify(event));
    };
    if (width === 320) await page.evaluate(() => document.documentElement.classList.add('dark'));
    const button = name => page.getByRole('button', {name, exact:true});
    const pane = page.locator('.ia-pane');
    const card = page.locator('.ia-answer .ia-frame');
    return {page, errors, phone, button, card, pane, frame};
  }
  for (const width of [1200, 390, 320]) await t.test(`${width}px`, async t => {
    const {page, errors, phone, button, card, pane} = await open(t, width, 'default');
    await card.locator('.part[data-key]').nth(1).click();
    assert.equal(await card.locator('.ia-main').evaluate(el => getComputedStyle(el).paddingLeft), phone ? '12px' : '16px');
    assert.equal(await pane.isVisible(), false);
    const opens = () => page.evaluate(() => trace.filter(p => p.action === 'opened').map(p => p.appId));
    assert.deepEqual(await opens(), [], 'inline display is not an explicit launch');
    assert.equal(await button('固定到本会话').count(), 0);
    // Everyday actions are in the title bar where there is room; the menu keeps the rest.
    for (const name of ['修改','分享','收藏']) assert.equal(await card.getByRole('button',{name, exact:true}).count(), phone ? 0 : 1);
    assert.equal(await button('分屏').count(), 0);
    await button('更多操作').click();
    await button('固定到本会话').click();
    if (!phone) await card.getByRole('button',{name:'收藏', exact:true}).click();
    if (phone) {
      await button('更多操作').tap();
      await button('收藏应用').tap();
      assert.equal(await button('分屏').count(), 0);
      await button('最大化').tap();
      await button('更多操作').tap();
      await button('关闭面板').tap();
      await button('关闭全屏').tap();
      await card.waitFor();
      assert.deepEqual(await opens(), ['disk']);
      await page.waitForFunction(() => document.activeElement?.hasAttribute('data-maximize'));
      await button('更多会话操作').tap();
      await page.getByRole('button',{name:/固定的应用/}).tap();
      await page.locator('.ia-options').getByText('空间分布').tap();
      await pane.waitFor();
      const touch = await page.context().newCDPSession(page);
      for (const [type,y] of [['touchStart',15],['touchMove',60],['touchMove',140],['touchEnd',140]]) {
        await touch.send('Input.dispatchTouchEvent',{type, touchPoints:type === 'touchEnd' ? [] : [{x:112,y}]});
      }
      await card.waitFor();
      assert.match(await card.locator('.ia-choice').innerText(), /\/var/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    } else {
      await button('更多操作').click();
      await button('分屏').click();
      assert.equal((await pane.boundingBox()).width, 456);
      assert.equal(await card.count(), 0);
      await button('带入聊天').click();
      assert.deepEqual(await page.evaluate(() => lastEvent.selection.indices), [1]);
      await button('最大化').click();
      await page.keyboard.press('Escape');
      await button('关闭右栏').click();
      await page.evaluate(() => { window.latest = 2; answer('已更新','disk',2); });
      await card.getByText('第 2 版').waitFor();
      assert.deepEqual(await opens(), ['disk'], 'resizing and a new inline version are not new launches');
      assert.equal(await card.count(), 1);
      assert.match(await card.locator('.ia-choice').innerText(), /\/var/);
      await button('历史版本').click();
      await page.locator('.ia-version').last().click();
      await button('恢复此版').click();
      await button('确认恢复').click();
      await card.getByText('第 3 版').waitFor();
      await page.evaluate(() => { window.latest = window.broken = 4; answer('新视图','disk',4); });
      await card.locator('.ia-error').waitFor();
      assert.equal(await card.locator('.part[data-key]').count(), 4);
      await page.evaluate(() => { window.broken = 0; });
      await button('重试显示').click();
      await card.getByText('第 4 版').waitFor();
      assert.equal(await pane.isVisible(), false);
      await page.evaluate(() => answer('设置','cost',1,'resources'));
      await page.locator('.ia-answer').last().getByRole('button').click();
      assert.deepEqual(await page.evaluate(() => lastEvent), {appId:'cost',section:'resources',conversationUuid:'sample'});
      assert.equal(await page.locator('.ia-frame iframe').count(), 0);
      await page.evaluate(() => dispatchEvent(new CustomEvent('openbear:app-open', {detail:{appId:'cost'}})));
      await pane.getByRole('button',{name:'更多操作'}).click();
      await button('固定到本会话').click();
      const frame = pane.frameLocator('iframe');
      await frame.locator('button').click();
      assert.equal(await page.evaluate(() => trace.some(p => p.action === 'call')), false);
      await button('确认运行').click();
      await frame.getByText('completed').waitFor();
      await page.setViewportSize({width:919,height:844});
      await button('关闭全屏').click();
      assert.equal(await page.locator('.ia-all b').innerText(), '2');
    }
    assert.deepEqual(errors, []);
  });
  await t.test('pinned app and scroll lock remain clickable beside the full turn rail', async t => {
    const {page, pane} = await open(t, 1440, 'pins');
    await page.evaluate(() => { for (let i=0; i<10; i++) answer('第 '+(i+1)+' 条记录'); });
    await page.locator('.turn-block').nth(10).waitFor();
    for (const [width,height] of [[1440,760], [844,390]]) {
      await page.setViewportSize({width,height});
      await page.locator('.scroll-lock-toggle').click({timeout:3000});
      await page.locator('.ia-all').click({timeout:3000});
      await pane.locator('.ia-close').click();
    }
  });
  await t.test('long mobile rows stay complete and selectable inline across layouts', async t => {
    const {page, errors} = await open(t, 390, 'default');
    await page.evaluate(() => {
      window.fixtureDocs.sheet = {appId:'sheet', title:'反馈', view:'compare', summary:'核对反馈',
        fields:{label:'名称', columns:['名称','状态','详情'], metrics:[]},
        data:[{名称:'第一项', 状态:'复现', 详情:'需要继续复核的长内容'.repeat(55)},
              {名称:'第二项', 状态:'已修', 详情:'摘要'}]};
      window.answer('核对反馈', 'sheet', 1);
    });
    const row = page.locator('.sheet-row').first();
    const value = row.locator('.field-text').last();
    await value.waitFor();
    assert.equal(await value.innerText(), '需要继续复核的长内容'.repeat(55));
    assert.ok(await value.evaluate(el => el.clientHeight >= el.scrollHeight - 1 && el.clientWidth >= el.scrollWidth - 1));
    await row.locator('input').tap();
    await page.locator('.layout-tabs').getByText('表格').tap();
    assert.equal(await row.locator('.field-text').count(), 3);
    await page.locator('.layout-tabs').getByText('逐条').tap();
    assert.equal(await row.getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('.ia-frame.sheet .ia-expand').count(), 0);
    assert.deepEqual(errors, []);
  });
  for (const scenario of ['pins','legacyPins']) await t.test(scenario, async t => {
    const {page, errors, button} = await open(t, 390, scenario);
    await page.locator('.ia-all').waitFor({state:'attached'});
    assert.deepEqual(await page.evaluate(() => trace.map(p => p.action)), scenario === 'pins' ? [] : ['list']);
    await button('更多会话操作').tap();
    await page.getByRole('button',{name:/固定的应用/}).tap();
    await page.getByRole('dialog').getByText('空间分布').tap();
    await page.locator('.ia-pane .part[data-key]').first().waitFor();
    await button('关闭全屏').tap();
    await page.locator('.ia-frame').waitFor({state:'detached'});
    assert.deepEqual(errors, []);
  });
  await t.test('owner can remember queries, revoke them, or opt into full trust for this version only', async t => {
    const {page, button, errors} = await open(t, 390, 'default');
    await page.evaluate(() => {
      const doc = fixtureDocs.cost;
      doc.manifest.actions = [{name:'read',title:'查看目录',effect:'read'}, {name:'find',title:'搜索目录',effect:'read'}, {name:'send',title:'提交任务',effect:'external'}];
      doc.ownerAccess = {scope:'one', mode:'ask', queries:['read','find']};
      doc.html = `<button onclick="go('read')">打开</button><button onclick="go('find')">搜索</button><button onclick="go('send')">提交</button>
        <output></output><script>let count=0;async function go(op){
          const output=document.querySelector('output');
          try {await ob.call(op,{path:'/example',sid:'a'.repeat(64),offset:0});output.textContent=++count}
          catch(e){output.textContent=e.message}
        }</script>`;
      answer('示例','cost',1);
    });
    const card = page.locator('.ia-frame:has(iframe)');
    const frame = card.frameLocator('iframe');
    const prompt = card.locator('.confirmation');
    const calls = () => page.evaluate(() => trace.filter(p=>['call','owner_access','call_saved'].includes(p.action)).map(p=>p.action));
    const done = n => frame.getByText(String(n), {exact:true}).waitFor({timeout:3500});
    await frame.getByText('打开').tap();
    await prompt.waitFor();
    assert.ok((await prompt.innerText()).includes('/example'));
    assert.doesNotMatch(await prompt.innerText(), /"sid"|aaaaaaa|offset/);
    await prompt.getByText('技术详情').tap();
    assert.match(await prompt.innerText(), /aaaaaaa/);
    await prompt.getByText('技术详情').tap();
    await button('仅本次').tap();
    await done(1);
    await frame.getByText('搜索').tap();
    await button('允许并记住').evaluate(el => el.click());
    assert.deepEqual(await calls(), ['call']);
    await button('允许并记住').tap();
    await done(2);
    await frame.getByText('打开').tap();
    await done(3);
    assert.deepEqual(await calls(), ['call','owner_access','call_saved','call_saved']);
    await frame.getByText('提交').tap();
    await button('确认运行').waitFor();
    assert.equal(await button('允许并记住').count(), 0);
    await prompt.getByText('取消').tap();
    await frame.getByText('已取消').waitFor({timeout:3500});
    const change = mode => page.evaluate(mode => dispatchEvent(new CustomEvent('openbear:owner-access',
      {detail:{appId:'cost', version:1, access:{...fixtureDocs.cost.ownerAccess, mode}}})), mode);
    await change('all');
    await frame.getByText('提交').tap();
    await done(4);
    await change('ask');
    await frame.getByText('打开').tap();
    await button('仅本次').waitFor();
    assert.equal((await calls()).length,5);
    assert.deepEqual(errors, []);
  });
  await t.test('inline HTML fits the transcript and chains at scroll edges without flattening the app', async t => {
    const {page, button} = await open(t, 1200, 'default');
    await page.evaluate(() => {
      fixtureDocs.cost.html = `<meta name="openbear-layout" content="fill"><style>
        body {margin:0;min-height:80vh;overflow:hidden} main {height:100vh;overflow:auto;overscroll-behavior:contain}
        </style><main><div style="height:1400px">内容</div></main>`;
      answer('预览', 'cost', 1);
    });
    const card = page.locator('.ia-frame.inline').filter({hasText:'月费试算'});
    const chat = page.locator('.console-scroll');
    const inner = page.frameLocator('.ia-frame iframe').locator('main');
    await inner.waitFor();
    await page.waitForFunction(() => document.querySelector('.ia-frame iframe')?.style.height);
    await page.evaluate(() => answer('下方消息。\n\n'.repeat(32)));
    await page.getByText(/下方消息/).first().waitFor();
    await card.evaluate(el => el.scrollIntoView({block:'center'}));
    const available = () => chat.evaluate(el => el.clientHeight - parseFloat(getComputedStyle(el).paddingTop));
    const size = () => card.evaluate(el => el.offsetHeight);
    const top = el => el.evaluate(node => node.scrollTop);
    const start = await size();
    assert.ok(start < await available(), `inline card ${start} should leave room for chat`);
    await chat.evaluate(el => el.style.flex = '0 0 460px');
    await page.waitForFunction(h => document.querySelector('.ia-frame.inline:has(iframe)').offsetHeight < h, start, {timeout:3000});
    assert.ok(await size() < await available());
    await card.evaluate(el => el.scrollIntoView({block:'center'}));
    await inner.hover({position:{x:90,y:100}});
    const before = await top(chat);
    await page.mouse.wheel(0, 100);
    const frame = await (await card.locator('iframe').elementHandle()).contentFrame();
    await frame.waitForFunction(() => document.querySelector('main').scrollTop > 0, null, {timeout:2500});
    assert.ok(await top(inner) > 0);
    assert.equal(await top(chat), before);
    await page.mouse.wheel(0, 1400);
    await frame.waitForFunction(() => {
      const el = document.querySelector('main');
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    }, null, {timeout:2500});
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(y => document.querySelector('.console-scroll').scrollTop > y, before, {timeout:2500});
    await card.getByRole('button',{name:'最大化'}).click();
    await frame.waitForFunction(() => getComputedStyle(document.querySelector('main')).overscrollBehaviorY === 'contain', null, {timeout:2500});
    await button('关闭全屏').click();
  });
  await t.test('fullscreen HTML fills the pane without a layout marker and restores the chat viewport', async t => {
    const {page, pane, button, errors} = await open(t, 1664, 'default');
    await page.setViewportSize({width:1664, height:1270});
    await page.evaluate(() => {
      fixtureDocs.cost.html = `<style>body{margin:0}main{height:100dvh;min-height:420px}</style>
        <main><button onclick="ob.call('calculate')">计算</button></main>
        <script>addEventListener('resize', () => {
          if (!innerWidth || !innerHeight) document.body.dataset.collapsed = 'true';
        })</script>`;
      answer('预览', 'cost', 1);
    });
    const card = page.locator('.ia-frame.inline:has(iframe)');
    const preview = card.locator('iframe');
    await page.waitForFunction(() => document.querySelector('.ia-frame.inline iframe')?.clientHeight === 420);
    for (const [width, height] of [[390, 844], [1664, 1270]]) {
      await page.setViewportSize({width, height});
      await card.locator('.ia-stage:not(.preparing) iframe').waitFor();
      assert.deepEqual(await preview.boundingBox(), await card.locator('.ia-body').boundingBox(),
        `inline HTML meets the toolbar and card edges at ${width}px`);
    }
    const initial = await preview.boundingBox();
    await card.locator('[data-maximize]').click();
    for (const [width,height] of [[1664,1270],[1024,660],[390,844],[1664,1270]]) {
      await page.setViewportSize({width,height});
      await pane.locator('.ia-frame.full iframe').waitFor();
      const body = pane.locator('.ia-body');
      assert.deepEqual(await pane.locator('iframe').boundingBox(), await body.boundingBox());
      await pane.frameLocator('iframe').getByText('计算').click();
      await button('确认运行').waitFor();
      assert.ok(await body.evaluate(el => el.scrollHeight === el.clientHeight &&
        el.querySelector('iframe').getBoundingClientRect().bottom <= el.querySelector('.confirmation').getBoundingClientRect().top));
      await button('取消').click();
      await page.waitForFunction(() => !document.querySelector('.ia-frame .confirmation'));
    }
    await button('关闭全屏').click();
    await preview.waitFor();
    const app = card.frameLocator('iframe').locator('body');
    await app.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await app.getAttribute('data-collapsed'), null, 'a canvas cannot render a zero-sized viewport');
    assert.equal((await preview.boundingBox()).height, initial.height);
    assert.deepEqual(await preview.boundingBox(), await card.locator('.ia-body').boundingBox());
    assert.deepEqual(errors, []);
  });
  await t.test('a fill-layout app uses the available pane without scrolling the outer frame', async t => {
    const {page, pane, button} = await open(t, 1200, 'default');
    await page.evaluate(() => {
      fixtureDocs.cost.html = '<meta name="openbear-layout" content="fill">' + fixtureDocs.cost.html;
      dispatchEvent(new CustomEvent('openbear:app-open', {detail:{appId:'cost'}}));
    });
    await pane.frameLocator('iframe').locator('input').waitFor();
    async function checkHeight() {
      await page.waitForFunction(() => !document.querySelector('.ia-pane .preparing'));
      const {gap, overflow} = await pane.locator('.ia-body').evaluate(body => ({
        gap: body.clientHeight - body.querySelector('iframe').clientHeight,
        overflow: body.scrollHeight - body.clientHeight,
      }));
      assert.ok(gap >= 0 && gap <= 16, `unused height: ${gap}`);
      assert.equal(overflow, 0);
    }
    await checkHeight();
    await pane.getByRole('button', {name:'最大化'}).click();
    await checkHeight();
    await page.setViewportSize({width:390, height:844});
    await checkHeight();
  });
  await t.test('immediate HTML and adjacent final keep one frame and one copyable answer', async t => {
    const {page, errors, frame, button} = await open(t, 1200, 'live');
    await frame({opId:'work', opType:'tool', payload:{toolName:'Present',result:'ok'}});
    await frame({appId:'cost'});
    const input = page.frameLocator('[data-search-op-id="presentation:cost1"] iframe').locator('input');
    await input.fill('86');
    await frame({opId:'final',payload:{text:'月费 75 元',answerType:'final',complete:true}});
    await page.locator('[data-search-op-id="final"] iframe').waitFor();
    await frame({opType:'run',opId:'run',payload:{status:'completed'}});
    await page.locator('.work-heading[aria-expanded="false"]').waitFor();
    assert.equal(await input.inputValue(), '86');
    assert.equal(await page.locator('.ia-frame').count(), 1);
    assert.equal((await page.locator('body').innerText()).split('月费 75 元').length, 2);
    await page.locator('.assistant-message-meta button[aria-label="复制消息"]').click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '月费 75 元');
    await button('更多操作').click();
    await button('收起').click();
    await button('更多操作').click();
    await button('让 AI 适配当前大小').click();
    await page.waitForFunction(() => window.lastEvent?.edit);
    assert.match(await page.evaluate(() => lastEvent.text), /[1-9]\d* × [1-9]\d* 像素/);
    assert.deepEqual(errors, []);
  });
  await t.test('an updated app moves to the latest answer without a refresh, even after folding', async t => {
    const {page, card, button, pane, errors} = await open(t, 1200, 'default');
    const answers = page.locator('.ia-answer');
    await card.locator('.part[data-key]').first().waitFor();
    await button('更多操作').click();
    await button('收起').click();
    await button('展开').waitFor();
    await page.evaluate(() => { window.latest = 2; answer('已加上对比', 'disk', 2); });
    await answers.nth(1).getByText('第 2 版').waitFor();
    const locations = () => answers.evaluateAll(nodes => nodes.map(el => !!el.querySelector('.ia-frame')));
    assert.deepEqual(await locations(), [false, true]);
    await answers.nth(1).locator('.part[data-key]').first().waitFor({timeout:3000});
    await answers.first().getByRole('button',{name:/查看当时版本/}).click();
    await pane.getByText(/第 1 版 · 只读/).waitFor();
    await page.evaluate(() => { window.latest = 3; answer('继续完善', 'disk', 3); });
    await answers.nth(2).waitFor();
    await pane.getByText(/第 1 版 · 只读/).waitFor();
    await button('关闭右栏').click();
    await answers.nth(2).locator('.ia-frame').getByText('第 3 版').waitFor({timeout:3000});
    assert.deepEqual(await locations(), [false, false, true]);
    await page.evaluate(() => answer('再看一次', 'disk', 3));
    await answers.nth(3).waitFor();
    assert.deepEqual(await locations(), [false, false, false, true]);
    await page.evaluate(() => answer('回看早期版本', 'disk', 1));
    await answers.nth(4).getByRole('button',{name:/查看当时版本/}).waitFor();
    assert.deepEqual(await locations(), [false, false, false, true, false]);
    assert.deepEqual(errors, []);
  });
  await t.test('phone moves the selected chart to the second display through an interaction and failure', async t => {
    const {page, errors, frame, card, pane} = await open(t, 390, 'live');
    await frame({appId:'disk'});
    await card.locator('.part[data-key]').nth(1).tap();
    await frame({opId:'item',opType:'tool',payload:{toolName:'WorkItem',result:'ok'}});
    await frame({opId:'q',opType:'user_interaction',payload:{interaction:{action:'confirm',title:'更改预算？'}}});
    await page.getByText('更改预算？').waitFor();
    await frame({appId:'disk',version:2});
    await card.getByText('第 2 版').waitFor();
    await frame({opId:'err', action:'error', payload:{text:'响应中断',error:true,complete:true}});
    await frame({opType:'run',opId:'run',payload:{status:'failed'}});
    await page.locator('.work-heading[aria-expanded="false"]').waitFor();
    await page.getByText('响应中断').waitFor();
    assert.equal(await card.count(), 1);
    assert.equal(await pane.isVisible(), false);
    assert.match(await page.locator('[data-search-op-id="presentation:disk2"] .ia-choice').innerText({timeout:3000}), /\/var/);
    await page.getByRole('button',{name:/查看当时版本/}).tap();
    await pane.getByText(/第 1 版 · 只读/).waitFor();
    assert.deepEqual(errors, []);
  });
});
