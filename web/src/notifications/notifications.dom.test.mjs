import {window} from '../domTestEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {openPage} from '../testing/appHarness.mjs';
import {createPendingBackend} from '../pendingConversationsFixture.mjs';

const App = (await import('../App.vue')).default;
const Settings = (await import('../views/NotificationSettingsView.vue')).default;

test('inbox deep link opens the requested interaction, a read receipt is not an answer', async t => {
  const backend = createPendingBackend();
  const items = [{id:'prompt',type:'waiting',title:'确认计划',body:'是否继续？',read:false,pending:true,conversationUuid:'background',interactionId:'choose-two'},
    {id:'done',type:'completed',title:'巡检',read:false,conversationUuid:'current'}];
  const {page, calls} = await openPage(t, App, {url:'/chat?id=current',onSocket:backend.socket,
    storage:{'openbear.notifications.prompt.v1':'dismissed'}, handler:request => {
      if (request.path === '/api/notifications') return {json:{ok:true, items, unread:items.filter(row => !row.read).length}};
      if (request.path === '/api/notifications/read') {
        for (const item of items) if ((request.body.all && !item.pending) || request.body.id === item.id) item.read = true;
        return {json:{ok:true}};
      }
      return backend.handle(request);
    }});
  await page.locator('.inbox-entry').click();
  await page.locator('.notice-filters button[aria-label^="全部标为已读"]').click();
  await page.waitForFunction(() => document.querySelector('.inbox-entry span')?.textContent === '1');
  assert.equal(items[0].read, false);
  await page.locator('[data-notice-id="prompt"] .notice-open').click();
  await page.waitForFunction(() => new URL(window.location.href).searchParams.get('id') === 'background');
  await page.waitForFunction(() => document.querySelector('.pi-sheet .pi-queue-idx')?.textContent === '2/3');
  assert.equal(items[0].read, true);
  assert.ok(!calls.some(c => c.path.endsWith('/answer')));
});

for (const [id, url, input] of [
  ['question','/chat?id=background',{type:'waiting',pending:true,conversationUuid:'background',interactionId:'choose-two'}],
  ['automation','/settings?section=notification-management',{type:'webhook_failed',path:'/webhooks'}],
]) test(`system click on cold launch resolves the current owner's ${id} event once`, async t => {
  const backend = createPendingBackend();
  const item = {id,...input,title:'通知',read:false};
  const {page, calls} = await openPage(t, App, {url:`${url}&noticeId=${id}`,onSocket:backend.socket,
    storage:{'openbear.notifications.prompt.v1':'dismissed'},handler:request => {
      if (request.path === '/api/notifications') return {json:{ok:true,items:[item],unread:Number(!item.read)}};
      if (request.path === '/api/notifications/settings') return {json:{ok:true,targets:[],types:[],rules:{},records:[]}};
      if (request.path === '/api/notifications/read') {item.read = true;return {json:{ok:true}};}
      return backend.handle(request);
    }});
  await page.waitForFunction(() => item.read);
  if (input.interactionId) await page.waitForFunction(() => document.querySelector('.pi-sheet .pi-queue-idx')?.textContent === '2/3');
  else assert.equal(window.location.pathname,'/webhooks');
  assert.equal(new URL(window.location.href).searchParams.has('noticeId'),false);
  assert.deepEqual(calls.filter(c => c.path === '/api/notifications/read').map(c => c.body),[{id}]);
  assert.ok(!calls.some(c => c.path.endsWith('/answer')));
});

test('disabled targets stay checked but cannot be activated by rules, test or retry', async t => {
  const targets = [{id:'tg',name:'Telegram',kind:'tg',enabled:true}, {id:'D',name:'办公电脑',kind:'desktop',enabled:false}];
  const state = {ok:true,targets,types:[{id:'newType',name:'扩展事件',group:'其他'}], rules:{newType:['D']},overrides:{},
    records:[{id:'bad',status:'failed',title:'已停用',targetName:'办公电脑'}, {id:'again',status:'failed',title:'可重试',targetName:'Telegram'}]};
  const writes = [];
  const {page} = await openPage(t, Settings, {width:390,handler:({path,method,body}) => {
    assert.equal(path,'/api/notifications/settings');
    if (method === 'GET') return {json:state};
    writes.push(body);
    if (body.action === 'rule') state.rules[body.type] = body.targets;
    return {json:{ok:true}};
  }});
  const button = name => page.getByRole('button', {name,exact:true});
  assert.ok(await button('测试 办公电脑').isDisabled());
  assert.deepEqual(writes, []);
  await button('测试 Telegram 本人').click();
  await button('推送规则').click();
  await page.locator('.rule-head').click();
  const inputs = page.locator('.recipient-choices input');
  assert.ok(await inputs.nth(1).isChecked());
  assert.ok(await inputs.nth(1).isDisabled());
  await inputs.first().click();
  await page.locator('.rule-choices .primary').click();
  await button('投递记录').click();
  assert.ok(await button('重试 已停用').isDisabled());
  await button('重试 可重试').click();
  await page.waitForFunction(() => writes.length === 3);
  assert.deepEqual(writes,[{action:'test',id:'tg'},{action:'rule',type:'newType',targets:['D','tg']},{action:'retry',id:'again'}]);
});
