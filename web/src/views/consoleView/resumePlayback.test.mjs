import assert from 'node:assert/strict';
import test from 'node:test';
import {playbackAnchor, playbackSteps, throughStep} from './resumePlayback.js';

const hidden = event => !!event.hidden;
const tool = id => ({id, kind: 'tool', toolName: 'Read'});
const text = id => ({id, kind: 'answer', message: {content: id}});
const turn = (...events) => ({id: 'turn', events});
const anchor = playbackAnchor([turn(tool('before'), {kind: 'live_status', persistentRunIndicator: true})], hidden);

test('only new visible progress gets beats; preserve the final answer and the original turn', () => {
  const list = [turn(tool('before'), text('progress'), {...tool('hidden'), hidden: true}, tool('read'), text('answer'))];
  const cuts = playbackSteps(list, anchor, hidden);
  assert.deepEqual(cuts.map(cut => cut.event), ['progress', 'read']);
  const first = throughStep(list, cuts[0]);
  assert.equal(first[0].events.length, 2);
  assert.deepEqual([...first[0].resumeResults], [4]);
  assert.equal(list[0].events.length, 5);
  assert.equal(throughStep(list, null), list);
  assert.deepEqual(playbackSteps([turn(tool('before'), text('end'))], anchor, hidden), [anchor]);
  assert.deepEqual(playbackSteps([turn(tool('before'))], anchor, hidden), []);
  assert.deepEqual(playbackSteps([turn(tool('other'), text('end'))], anchor, hidden), []);
});

test('many missed rows and a continuation fit in seven beats even when the history window shifts', () => {
  const list = [turn(tool('before'), ...Array.from({length: 200}, (_, i) => tool(`step:${i}`))),
    {id: 'continuation', events: [text('progress'), tool('check'), text('answer')]}];
  const cuts = playbackSteps(list, anchor, hidden);
  assert.ok(cuts.length > 1 && cuts.length <= 7);
  assert.equal(cuts.at(-1).event, 'check');
  assert.equal(throughStep(list, cuts[0]).length, 1);
  const older = {id: 'prior', events: []};
  const late = [...list, {id: 'live', events: [text('new')]}];
  assert.equal(throughStep([older, ...late], cuts.at(-1)).at(-1).events.at(-1).id, 'check');
  assert.equal(throughStep(late, null), late);
  assert.equal(throughStep(late, {turn: 'removed', event: 'deleted'}), late);
});

test('confirmations, interruptions and errors win both before and during playback', () => {
  const events = [tool('before'), tool('after'), tool('more')];
  const [step] = playbackSteps([turn(...events)], anchor, hidden);
  for (const event of [{kind: 'user_interaction'}, {kind: 'live_status', interruption: true},
    {...text('error'), failure: true}, {kind: 'model_retry', retry: {active: true}}]) {
    const list = [turn(...events, {id: 'alert', ...event})];
    assert.deepEqual(playbackSteps(list, anchor, hidden), []);
    assert.equal(throughStep(list, step), list);
  }
});
