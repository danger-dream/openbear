import test from 'node:test';
import assert from 'node:assert/strict';
import {applyCatalogPacket, loadReferencePinyin, referenceCatalog, searchReferences, stopReferenceCatalog} from './catalog.js';

test('pinyin forms arrive with the dictionary and fill in records already loaded', async () => {
  stopReferenceCatalog({clear: true});
  applyCatalogPacket({type: 'snapshot', epoch: 'e', seq: 1, includeArchived: false, items: [
    {key: 'doc:1', kind: 'doc', id: '1', label: '发布流程', group: '文档'},
    {key: 'doc:2', kind: 'doc', id: '2', label: '巡检清单', group: '文档'},
  ]});
  assert.equal(referenceCatalog.pinyinReady, false);
  assert.deepEqual(searchReferences('发布').map(item => item.id), ['1'], 'Chinese text matches before the dictionary, and only what contains it');
  assert.equal(searchReferences('fabu').length, 0, 'no pinyin forms yet');
  await loadReferencePinyin();
  assert.equal(referenceCatalog.pinyinReady, true);
  assert.equal(referenceCatalog.items[0].pinyin, 'fabuliucheng');
  assert.equal(referenceCatalog.items[0].initials, 'fblc');
  assert.equal(searchReferences('fabu')[0].id, '1');
  assert.equal(searchReferences('fblc')[0].id, '1');
});

test('streamed revisions preserve search and sizes until the title, group or length changes', async () => {
  stopReferenceCatalog({clear: true});
  await loadReferencePinyin();
  const row = {key: 'chat:1', kind: 'chat', id: '1', label: '发布流程', group: '项目', bodyChars: 42};
  applyCatalogPacket({type: 'snapshot', epoch: 'e', seq: 1, items: [row]});
  const initial = referenceCatalog.referenceSizes;
  const patch = (seq, changes) => applyCatalogPacket({type: 'patch', epoch: 'e', seq, previousSeq: seq - 1,
    upserts: [{...row, revision: seq, ...changes}]});
  patch(2, {recentTurnChars: [42]});
  assert.equal(referenceCatalog.referenceSizes, initial);
  assert.deepEqual(searchReferences('fblc')[0].recentTurnChars, [42]);
  patch(3, {label: '巡检清单', group: '运维', bodyChars: 0});
  assert.equal(searchReferences('xjqd')[0].pathText, '运维');
  assert.equal(searchReferences('fblc').length, 0);
  assert.equal(referenceCatalog.referenceSizes.get('chat:1::full:'), 0);
  assert.equal(initial.get('chat:1::full:'), 42);
});
