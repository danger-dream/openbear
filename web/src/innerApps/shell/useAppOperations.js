import {onBeforeUnmount, ref, watch} from 'vue';
import {activeRunLabel, unknownEffect, verifyEffect} from '../runStatus.js';
import {randomUuid} from '../../utils/randomUuid.js';
import {request} from '../api.js';
import {setOwnerAccess} from '../ownerAccess.js';

// Only the host can remember a choice. The server rechecks saved grants at dispatch.
export function useAppOperations(app, writable, current) {
  const running = ref(false);
  let disposed = false, timer;
  const {appId} = app;
  const allowed = stage => !disposed && writable(stage);
  onBeforeUnmount(() => { disposed = true; clearTimeout(timer); app.task = ''; });

  // The shell owns progress even for pages that never call ob.watch. A page
  // poll postpones the fallback poll; neither path ever resubmits the action.
  function track(stage, run, result) {
    if (app.lastRun !== run || (result.seq != null && result.seq < run.seq)) return;
    clearTimeout(timer);
    run.seq = result.seq ?? run.seq;
    app.task = activeRunLabel(result.state);
    run.active = !!app.task;
    app.runNotice = unknownEffect(result) ? verifyEffect :
      ({partial:'任务仅部分完成', failed:'任务失败', interrupted:'任务已中断', paused:'任务已暂停'})[result.state] || '';
    if (run.active) timer = setTimeout(() => poll(stage, run), 1400);
  }
  function poll(stage, run) {
    if (!allowed(stage) || app.lastRun !== run || !run.active) return;
    task(stage, {runId: run.id, after: run.seq, resolve() {}, reject() {
      if (!allowed(stage) || app.lastRun !== run || !run.active) return;
      app.task = '';
      app.runNotice = '进度未同步，请核对运行记录。';
    }});
  }
  watch(() => current && allowed(current.value) ? current.value : null, stage => {
    clearTimeout(timer);
    if (!stage) return;
    const run = app.lastRun;
    if (run?.version !== stage.doc.version) app.task = app.runNotice = '';
    else if (run.active) poll(stage, run);
  });

  async function call(stage, {operation, args = {}, decision, scope, resolve, reject}) {
    const action = stage.doc.manifest?.actions?.find(item => item.name === operation);
    if (!allowed(stage) || !action || action.enabled === false || action.authorized === false) return reject(Error('此版本不可调用该操作'));
    if (running.value) return reject(Error('请先处理上一次请求'));
    running.value = true;
    const target = app.target;
    try {
      const slots = action.requires || [];
      if (slots.length) {
        const {bindings} = await request('settings', {appId});
        if (slots.some(({slot}) => !Object.hasOwn(bindings, slot) || !bindings[slot])) throw Error('所需资源尚未绑定');
      }
      if (!allowed(stage) || target !== app.target) throw Error('应用已变化，请重新打开');
      if (decision === 'remember') {
        await setOwnerAccess(stage.doc, scope, 'read');
        if (!allowed(stage) || target !== app.target) throw Error('应用已变化，请重新打开');
      }
      const saved = decision === 'saved' || decision === 'remember';
      const params = {appId, version: stage.doc.version, operation, args, requestId: randomUuid()};
      const result = saved ? await request('call_saved', {...params, scope}) : await request('call', params);
      if (!allowed(stage)) throw Error('应用已变化，请在运行记录中核对结果');
      if (result.runId) {
        app.lastRun = {id: result.runId, version: stage.doc.version, seq: 0};
        track(stage, app.lastRun, result);
      }
      app.notice = '';
      resolve(result);
    } catch (e) {
      app.notice = e.message;
      reject(e);
    } finally { running.value = false; }
  }
  async function task(stage, {runId, after = 0, resolve, reject}) {
    try {
      if (!allowed(stage) || !runId || !Number.isSafeInteger(after) || after < 0) throw Error('无法读取运行记录');
      const version = stage.doc.version;
      if (app.lastRun?.id !== runId || app.lastRun.version !== version) {
        // A restored view may reconnect, but a run ID alone is not sufficient.
        const {runs} = await request('runs');
        if (!allowed(stage) || !runs.some(r => r.appId === appId && r.version === version && r.runId === runId)) throw Error('运行记录不属于此版本');
        if (!app.lastRun?.active || app.lastRun.version !== version) app.lastRun = {id: runId, version, seq: 0};
      }
      const result = await request('task', {runId, after});
      if (!allowed(stage)) throw Error('应用已变化');
      if ((result.runId && result.runId !== runId) || (result.appId && result.appId !== appId) ||
          (result.version && result.version !== version)) throw Error('运行记录不属于此版本');
      if (app.lastRun.id === runId) track(stage, app.lastRun, result);
      resolve(result);
    } catch (e) { reject(e); }
  }
  return {running, call, task};
}
