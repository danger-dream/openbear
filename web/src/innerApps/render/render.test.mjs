import test from 'node:test';
import assert from 'node:assert/strict';
import {acceptMessage, askRequest, objectIssue, selectionFor, STATE_LIMIT, validObject} from './guards.js';
import {exportHtml} from './export.js';
import {mixed, samples} from './renderFixture.mjs';

test('port messages are scoped, monotonic, bounded JSON; only typed inputs and locators cross the selection boundary', () => {
  const packet = {mountId: 'm', type: 'state', seq: 2};
  assert.equal(acceptMessage(packet, 'm', 1), true);
  for (const bad of [{mountId: 'stale'}, {seq: 1}, {seq: 0}, {seq: 1.5}, {seq: Infinity}, {type: null}]) {
    assert.equal(acceptMessage({...packet, ...bad}, 'm', 1), false);
  }
  const cycle = {}; cycle.child = cycle;
  assert.equal(validObject({items: [false, 12, {a:null}]}), true);
  for (const bad of [cycle, {n:NaN}, {credential:'x'}, {a:new Map()}, {a:Array(2)}, {a:'x'.repeat(17000)}, JSON.parse('{"__proto__":{}}')]) {
    assert.equal(validObject(bad), false);
  }
  const doc = {data:[{}]};
  assert.deepEqual(selectionFor(doc, {budget:60}), {label:'budget 60', indices:[], values:{budget:60}});
  assert.deepEqual(selectionFor({...doc, fields:{inputs:{plan:'string'}}}, {indices:[0], values:{plan:'A'}}).values, {plan:'A'});
  for (const bad of [{indices:[1]}, {indices:[0,0]}, {values:{budget:'60'}}, {label:'<b>x</b>', indices:[0]}, {values:{token:'x'}}]) {
    assert.equal(selectionFor(doc, bad), null);
  }
  assert.equal(askRequest({text:'openbear://ref/doc/8'}, null), null);
  assert.equal(askRequest({mode:'submit'}, null), null);
  assert.equal(askRequest({text:'解释一下'}, null).mode, 'fill');
  assert.equal(askRequest({text:'旧页', mode:'submit'}, null).mode, 'fill');
  assert.equal(askRequest({text:'未知', mode:'post'}, null), null);
});

test('state accepts the full serialized limit without relaxing other message budgets or reserved fields', () => {
  const value = '文'.repeat(18000) + '🔍'.repeat(23764);
  assert.equal(objectIssue({x:value}, STATE_LIMIT), '');
  assert.equal(objectIssue({x:value+'!'}, STATE_LIMIT), 'too_large');
  assert.equal(objectIssue({x:'x'.repeat(70000)}, STATE_LIMIT), 'too_large');
  assert.equal(objectIssue({token:'not permitted'}, STATE_LIMIT), 'invalid');
  assert.equal(validObject({x:value}), false);
});

test('offline mixed rows and units never include implicit IDs, hidden metrics or other data columns', () => {
  const fields = {...mixed.fields, id:'extra', metrics:['次数','extra'], units:{次数:'次', extra:'hidden-unit'}};
  const page = exportHtml({...mixed, fields});
  const sample = html => JSON.parse(html.match(/id="sample">(.*?)<\/script>/s)[1]);
  const copy = sample(page);
  assert.deepEqual(copy.fields.columns, mixed.fields.columns);
  assert.deepEqual(copy.fields.metrics, ['次数']);
  assert.deepEqual(copy.fields.unit, {次数:'次'});
  assert.deepEqual(copy.data[0], copy.data[2]);
  assert.equal(copy.data[3].次数, null);
  assert.equal(copy.data[3].复现, false);
  assert.doesNotMatch(page, /not-published|hidden-unit|<b>闪烁/);
  const trend = {...samples.trend, fields:{...samples.trend.fields, timeZone:'America/New_York'}};
  assert.equal(sample(exportHtml(trend)).fields.timeZone, 'America/New_York');
});

test('offline HTML is an allowlist projection; untrusted markup and undeclared libraries never execute', () => {
  for (const sample of Object.values(samples)) {
    const html = exportHtml({...sample, title:'</title><img src=x>', files:{private:'test-file-secret'},
      bindings:{target:'test-binding-secret'}, state:{private:'test-state-secret'}, manifest:{actions:[{name:'test-action-secret'}]}});
    assert.match(html, /^<!doctype html>/);
    assert.doesNotMatch(html, /test-(file|binding|state|action)-secret|app_fixture|<img src=x>|MessageChannel/);
    assert.match(html, /default-src 'none'/);
    if (sample.view === 'html') assert.match(html, /sandbox="allow-scripts"/);
    else assert.match(html, /application\/json/);
  }
  assert.throws(() => exportHtml({...samples.html, trusted:false}), /来源/);
  assert.throws(() => exportHtml({...samples.html, libs:['missing']}), /依赖/);
});
