import test from 'node:test';
import assert from 'node:assert/strict';
import {applyOperationFrame, projectOperationMessages} from '../../timelineProjection.js';
import {conversationTimelineEntries} from '../../views/consoleView/conversationTimeline.js';
import {conversationWorkChunks, finalAnswerIndices, isInlineProcess, lastAnswerIndex} from '../../views/consoleView/conversationWork.js';
import {replyMarkdownText} from '../../views/consoleView/replyMarkdownShare.js';

const text = '**空间**  \n剩余 70 GiB。';
const display = {appId:'disk', displayId:'d1', version:1, snapshot:'s1', intent:'inline', summary:text};
const receipt = {opType:'assistant_message', opId:'presentation:d1', payload:{text, presentations:[display],
  presentationOnly:true, answerSource:'runtime', answerType:'presentation', complete:true}};
const reply = {opType:'assistant_message', opId:'answer', payload:{text, answerSource:'runtime', answerType:'final', complete:true}};
const tool = {opType:'tool', opId:'tool', payload:{toolName:'WorkItem', result:'ok'}};
const project = ops => projectOperationMessages(ops).flatMap(m => m.localTimeline || []);
const entries = events => conversationTimelineEntries(events);
const chunks = events => conversationWorkChunks(entries(events), finalAnswerIndices(events));

test('receipt is visible while running; identical adjacent final owns the one row, with both ids still searchable', () => {
  const store = {};
  const send = (op, displaySeq) => applyOperationFrame(store, {...op, turnId:'t', action:'end', revision:1, displaySeq});
  send(tool, 1);
  send(receipt, 2);
  const before = chunks(project([...store.operationsById.values()]));
  assert.deepEqual(before.map(c => c.kind), ['work', 'exposed']);
  send(reply, 3);
  send(receipt, 2); // replayed frame
  const operations = [...store.operationsById.values()];
  for (const snapshot of [operations, JSON.parse(JSON.stringify(operations))]) {
    const events = project(snapshot);
    const visible = entries(events);
    assert.equal(visible.length, 2);
    const {event, index} = visible.at(-1);
    assert.equal(index, lastAnswerIndex(events));
    assert.equal(event.id, reply.opId);
    assert.equal(event.presentationId, receipt.opId);
    assert.equal(event.operation.payload.answerType, 'final');
    assert.equal(chunks(events).at(-1).key, before.at(-1).key);
    assert.deepEqual(event.message.presentations, [display]);
    assert.equal(replyMarkdownText(visible), text);
    assert.equal(events.at(-1).message.presentations, undefined, 'durable events unchanged');
    const hide = id => conversationTimelineEntries(events, undefined, undefined, e => e.id === id).at(-1).event;
    assert.equal(hide(reply.opId).id, receipt.opId);
    assert.equal(hide(receipt.opId).message.presentations, undefined);
  }
});

test('no merging across operations, live text, errors, other displays or edits to Markdown', () => {
  for (const changes of [{text:text+'！'}, {text:text.replace('  ', ' ')}, {complete:false}, {error:true},
    {answerType:'progress'}, {segmentBoundary:true}, {presentations:[{...display,displayId:'d2'}]}]) {
    const changed = {...reply, payload:{...reply.payload, ...changes}};
    assert.equal(entries(project([receipt, changed])).length, 2);
  }
  assert.equal(entries(project([receipt, tool, reply])).length, 3);
  assert.equal(entries(project([reply, {...reply, opId:'answer2'}])).length, 2);
  assert.equal(entries(project([reply, receipt])).length, 2);
});

test('a card and interaction survive later answers, interruptions and failures outside ordinary work', () => {
  const events = project([receipt, tool, {opId:'question', opType:'user_interaction', payload:{interaction:{action:'confirm'}}},
    {opId:'steer', opType:'user_message', payload:{interruption:true, text:'继续'}}, reply,
    {opId:'failure', opType:'assistant_message', payload:{text:'中断', error:true, complete:true}}]);
  assert.deepEqual(chunks(events).flatMap(c => c.entries.map(e => [c.kind, e.event.id])), [
    ['exposed',receipt.opId], ['work',tool.opId], ['exposed','question'], ['exposed','steer'], ['exposed',reply.opId], ['exposed','failure'],
  ]);
  const cut = {...reply, payload:{text:'进度', complete:true, segmentBoundary:true}};
  assert.equal(chunks(project([receipt, tool, cut]))[0].kind, 'exposed');
});

test('legacy empty display is an answer; its reasoning stays in the work disclosure', () => {
  const events = project([{...reply,payload:{text:'',complete:true,presentations:[display]}}]);
  assert.equal(lastAnswerIndex(events), 0);
  assert.equal(isInlineProcess(entries(events)[0]), false);
  events[0].message.reasoning = '旧版思考';
  assert.deepEqual(entries(events).map(e => [e.part,isInlineProcess(e)]), [['reasoning',true],['answer',false]]);
  assert.deepEqual(chunks(events).map(c => c.kind), ['work','exposed']);
  assert.equal(replyMarkdownText(entries(events)), '');
});
