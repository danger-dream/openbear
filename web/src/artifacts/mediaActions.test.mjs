import test from 'node:test';
import assert from 'node:assert/strict';
import {addMediaToDraft} from './mediaActions.js';

const source = {kind:'video', record:{identity:{downloadUrl:'/video?download=1'},
  metadata:{mimeType:'video/mp4',fileName:'原视频.mp4',sizeBytes:3}}};
function fixture(t, fetcher) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = fetcher;
  const timeline = {dataset:{mediaDraft:'one'}}, files = [];
  const root = {isConnected:true, closest:()=>timeline, dispatchEvent(event) {
    files.push(event.detail.file);
    event.detail.error='';
  }};
  return {root,timeline,files};
}

test('a late media read never lands in a different draft', async t => {
  let finish;
  const {root,timeline,files}=fixture(t, () => new Promise(resolve => {finish=resolve;}));
  const loading = addMediaToDraft(root,source,new AbortController().signal);
  timeline.dataset.mediaDraft='two';
  finish(new Response(Uint8Array.of(1,2,3)));
  await assert.rejects(loading,/切换聊天/);
  assert.equal(files.length,0);
});

test('unavailable, truncated or mismatched downloads do not create an attachment', async t => {
  const results=[new Response(null,{status:404}),new Response(Uint8Array.of(1)),new Response('bad',{headers:{'content-type':'text/html'}})];
  const {root,files}=fixture(t, () => results.shift());
  for (const reason of [/404/,/不完整/,/格式/]) await assert.rejects(addMediaToDraft(root,source,new AbortController().signal),reason);
  assert.equal(files.length,0);
});

test('external images are read without credentials and keep their original bytes', async t => {
  const {root,files}=fixture(t,(href,init)=>{
    assert.equal(init.credentials,'omit');
    assert.equal(init.referrerPolicy,'no-referrer');
    return new Response(Uint8Array.of(1,2,3),{headers:{'content-type':'image/jpeg'}});
  });
  await addMediaToDraft(root,{kind:'image',href:'https://example.test/image'},new AbortController().signal);
  assert.equal(files.length,1);
  assert.equal(files[0].name,'image.jpg');
  assert.deepEqual(new Uint8Array(await files[0].arrayBuffer()),Uint8Array.of(1,2,3));
});
