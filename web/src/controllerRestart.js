import {ElMessage, ElMessageBox} from 'element-plus';
import {Api, apiError} from './api';
import {authMode} from './authMode.js';

export function controllerRestart(restarting, desktopClient) {
  function runningSummary(r = {}) {
    return `OpenBear ${r.openbearRuns || 0} · Rath ${r.rathTasks || 0} · 子进程 ${r.childProcesses || 0} · 操作 ${r.operations || 0}`;
  }

  async function requestRestart(force = false) {
    if (authMode.value !== 'controller') return;
    restarting.value = true;
    try {
      const data = await Api.systemRestart({ confirm: true, force, reason: "web settings page" });
      if (data?.ok === false) throw { response: { status: 400, data } };
      ElMessage.success("已调度 OpenBear 重启");
    } catch (error) {
      const resp = error?.response;
      if (resp?.status === 409 && resp.data?.running) {
        const r = resp.data.running;
        try {
          await ElMessageBox.confirm(`当前仍有运行中任务：${runningSummary(r)}。确认强制重启？`, "系统繁忙", {
            type: "warning",
            confirmButtonText: "强制重启",
            cancelButtonText: "取消"
          });
        } catch { return; }
        return requestRestart(true);
      }
      ElMessage.error(apiError(error));
    } finally {
      restarting.value = false;
    }
  }

  async function confirmRestart() {
    if (authMode.value !== 'controller') return;
    try {
      await ElMessageBox.confirm(desktopClient ? "确认重启 OpenBear 主控？客户端将短暂断开，重启完成后会通过 Telegram 发通知。" : "确认重启 OpenBear？当前 Web 会短暂断开，重启完成后会通过 Telegram 发通知。", "重启确认", {
        type: "warning",
        confirmButtonText: "重启",
        cancelButtonText: "取消"
      });
    } catch { return; }
    await requestRestart(false);
  }
  return confirmRestart;
}
