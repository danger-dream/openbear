import test from 'node:test';
import assert from 'node:assert/strict';
import {finalAnswerIndices} from './conversationWork.js';
const answer = (content, payload) => ({kind:'answer', message:{content}, operation:{opType:'assistant_message', status:'completed', payload:{complete:true,segmentBoundary:true,...payload}}});
const tool = name => ({kind:'tool',calls:[{name}],operation:{opType:'tool'}});
const report = answer('完整报告\n\n多项诊断和证据。', {answerType:'candidate',continuationReason:'work_items'});
const progress = answer('更新面板', {answerType:'progress'});
const last = answer('已暂停',{segmentBoundary:false, answerType:'final'});
const shown = events => [...finalAnswerIndices(events)].sort((a,b)=>a-b);

test('a work-item check and bookkeeping cannot bury the answer', () => {
  assert.deepEqual(shown([report,progress,tool('WorkItem'),last]),[0,3]);
  assert.deepEqual(shown([report,tool('Bash'),last]),[2]);
  assert.deepEqual(shown([report,{kind:'live_status',interruption:true},last]),[2]);
  assert.deepEqual(shown([progress,tool('WorkItem'),last]),[2]);
});
test('explicit finals survive tool boundaries, not identical retransmissions', () => {
  const first = answer('短结论',{answerType:'final',answerSource:'provider'});
  assert.deepEqual(shown([first,tool('Bash'),last]),[0,2]);
  assert.deepEqual(shown([first,tool('WorkItem'),answer('短结论',{segmentBoundary:false,answerType:'final'})]),[2]);
});
test('historical evidence is necessary; no length-only promotion', () => {
  const text = '分析报告\n\n'+'调查'.repeat(1200);
  const legacy = answer(text, {answerSource:'history',answerType:'candidate'});
  assert.deepEqual(shown([legacy,progress,tool('WorkItem'),last]),[0,3]);
  assert.deepEqual(shown([answer(text,{}),tool('WorkItem'),last]),[2]);
  assert.deepEqual(shown([legacy,tool('Edit'),last]),[2]);
  assert.deepEqual(shown([legacy,tool('WorkItem'),answer(text,{segmentBoundary:false})]),[2]);
});

test('waits, errors and progress remain distinct from completed reports', () => {
  const interim = answer('仍在等待', {answerType:'progress',continuationReason:'agent_wait'});
  assert.deepEqual(shown([interim,tool('AgentWait'),last]),[2]);
  assert.deepEqual(shown([report,tool('WorkItem'),{kind:'model_retry'},last]),[0,3]);
  assert.deepEqual(shown([report,{kind:'user_interaction'},last]),[2]);
  assert.deepEqual(shown([progress,tool('Bash')]),[]);
  assert.deepEqual(shown([answer('被截断',{answerType:'incomplete'}),last]),[1]);
});

test('actions after the last text also count when recovering a historical report', () => {
  const earlier = answer('调查结论\n\n此前准备采用的方案', {answerType:'candidate',answerSource:'history'});
  assert.deepEqual(shown([earlier,last,tool('Read'),{kind:'model_retry'}]),[1]);
});

test('reasoning within an answer does not fold its first sentence, but explicit commentary stays folded', () => {
  const part = answer('不要删除。', {segmentBoundary:undefined, answerType:'progress', answerSource:'runtime'});
  const reasoning = {kind:'answer', message:{content:'',reasoning:'继续说明'}};
  const end = answer('请先备份。', {segmentBoundary:false, answerType:'final'});
  assert.deepEqual(shown([part,reasoning,end]),[0,2]);
  assert.deepEqual(shown([part,reasoning,part,reasoning,end]),[0,2,4]);
  assert.deepEqual(shown([part,reasoning,tool('Read'),end]),[3]);
  assert.deepEqual(shown([answer('还在查', {segmentBoundary:false,answerType:'progress',answerSource:'provider'}),reasoning,end]),[2]);
});
