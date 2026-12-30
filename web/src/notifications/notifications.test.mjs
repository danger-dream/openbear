import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createInbox, matchesFilter, noticeDestination, managementPath} from './inbox.js';
import {retractReadPush} from '../pwa/pushClient.js';
import {createCronEditor} from '../components/cron/useCron.js';
import {createWebhookEditor} from '../components/webhooks/useWebhookEditor.js';
import {defaultConfig as hookConfig} from '../components/webhooks/webhookConfig.js';

const pending = {id:'prompt', conversationUuid:'conversation', interactionId:'question', type:'waiting', pending:true, read:true};
const resolved = {...pending, pending:false, resolved:true};

test('read and pending are independent, a stale refresh cannot undo a newer read', async () => {
  let finish;
  const slow = new Promise(resolve => { finish = resolve; });
  const calls = [], reconciled = [];
  const api = {notifications:() => slow, readNotifications:async body => calls.push(body)};
  const feed = createInbox(api, rows => reconciled.push(rows));
  const old = feed.refresh();
  api.notifications = async () => ({items:[pending], unread:0, readThrough:'prompt'});
  await feed.read({id:'prompt'});
  finish({items:[{...pending,read:false}], unread:1});
  await old;
  assert.equal(feed.unread.value, 0);
  assert.equal(feed.pending.value, 1);
  assert.equal(matchesFilter(feed.items.value[0], 'read'), true);
  assert.equal(matchesFilter(feed.items.value[0], 'unread'), false);
  assert.deepEqual(reconciled, [[pending]]);
  api.notifications = async () => ({items:[pending, {id:'previous'}], unread:1, readThrough:'prompt'});
  await feed.refresh();
  feed.begin();
  api.notifications = async () => ({items:[resolved], unread:0});
  await feed.read();
  assert.equal(feed.pending.value, 0);
  assert.deepEqual(calls, [{id:'prompt'}, {all:true, through:'prompt'}]);
  feed.dispose();
});

test('read-all stays at opening through polls, individual reads and reopen (including N-1)', async () => {
  for (const modern of [true, false]) {
    const writes = [], list = [{id:'old'}, {...pending,read:false}, {id:'older'}, {id:'seen',read:true}];
    const feed = createInbox({notifications:async () => ({items:structuredClone(list),unread:list.filter(r=>!r.read).length,
      readThrough:modern?list[0].id:undefined}), readNotifications:async data => {
      writes.push(data);
      const rows = data.all ? list.slice(list.findIndex(r=>r.id===data.through)) : list.filter(r=>r.id===data.id);
      for (const row of rows) if (!row.pending) row.read = true;
    }}, () => {});
    await feed.refresh();
    feed.begin();
    list.unshift({id:'new'});
    await feed.refresh();
    await feed.read({id:'older'});
    await feed.refresh(true);
    await feed.read();
    assert.deepEqual(writes, [{id:'older'}, modern ? {all:true,through:'old'} : {id:'old'}]);
    assert.deepEqual(list.filter(r=>!r.read).map(r=>r.id), ['new','prompt']);
    assert.equal(feed.canMarkAll.value, false);
    feed.begin();
    assert.equal(feed.canMarkAll.value, true);
    await feed.read();
    assert.deepEqual(writes.at(-1), modern ? {all:true,through:'new'} : {id:'new'});
    assert.deepEqual(list.filter(r=>!r.read).map(r=>r.id), ['prompt']);
    feed.dispose();
  }
});

test('a bounded read still covers older unread rows below the opening page', async () => {
  const writes = [];
  let list = [{id:'start'}];
  const feed = createInbox({notifications:async () => ({items:list,unread:2,readThrough:list[0].id}),
    readNotifications:async data => writes.push(data)}, () => {});
  await feed.refresh();
  feed.begin();
  list = [{id:'new'}, {id:'start',read:true}, {id:'backlog'}];
  await feed.refresh();
  await feed.read();
  assert.deepEqual(writes, [{all:true,through:'start'}]);
  feed.dispose();
});

test('opening before first successful load pins it once, even for an empty inbox', async () => {
  for (const first of [[], [{id:'original'}]]) {
    let list, fail = true;
    const writes = [];
    const feed = createInbox({notifications:async () => {
      if (!list) throw Error('offline');
      return {items:list,unread:list.length,readThrough:list[0]?.id||''};
    }, readNotifications:async data => {
      if (fail) throw Error('retry');
      writes.push(data);
    }}, () => {});
    feed.begin();
    await feed.refresh();
    list = first;
    await feed.refresh();
    list = [{id:'later'}, ...list];
    await feed.refresh();
    if (first.length) await assert.rejects(feed.read(), /retry/);
    fail = false;
    await feed.read();
    assert.deepEqual(writes, first.length ? [{all:true,through:'original'}] : []);
    feed.dispose();
  }
});

test('retraction uses journal IDs and the active login, not device-only notify or a shared conversation', async () => {
  const closed = [];
  const alert = (tag, data = {}) => ({tag, data, close:() => closed.push(tag)});
  const alerts = [alert('ob-notice:prompt'), alert('openbear:interaction:question'), alert('ob-notice:seen'),
    alert('ob-notice:new'), alert('other'), alert('ob-notice:seen',{instanceId:'other-account'})];
  const win = {navigator:{serviceWorker:{getRegistration:async () => ({getNotifications:async () => alerts})}}};
  await retractReadPush(win, [{id:'seen',read:true}, {id:'new',read:false,notify:false}, {...pending,read:false}]);
  assert.deepEqual(closed, ['ob-notice:seen']);
  await retractReadPush(win, [resolved]);
  assert.deepEqual(closed, ['ob-notice:seen','ob-notice:prompt','openbear:interaction:question']);
});

test('notice destinations prefer the exact interaction and allow only workspace routes', () => {
  assert.deepEqual(noticeDestination({...pending,path:'/cron'}), {conversationUuid:'conversation',interactionId:'question'});
  assert.equal(noticeDestination(resolved).interactionId, '');
  assert.equal(noticeDestination({type:'update',path:'/settings'}).update,true);
  assert.equal(noticeDestination({type:'test'}).path,managementPath);
  assert.equal(noticeDestination({path:'/ddns?server=s&record=r'}).path,'/ddns?server=s&record=r');
  assert.equal(noticeDestination({path:'/servers?desktop=anything'}).path, '/servers');
  for (const path of ['//elsewhere.test/chat','https://elsewhere.test/chat','/api/auth/session','/login','/\\elsewhere.test/servers']) {
    assert.equal(noticeDestination({path}), null);
  }
});

const targets = [{id:'tg',enabled:true}, {id:'desktop:off',enabled:false}];
test('a new job uses its persisted id; a failed override stays dirty without replaying creation', async () => {
  const calls = [];
  let fail = true;
  const api = {
    notificationSettings:async () => ({targets,overrides:{}}),
    cronEnvironment:async () => ({}), rathOptions:async () => ({models:[]}), cronFolders:async () => ({items:[{id:'F'}]}),
    conversationFolderProperties:async () => ({}),
    createCronJob:async body => { calls.push('create'); return {job:{...body,id:'J',revision:1}}; },
    changeNotification:async data => { calls.push(data); if (fail) throw new Error('暂时离线'); return {ok:true}; },
  };
  const editor = createCronEditor(api,{requestId:() => 'request'});
  await editor.load('', 'F');
  editor.draft.name = '定期巡检';
  editor.notifications.selected.value = ['tg'];
  assert.equal(await editor.save(), false);
  assert.match(editor.error.value, /已保存.*接收目标/);
  assert.equal(editor.dirty.value, true);
  fail = false;
  assert.equal(await editor.save(), true);
  const expected = {action:'override',key:'cron:J',targets:['tg']};
  assert.deepEqual(calls, ['create',expected,expected]);
  assert.equal(editor.dirty.value, false);
  editor.dispose();
});

test('webhook target overrides use endpoint ID, discard separately, and distinguish [] from inherit', async () => {
  const scope = {id:'F1',type:'folder'}, writes = [];
  const endpoint = {id:'E1',name:'订单',config:hookConfig(scope),revision:2,controlRevision:2};
  const api = {webhooks:async () => ({items:[endpoint]}), webhook:async () => ({endpoint}), webhookEnvironment:async () => ({}),
    notificationSettings:async () => ({targets, overrides:{'webhook:E1':['desktop:off']}}),
    changeNotification:async body => {writes.push(body); return {ok:true};}};
  const editor = createWebhookEditor(api,{requestId:() => 'request'});
  await editor.load(scope);
  assert.deepEqual(editor.notifications.selected.value,['desktop:off']);
  editor.notifications.selected.value = ['tg'];
  assert.equal(editor.dirty.value, true);
  editor.discard();
  assert.deepEqual(editor.notifications.selected.value,['desktop:off']);
  assert.deepEqual(writes, []);
  for (const selection of [[],null]) {
    editor.notifications.selected.value = selection;
    assert.equal(await editor.save(), true);
    assert.deepEqual(writes.at(-1), {action:'override',key:'webhook:E1',targets:selection});
    assert.equal(editor.dirty.value, false);
  }
  editor.dispose();
});
