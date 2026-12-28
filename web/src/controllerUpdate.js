import {ElMessageBox} from 'element-plus';

function formatBusySummary(running) {
  if (!running) return "";
  const parts = [];
  if (running.openbearRuns) parts.push(`OpenBear ${running.openbearRuns} 个`);
  if (running.rathTasks) parts.push(`Rath ${running.rathTasks} 个`);
  if (running.childProcesses) parts.push(`子进程 ${running.childProcesses} 个`);
  if (running.operations) parts.push(`操作 ${running.operations} 个`);
  return parts.join("、");
}

export async function confirmControllerUpdate(info) {
  const latest = info.latest?.version || "";
  const previewRestart = info.latest?.requiresRestart !== false;
  if (info.dirtyWorktree) {
    try {
      await ElMessageBox.confirm(
        "当前目录是带未提交改动的 git 工作区。继续更新会用发行包覆盖这些文件。",
        "覆盖工作区",
        { confirmButtonText: "仍然更新", cancelButtonText: "取消", type: "warning" },
      );
    } catch { return; }
  }
  let force = false;
  if (info.running?.busy && previewRestart) {
    try {
      await ElMessageBox.confirm(
        `当前还有运行中的任务（${formatBusySummary(info.running) || "忙碌"}）。停止更新，还是强制更新？强制更新会中断这些任务。`,
        "有任务在运行",
        { confirmButtonText: "强制更新", cancelButtonText: "停止更新", type: "warning" },
      );
      force = true;
    } catch { return; }
  }
  try {
    await ElMessageBox.confirm(
      previewRestart
        ? `确认更新到 v${latest}？后端变更时服务会重启。`
        : `确认更新到 v${latest}？若现场只换了前端，刷新即可。`,
      "确认更新",
      { confirmButtonText: "开始更新", cancelButtonText: "取消", type: "warning" },
    );
  } catch { return; }
  return {confirm:true, force, allowDirty:Boolean(info.dirtyWorktree)};
}
