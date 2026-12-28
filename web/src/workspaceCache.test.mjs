import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkspaceCache, startWorkspaceCache, verifyWorkspace, workspaceSnapshot} from './workspaceCache.js';
import {assetHeaders, conversationPreview, statisticsSnapshot} from './workspacePreviews.js';
import {checkReloadEntry, reloadBlockReason} from './workspaceReload.js';

test('document and owner isolation, copy on read, expiry, LRU and clearing during an outstanding read', () => {
  let time = 0;
  const cache = createWorkspaceCache({maxEntries:2, maxChars:100, ttl:100, now:()=>time});
  const other = createWorkspaceCache();
  cache.bind('origin-A:owner'); other.bind('origin-B:owner');
  cache.begin('chat:a').save({title:'original'});
  cache.begin('chat:a').preview.title = 'local edit';
  assert.equal(other.begin('chat:a').preview, null);
  cache.begin('chat:b').save(['b']);
  assert.equal(cache.begin('chat:a').preview.title, 'original');
  cache.begin('chat:c').save(['c']);
  assert.equal(cache.begin('chat:b').preview, null);
  cache.begin('chat:a').save('big'.repeat(60));
  assert.equal(cache.begin('chat:a').preview, null);
  time += 101;
  assert.equal(cache.begin('chat:c').preview, null);
  const old = cache.begin('chat:c');
  cache.clear(); old.save(['stale']);
  assert.equal(cache.begin('chat:c').preview, null);
  cache.begin('chat:c').save(['new']);
  assert.equal(cache.bind('origin-A:another'), false);
  assert.equal(cache.begin('chat:c').preview, null);
});

test('only visible transcript text, asset headings and statistics are projected', () => {
  const preview = conversationPreview([
    {user:{content:'hidden',hidden:true}},
    {user:{content:'question',attachments:['private']},events:[
      {kind:'tool',message:{content:'tool data'}},
      {kind:'answer',message:{content:'answer'}},
      {kind:'answer',message:{live:true,content:'partial'}},
      {kind:'answer',hidden:true,message:{content:'hidden'}}]},
  ], {isHidden:item=>item.hidden});
  assert.deepEqual(preview,[{user:true,text:'question'},{user:false,text:'answer'}]);
  const row = {title:'title',content:'secret',fields:'secret',token:'secret',body:'secret',password:'secret',summary:{current:1}};
  assert.doesNotMatch(JSON.stringify([assetHeaders([row]), statisticsSnapshot(row)]), /secret/);
});

function workspace() {
  const browser = new EventTarget(), document = new EventTarget(), jobs = new Map();
  let account = 'A', sessions = 0, expired = 0;
  Object.assign(browser,{Event,document,location:new URL('https://controller.test/chat'),
    setTimeout(fn,ms) { jobs.set(fn,ms); return fn; }, clearTimeout(fn) { jobs.delete(fn); },
    async fetch(url,options) {
      sessions++;
      if (!account) throw Error('offline');
      return {ok:true, json:async()=>({ok:true,chatId:account})};
    },
  });
  browser.addEventListener('openbear:session-ended',()=>expired++);
  return {browser, jobs, account:value=>{account=value;}, expired:()=>expired, sessions:()=>sessions,
    hidden(value) { document.hidden = value; document.dispatchEvent(new Event('visibilitychange')); },
  };
}

test('resume never trusts an old session, hidden eviction and an ordinary clear event invalidate late writes', async t => {
  const h = workspace();
  t.after(startWorkspaceCache(h.browser));
  const read = () => workspaceSnapshot('docs:false');
  read().save(['first']);
  assert.equal(read().preview,null);
  await verifyWorkspace(); assert.deepEqual(read().preview,['first']);
  const old = read();
  h.browser.dispatchEvent(new Event('obd:clear-cache'));
  old.save(['late']); assert.equal(read().preview,null);
  read().save(['again']);
  h.hidden(true);
  assert.equal(read().preview,null);
  assert.equal(await verifyWorkspace(),false); assert.equal(h.sessions(),1);
  h.hidden(false); await verifyWorkspace(); assert.deepEqual(read().preview,['again']);
  h.hidden(true);
  for (const [evict,ms] of h.jobs) if (ms===300000) evict();
  h.hidden(false); await verifyWorkspace(); assert.equal(read().preview,null);
  h.account(''); h.hidden(true); h.hidden(false); assert.equal(await verifyWorkspace(),false);
  assert.equal(h.expired(),0);
  h.account('B'); h.hidden(true); h.hidden(false); assert.equal(await verifyWorkspace(),false);
  assert.equal(h.expired(),1); assert.equal(read().preview,null);
});

test('reload gate checks editors and rejects redirected, mismatched, missing or HTML assets', async () => {
  const page = new EventTarget(); page.Event = Event;
  assert.equal(reloadBlockReason(page),'');
  page.addEventListener('beforeunload',event=>event.preventDefault());
  assert.match(reloadBlockReason(page), /未保存/);
  let source = '/_i/account/assets/index-new.js', type = 'text/javascript', status = true;
  const browser = {__OPENBEAR_ASSET_BASE__:'/_i/account/',location:new URL('https://app.test/chat?id=chat'),
    DOMParser:class {parseFromString(){return {
      getElementById:()=>({}), querySelector:()=>({content:'new'}),
      querySelectorAll:selector=>selector.startsWith('script') ? [{getAttribute:()=>source}] : [],
    };}},
    fetch:async(url,options)=>{
      assert.equal(options.cache,'no-store'); assert.equal(options.redirect,'error');
      if (options.method==='HEAD') return {ok:status,headers:new Headers({'content-type':type})};
      return {ok:true,text:async()=>'<html>'};
    },
  };
  const check = expected=>checkReloadEntry(expected, new AbortController().signal, browser);
  assert.equal(await check('old'),false);
  assert.equal(await check('new'),true);
  type='text/html'; assert.equal(await check('new'),false);
  type='application/javascript'; status=false; assert.equal(await check('new'),false);
  status=true; source='/_i/someone-else/assets/index.js'; assert.equal(await check('new'),false);
  source='https://other.test/assets/index.js'; assert.equal(await check('new'),false);
});
