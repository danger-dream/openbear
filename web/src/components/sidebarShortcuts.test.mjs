import test from 'node:test';
import assert from 'node:assert/strict';
import {ref} from 'vue';
import {siteUrl, useSidebarShortcuts} from './sidebarShortcuts.js';

test('site addresses allow private hosts and ports but never scripts or userinfo', () => {
  for (const invalid of ['', 'file:///tmp', 'javascript:void(0)', 'data:text/html,test', 'https://u:p@server', 'https://a\\b']) assert.equal(siteUrl(invalid), null);
  assert.equal(siteUrl('127.0.0.1:8081/p').href, 'https://127.0.0.1:8081/p');
  assert.equal(siteUrl('http://[::1]:8080/').href, 'http://[::1]:8080/');
});

test('main and more keep independent orders across reloads and temporarily disabled pages', t => {
  const data = new Map(), forgotten = [], keys = ['console','docs','servers','skills','mcp'];
  const old = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)}});
  t.after(() => { if (old) Object.defineProperty(globalThis,'localStorage',old); else delete globalThis.localStorage; });
  const rows = ref(keys.map(key => ({key})));
  const create = () => useSidebarShortcuts(rows, keys, {warn:assert.fail,forget:key=>forgotten.push(key)});
  const ids = items => items.map(i => i.key);
  let layout = create();
  assert.deepEqual(ids(layout.more), []);
  layout.move(rows.value[3],'more'); layout.move(rows.value[4],'more');
  layout.reorder('more',1,0); layout.reorder('main',1,2);
  assert.ok(layout.save({url:'docs.example', keep:true}, 'main'));
  const site = layout.sites[0];
  rows.value = rows.value.filter(i => i.key !== 'servers');
  layout = create();
  assert.deepEqual(ids(layout.main), ['console','docs',site.key]);
  assert.deepEqual(ids(layout.more), ['mcp','skills']);
  rows.value.push({key:'servers'});
  assert.deepEqual(ids(layout.main), ['console','servers','docs',site.key]);
  layout.save({...site,label:'Demo'},'more');
  assert.deepEqual(forgotten, []);
  layout.save({...site,external:true},'more');
  assert.deepEqual(forgotten, [site.key]);
  assert.equal(create().sites[0].keep, false);
  layout.remove(site.key); layout.move(rows.value[0],'more');
  assert.deepEqual(ids(create().more), ['mcp','skills']);
  assert.equal(layout.save({...site,label:'stale'},'main'),false);
  assert.deepEqual(create().sites, []);
});

test('independent site and navigation packets preserve local slots without echo or stale windows', t => {
  const data = new Map(), forgotten = [], changes = [], keys = ['console','docs','skills'];
  const old = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)}});
  t.after(() => { if (old) Object.defineProperty(globalThis,'localStorage',old); else delete globalThis.localStorage; });
  const create = () => useSidebarShortcuts(ref(keys.map(key => ({key}))), keys, {
    warn:assert.fail, forget:key=>forgotten.push(key), changed:groups=>changes.push(Object.keys(groups)),
  });
  const local = {key:'site-12345678-1234-4234-8234-123456789abc', label:'本机',url:'https://example.test/',external:false,keep:true,icon:'globe'};
  const shared = {...local, key:'site-12345678-1234-4234-8234-123456789def', label:'已合并'};
  const rail = create();
  rail.apply({sites:[local], navigation:{order:['skills',local.key,'console','docs'],more:['docs',local.key]}});
  rail.apply({sites:[shared]});
  assert.deepEqual(create().snapshot(), {sites:[shared],navigation:{order:['skills',shared.key,'console','docs'],more:['docs',shared.key]}});
  rail.apply({navigation:{order:keys,more:[]}});
  assert.deepEqual(rail.more.map(item=>item.key),[shared.key]);
  rail.apply({sites:[{...shared, label:'新版', icon:'compass'}]});
  assert.deepEqual(forgotten,[local.key]);
  rail.apply({sites:[{...shared, keep:false}]});
  rail.apply({sites:[{...shared, url:'javascript:void(0)'}]});
  assert.deepEqual(rail.sites,[{...shared, keep:false}]);
  rail.apply({sites:[]});
  assert.deepEqual(forgotten,[local.key,shared.key,shared.key]);
  assert.deepEqual(create().snapshot(),{sites:[],navigation:{order:keys,more:[]}});
  assert.deepEqual(changes,[]);
  rail.save({url:'docs.example'},'more');
  rail.move(rail.sites[0],'main');
  rail.save({...rail.sites[0],label:'文档'},'main');
  rail.remove(rail.sites[0].key);
  assert.deepEqual(changes,[['sites','navigation'],['navigation'],['sites'],['sites','navigation']]);
});
