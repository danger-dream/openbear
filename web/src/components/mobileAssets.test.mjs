import test from 'node:test';
import assert from 'node:assert/strict';
import {ref, nextTick} from 'vue';
import {assetRuntime} from '../testing/mobileAssets.mjs';
import {grouped, matchesTab, matchSummary, orderedAssets, reorderPayload, searchable, statusPatch} from './assetLibrary.js';

const deferred = () => {let resolve, reject; const promise = new Promise((yes,no) => {resolve=yes;reject=no});return {resolve,reject,promise}};
const settle = () => new Promise(resolve => setImmediate(resolve));
const list = () => ref([{id:1,grp:'项目',expanded:1}, {id:2,grp:'',expanded:0}]);

test('late reads cannot replace the selected asset; closed sheets, editor and unmount discard detail', async t => {
  const requests = [];
  const runtime = assetRuntime({secret(){const r=deferred();requests.push(r);return r.promise}}, true);
  t.after(() => runtime.stop());
  const rows = list(), editing=ref(false), view=runtime.detail('secret',rows,editing);
  assert.equal(requests.length,0);
  view.select(rows.value[0]);await nextTick();view.select(rows.value[1]);await nextTick();
  requests[1].resolve({item:{id:2}});await settle();requests[0].resolve({item:{id:1}});await settle();
  assert.equal(view.detail.value.id,2);
  editing.value=true;await nextTick();assert.equal(view.detail.value,null);
  editing.value=false;await nextTick();view.open.value=false;await nextTick();
  requests[2].resolve({item:{id:2}});await settle();assert.equal(view.detail.value,null);
  runtime.isPhone.value=false;await nextTick();requests[3].reject(Error('读取失败'));await settle();
  assert.equal(view.error.value,'读取失败');const retry=view.read();requests[4].resolve({item:{id:2}});await retry;
  assert.equal(view.detail.value.id,2);assert.equal(view.error.value,'');
  const last=view.read();runtime.stop();requests[5].resolve({item:{id:2}});await last;assert.equal(view.detail.value,null);
});

test('document search reuses in-flight reads, retries only failures and rejects old lists', async t => {
  const pending=[];const runtime=assetRuntime({doc(id){const r=deferred();pending.push({id,...r});return r.promise}});
  t.after(()=>runtime.stop());const rows=list(), query=ref(''), search=runtime.search(rows,query);
  assert.equal(pending.length,0);query.value='甲';await nextTick();query.value='乙';await nextTick();assert.equal(pending.length,2);
  pending[0].resolve({item:{id:1,content:'甲'}});pending[1].reject(Error());await settle();assert.equal(search.failed.value,true);
  search.index();assert.equal(pending.length,3);assert.equal(pending[2].id,2);
  rows.value=[{id:3}];await nextTick();pending[3].resolve({item:{id:3,content:'乙'}});await settle();pending[2].resolve({item:{id:2,content:'过期'}});await settle();
  assert.equal(search.bodies.value.size,1);assert.equal(search.bodies.value.get(3),'乙');assert.equal(search.failed.value,false);
  runtime.discard();assert.equal(search.bodies.value.get(3),'乙');
  query.value='';await nextTick();runtime.discard();assert.equal(search.bodies.value.size,0);
  query.value='丙';await nextTick();query.value='';await nextTick();runtime.discard();
  pending[4].resolve({item:{id:3,content:'丙'}});await settle();assert.equal(search.bodies.value.size,0);
});

test('credential searches never inspect values and preserve usage and never-used semantics',()=>{
  const row={name:'example',note:'团队账号',tags:'正式,云',kv:[{key:'key',value:'hidden'}],kv_json:'hidden',body:'hidden'};
  const fields=searchable('secret',row,'hidden');assert.equal(matchSummary(row.name,fields,'hidden'),null);
  for(const text of ['example','团队','云','@secret/ex'])assert.notEqual(matchSummary(row.name,fields,text),null);
  assert.ok(matchesTab('secret',row,'never'));assert.ok(matchesTab('secret',row,'stale'));
  row.last_used_at=Date.now()/1000;assert.ok(matchesTab('secret',row,'recent'));assert.ok(!matchesTab('secret',row,'stale'));
  assert.match(matchSummary('手册',searchable('doc',{},'正文中的关键词'),'关键词'),/关键词/);
});

test('view sorts use both API timestamp formats, numeric names and stable ties without changing manual order',()=>{
  const rows=[{id:1,name:'指南 10',created_at:10,updated_at:30}, {id:2,title:'指南 2',createdAt:20,updatedAt:30,last_used_at:25}, {id:3,name:'指南 3',updated_at:40,last_used_at:10}];
  const order=key=>orderedAssets(rows,key).map(item=>item.id);
  assert.deepEqual(order('name'),[2,3,1]);assert.deepEqual(order('reverse'),[1,3,2]);
  assert.deepEqual(order('created'),[2,1,3]);assert.deepEqual(order('updated'),[3,1,2]);
  assert.deepEqual(order('used'),[2,3,1]);assert.deepEqual(order('manual'),[1,2,3]);
});

test('pin only active always-carried memories and sort inside stable groups, without changing membership',()=>{
  const rows=[
    {id:1,grp:'日常',enabled:1,name:'指南 3'}, {id:2,grp:'项目',enabled:1,expanded:1,name:'指南 4'},
    {id:3,grp:'项目',enabled:0,expanded:1,name:'指南 1'}, {id:4,grp:'日常',enabled:1,name:'指南 2'},
    {id:5,grp:'',enabled:1,expanded:1,name:'指南 1'},
  ];
  const ids=groups=>groups.map(g=>g.items.map(r=>r.id));
  assert.deepEqual(ids(grouped(rows,'mem','manual')),[[2,5],[1,4],[3]]);
  const groups=grouped(rows,'mem','name');
  assert.deepEqual(ids(groups),[[5,2],[4,1],[3]]);
  assert.deepEqual(reorderPayload('mem',groups).map(r=>[r.id,r.grp,r.expanded]),[[5,'',1],[2,'项目',1],[4,'日常',0],[1,'日常',0],[3,'项目',1]]);
  for(const kind of ['secret','doc']) assert.deepEqual(ids(grouped(rows,kind,'name')),[[4,1],[3,2],[5]]);
  assert.deepEqual(ids(grouped(rows.map(r=>({...r,archived:1})),'mem','manual')),[[1,4],[2,3],[5]]);
});

test('group and row ordering change only position and group, never memory expansion or secret fields',()=>{
  const groups=grouped(list().value);groups[1].items.unshift(groups[0].items.pop());groups[1].items.reverse();
  assert.deepEqual(reorderPayload('mem',groups),[{id:2,grp:'',sort:10,expanded:0},{id:1,grp:'',sort:20,expanded:1}]);
  for (const kind of ['doc','secret']) assert.deepEqual(reorderPayload(kind,groups),[{id:2,grp:'',sort:10},{id:1,grp:'',sort:20}]);
  assert.deepEqual(statusPatch('archived'),{archived:1,enabled:0});assert.deepEqual(statusPatch('restore'),{archived:0});
  assert.deepEqual(statusPatch('always'),{enabled:1,expanded:1});assert.deepEqual(statusPatch('index'),{enabled:1,expanded:0});
});
