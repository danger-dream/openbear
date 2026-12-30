import test from 'node:test';
import assert from 'node:assert/strict';
import playwright from '../../testing/playwright.cjs';
import {startBrowserTestServer} from '../../browserTestServer.mjs';
import {createSelectionBackend} from '../../conversationSelectionFixture.mjs';

const {chromium} = playwright;
const doc = {appId:'counter', title:'试算', version:1, latest:1, snapshot:'sample', trusted:true, starred:true,
  view:'html', html:`<label>数值<input></label><script>
    const box = document.querySelector('input');
    box.value = ob.state.get().n || '0';
    box.dataset.restored = box.value;
    box.oninput = () => ob.state.set({n:box.value});
  </script>`};
const button = (page, name) => page.getByRole('button', {name, exact:true});
const field = page => page.frameLocator('.ia-stage:not(.preparing) iframe').locator('input');
async function value(page, n) {
  await page.frameLocator('.ia-stage:not(.preparing) iframe').locator(`input[data-restored="${n}"]`).waitFor();
  assert.equal(await field(page).inputValue(), n);
}

// Two real documents in one partition. Only the OBd preload and backend are
// fixtures; the main and standalone entrypoints, composer and iframe SDK run as shipped.
async function open(t, browser, base) {
  const context = await browser.newContext({viewport:{width:1440,height:900}});
  const errors = [], backend = createSelectionBackend();
  const db = {state:{n:'1'}, revision:1, writes:[]};
  context.setDefaultTimeout(15000);
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
  const page = await context.newPage();
  let child;
  await page.exposeBinding('openApp', async (_, route) => {
    const url = new URL(route,base);
    if (child && !child.isClosed()) await child.evaluate(hash => window.targetApp(hash),url.hash);
    else {
      child = await context.newPage();
      await child.goto(url.href);
    }
    return true;
  });
  await context.exposeBinding('postToMain', (_, message) => page.evaluate(msg=>window.receiveApp(msg),message));
  await context.addInitScript(() => {
    if (window !== top || location.protocol !== 'http:') return;
    localStorage.setItem('openbear.notifications.prompt.v1','dismissed');
    const appId = new URLSearchParams(location.search).get('appId');
    window.obd = appId ? {
      onInnerTarget(callback) { window.targetApp = callback; },
      postInnerEvent(message) { window.postToMain({...message, appId}); },
    } : {
      onInnerEvent(callback) { window.receiveApp = callback; },
      createWindow({route}) { return window.openApp(route); },
    };
  });
  await context.routeWebSocket('**/api/**', socket => {
    if (!socket.url().endsWith('/converted/ws')) return backend.socket(socket);
    socket.onMessage(text => {
      const data = JSON.parse(text);
      if (data.type === 'send') socket.send(JSON.stringify({type:'ack',requestId:data.requestId}));
    });
    socket.send(JSON.stringify({type:'bootstrap',frameSeq:0}));
  });
  const conversation = {id:'converted', conversationUuid:'converted', title:'正式会话', folderId:'discord'};
  await context.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname, body = req.postDataJSON();
    let {json} = backend.handle({path, body, query:Object.fromEntries(url.searchParams)});
    if (path === '/api/conversations' && req.method() === 'POST') json.conversation = conversation;
    if (path === '/api/conversation-tree/locate/converted') Object.assign(json.item, conversation);
    if (path === '/api/conversations/converted/state') Object.assign(json, {conversationUuid:'converted', conversation});
    if (path === '/api/conversations/manual/state') json.operations = [
      {opId:'q',turnId:'t',opType:'user_message',status:'completed',displaySeq:1,payload:{text:'请试算',complete:true}},
      {opId:'a',turnId:'t',opType:'assistant_message',status:'completed',displaySeq:2,payload:{text:'试算结果',complete:true,
        presentations:[{...doc,displayId:'answer',intent:'inline'}]}},
    ];
    if (path === '/api/inner-apps') {
      json = {ok:true, apps:[doc], doc, lastOpenedAt:Date.now(), state:db.state, stateRevision:db.revision};
      if (body.action === 'selection') json = {...body,kind:'app_selection',id:doc.appId,itemId:'sel_'+'a'.repeat(32),label:doc.title};
      if (body.action === 'state') {
        db.writes.push(body);
        await db.hold?.(body.state.n);
        if (body.stateRevision !== db.revision) return route.fulfill({status:409,json:{code:'state_conflict'}});
        db.state = body.state;
        json = {ok:true,stateRevision:++db.revision};
      }
    }
    await route.fulfill({json});
  });
  await page.goto(base+'/chat?id=manual');
  await field(page).waitFor();
  const launch = async trigger => {
    const popup = context.waitForEvent('page');
    await trigger.click();
    const child = await popup;
    await child.locator('.ia-frame.window').waitFor();
    await field(child).waitFor();
    return child;
  };
  return {page, db, launch};
}

test('desktop inner apps keep their draft owner and share acknowledged state', {skip:!chromium,timeout:150000}, async t => {
  const fixture = await startBrowserTestServer(t, {name:'app-window',entries:['/src/main.js','/src/App.vue','/src/innerApps/shell/AppWindow.vue'],plugins:[]});
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
  browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome',args:['--no-sandbox']});
  await t.test('修改 follows the original draft after first send, never the next local:new', async t => {
    const {page, launch} = await open(t, browser, fixture.base);
    const editor = page.locator('.reference-editor-content').first();
    const newDraft = async () => {
      await page.locator('.sidebar-new-session').click();
      await page.waitForURL(url => url.searchParams.get('id') === 'local:new');
    };
    await newDraft();
    await page.getByRole('tab',{name:'内应用'}).click();
    const child = await launch(page.locator('.app-sidebar-list .open-app').first());
    await editor.fill('第一条消息');
    await editor.press('Enter');
    await page.waitForURL(url => url.searchParams.get('id') === 'converted');
    await newDraft();
    await editor.fill('后来的草稿');
    await button(child,'修改').click();
    await editor.filter({hasText:'请在这个应用上修改'}).waitFor();
    assert.equal(new URLSearchParams(new URL(child.url()).hash.slice(1)).get('conversation'), 'converted');
    assert.equal(new URL(page.url()).searchParams.get('id'), 'converted', await editor.innerText());
    await newDraft();
    assert.equal(await editor.innerText(), '后来的草稿');
  });
  await t.test('preview → window → preview uses successive revisions without false conflicts', async t => {
    const {page, db, launch} = await open(t, browser, fixture.base);
    const child = await launch(button(page,'独立打开'));
    await field(page).fill('2');
    await value(child, '2');
    await field(child).fill('3');
    await value(page, '3');
    assert.deepEqual(db.writes.map(write => write.stateRevision), [1,2]);
  });
  await t.test('opening during save catches up; a concurrent edit stays visible until explicit discard', async t => {
    const {page, db, launch} = await open(t, browser, fixture.base);
    const saving = async (view, n) => {
      let release;
      const hold = new Promise(resolve => { release = resolve; });
      db.hold = value => value === n ? hold : undefined;
      const started = view.waitForRequest(req => req.url().endsWith('/api/inner-apps') && req.postDataJSON()?.state?.n === n);
      await field(view).fill(n);
      await started;
      return release;
    };
    const finish = await saving(page, '2');
    const child = await launch(button(page,'独立打开'));
    await value(child, '1');
    finish();
    await value(child, '2');
    const lose = await saving(child, '3');
    const committed = page.waitForResponse(response => response.url().endsWith('/api/inner-apps') &&
      response.request().postDataJSON()?.action === 'state' && response.ok());
    await field(page).fill('4');
    await committed;
    lose();
    await child.getByRole('alert').filter({hasText:'其他位置已保存更改'}).waitFor();
    assert.equal(await field(child).inputValue(), '3');
    assert.equal(db.state.n, '4');
    await button(child,'使用已保存内容').click();
    await button(child,'确认放弃本地输入').click();
    await value(child, '4');
    assert.deepEqual(db.writes.map(write => write.stateRevision), [1,2,2]);
  });
});
