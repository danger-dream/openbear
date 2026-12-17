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
