import '../../domTestEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp, nextTick, shallowReactive} from 'vue';
import {Api} from '../../api.js';
import {answerDisplays, panelWidth} from './answer.js';
import {useAppDocument} from './useAppDocument.js';
import {useAppOperations} from './useAppOperations.js';

const first = {appId:'a', displayId:'d1', snapshot:'s1', version:1, intent:'inline'};
const second = {...first, displayId:'d2', version:2, snapshot:'s2'};

test('only valid registered inline references, latest edit per application, replay ignored', () => {
  const other = {...first, appId:'b', displayId:'d3'};
  assert.deepEqual(answerDisplays([null, {}, first, other, second, first]), [second, other]);
  assert.deepEqual(answerDisplays([{...first, version:0}, {...other, snapshot:''}, {...first, intent:'other'}]), []);
  assert.deepEqual(answerDisplays('text'), []);
});

test('the split is based on usable width and leaves 540 px for chat', () => {
  assert.equal(panelWidth(919), 0);
  assert.equal(panelWidth(920, 520), 380);
  assert.equal(panelWidth(1020, 520), 480);
  assert.equal(panelWidth(1200), 456);
  assert.equal(panelWidth(1700), 480);
  assert.equal(panelWidth(1700, 600), 520);
});

function mount(t, handler) {
  const calls = [];
  const original = Api.innerApp;
  Api.innerApp = async input => { calls.push(input); return handler(input); };
  const app = shallowReactive({appId:'a', latest:1, target:{}});
  let view, ops;
  const root = createApp({setup() {
    view = useAppDocument(app, () => { app.deleted = true; });
    ops = useAppOperations(app, view.writable, view.current);
    return () => null;
  }});
  root.mount(document.createElement('div'));
  t.after(() => { root.unmount(); Api.innerApp = original; });
  return {app, view, ops, calls};
}
const settle = async () => { await nextTick(); await new Promise(resolve => setImmediate(resolve)); };
const doc = {...first, latest:1, trusted:true, view:'html', manifest:{actions:[{name:'read', requires:[{slot:'machine'}]}]}};
const request = (ops, stage, operation) => new Promise((resolve, reject) => ops.call(stage,{operation,resolve,reject}));

test('only the active ready revision can save/call; preview never inherits current state or authorizations', async t => {
  let latest = 1, bindings = {};
  const {app, view, ops, calls} = mount(t, p => {
    if (p.action === 'settings') return {bindings};
    if (p.action === 'call') return {runId:'r'};
    if (p.action === 'task') return {state:'completed'};
    return {doc:{...doc, latest}, state:{budget:60}};
  });
  await settle();
  const current = view.stages.value[0];
  await assert.rejects(request(ops, current, 'read'));
  view.ready(current);
  await assert.rejects(request(ops, current, 'notDeclared'));
  await assert.rejects(request(ops, current, 'read'));
  assert.equal(calls.some(p => p.action === 'call'), false);
  bindings = {machine:'local'};
  assert.deepEqual(await request(ops, current, 'read'), {runId:'r'});
  const result = await new Promise((resolve, reject) => ops.task(current, {runId:'r',after:3,resolve,reject}));
  assert.equal(result.state, 'completed');
  assert.equal(calls.at(-1).after, 3);
  latest = 2;
  app.target = {version:1,snapshot:'s1'};
  await settle();
  const old = view.stages.value.at(-1);
  assert.deepEqual(old.state, {});
  view.ready(old);
  view.state(old, {budget:10});
  assert.deepEqual(app.viewState, {budget:60});
  await assert.rejects(request(ops, old, 'read'));
  await assert.rejects(request(ops, current, 'read'));
  assert.equal(calls.filter(p => p.action === 'call').length, 1);
});

test('a failed replacement leaves the last picture in place, retry only reads, late events cannot commit it', async t => {
  let latest = 1;
  const {app, view, calls} = mount(t, () => ({doc:{...doc,...(latest === 2 ? second : first), latest}}));
  await settle();
  const old = view.stages.value[0];
  view.ready(old);
  latest = 2;
  app.target = {};
  await settle();
  const broken = view.stages.value.at(-1);
  view.fail(broken,'failed');
  assert.equal(view.current.value, old);
  await view.retry();
  view.ready(broken);
  assert.equal(view.current.value, old);
  view.ready(view.stages.value.at(-1));
  assert.equal(view.doc.value.version, 2);
  assert.ok(calls.every(p => p.action === 'get'));
});

test('reopen uses the latest server state; edits are conditional and a conflict keeps local input', async t => {
  let remote = {n:4}, revision = 2;
  const {app, view, calls} = mount(t, p => {
    if (p.action === 'get') return {doc, state:remote, stateRevision:revision};
    if (p.version !== doc.version || p.stateRevision !== revision) throw {response:{data:{code:'state_conflict'}}};
    remote = p.state;
    return {ok:true, stateRevision:++revision};
  });
  const ready = async () => { await settle(); view.ready(view.stages.value.at(-1)); return view.current.value; };
  await ready();
  remote = {n:11}; revision++;
  app.target = {check:true};
  const stage = await ready();
  assert.deepEqual(stage.state, {n:11});
  assert.ok(calls.every(p => p.action === 'get'));
  const edit = n => new Promise(resolve => view.state(stage, {n}, resolve));
  assert.equal(await edit(12), true);
  assert.equal(await edit(13), true);
  assert.deepEqual(calls.filter(c => c.action === 'state').map(c => c.stateRevision), [3,4]);
  remote = {n:22}; revision++;
  assert.equal(await edit(31), false);
  app.target = {};
  assert.deepEqual((await ready()).state, {n:31});
  assert.deepEqual(remote, {n:22});
  assert.match(app.drafts.get(doc.version).warning, /其他位置/);
  assert.equal(calls.filter(p => p.action === 'state').length, 3);
  await view.discard();
  assert.deepEqual((await ready()).state, {n:22});
  assert.equal(app.drafts.size, 0);
});

for (const [from, to, revision, restore] of [
  ['breakdown', 'breakdown', 3, true], ['breakdown', 'breakdown', 4, false],
  ['breakdown', 'html', 3, false], ['html', 'html', 3, false], ['html', 'breakdown', 3, false],
]) {
  test(`pending chart state on live update: ${from} to ${to}, saved revision ${revision}`, async t => {
    let version = 1;
    const {app, view, calls} = mount(t, () => ({
      doc: {...(version === 1 ? first : second), view: version === 1 ? from : to, latest: version, trusted: true},
      state: {key: 'saved'}, stateRevision: version === 1 ? 3 : revision,
    }));
    await settle();
    const original = view.stages.value[0];
    view.ready(original);
    view.state(original, {key: 'local', identity: '["breakdown",null,null,null]'});
    view.select(original, {label: 'old selection', indices: [1]});
    app.latest = version = 2;
    app.target = {};
    await settle();
    const next = view.stages.value.at(-1);
    assert.equal(next.state.key, restore ? 'local' : 'saved');
    assert.equal(next.selection, null, 'the new chart recomputes labels and indices from its own data');
    assert.ok(calls.every(call => call.action === 'get'));
    view.ready(next);
    if (restore) assert.equal(app.drafts.has(1), false);
  });
}

test('an initial request cannot outlive a revision change while checking resource bindings', async t => {
  let release;
  const {app, view, ops, calls} = mount(t, p => {
    if (p.action === 'settings') return new Promise(resolve => { release = resolve; });
    return {doc};
  });
  await settle();
  const stage = view.stages.value[0];
  view.ready(stage);
  const result = new Promise((resolve, reject) => ops.call(stage, {operation:'read',decision:'saved',scope:'demo',resolve,reject}));
  app.latest = 2;
  release({bindings:{machine:'demo'}});
  await assert.rejects(result, /变化/);
  assert.equal(calls.some(p => p.action === 'call_saved'), false);
});

test('host honors first terminal receipt and tracks unfinished runs without a page subscription', async t => {
  let answer = {state:'completed',seq:2,runId:'short',result:0};
  const {app, view, ops, calls} = mount(t, p => {
    if (p.action === 'settings') return {bindings:{machine:'demo'}};
    if (p.action === 'call') return answer;
    if (p.action === 'task') return {...answer, state:'cancelled', seq:3, effectUnknown:true};
    return {doc};
  });
  await settle();
  const stage = view.stages.value[0];
  view.ready(stage);
  assert.equal((await request(ops, stage, 'read')).result, 0);
  assert.equal(app.task, '');
  answer = {runId:'async',state:'queued',seq:1};
  await request(ops, stage, 'read');
  assert.equal(app.task, '排队中');
  await new Promise(resolve => setTimeout(resolve, 1650));
  assert.deepEqual(calls.filter(p => p.action === 'task').map(p => p.runId), ['async']);
  assert.equal(app.task, '');
  assert.match(app.runNotice, /核实/);
});
