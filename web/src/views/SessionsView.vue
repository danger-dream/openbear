<script setup>
import { CircleCheck, Compass, Info, LoaderCircle, LogOut, MapPin, Monitor, RefreshCw, Smartphone } from "@lucide/vue";
import { computed, ref } from "vue";
import AdminPage from './desktopAdmin/AdminPage.vue';
import LoginDevices from './desktopAdmin/LoginDevices.vue';
import {useAdminPage} from './desktopAdmin/useAdminPage.js';
import { ElMessage, ElMessageBox } from "element-plus";
import { Api, apiError } from "../api";
import ManagedAccountForm from './ManagedAccountForm.vue';
import { isGateway, endPageSession } from '../sessionBoundary.js';
import { retireGatewayPush } from '../pwa/pushClient.js';
import {
  describeSessionUserAgent,
  formatSessionTime,
  relativeSessionTime,
} from "../sessionPresentation.js";

const props = defineProps({desktopSettings: {type: Boolean, default: false}});
const {panel, active} = useAdminPage(loadSessions, props.desktopSettings);
const loadError = ref('');
const loading = ref(false);
const revokingId = ref('');
const sessions = ref([]);

const activeCount = computed(() => sessions.value.length);
const otherCount = computed(() => sessions.value.filter((item) => !item.current).length);

function okOrThrow(data) {
  if (data?.ok === false) throw new Error(data.error || "操作失败");
  return data;
}

function sessionDevice(item) {
  return describeSessionUserAgent(item?.userAgent || "");
}

async function loadSessions() {
  if (!active.value || loading.value || (props.desktopSettings && revokingId.value)) return;
  loading.value = true;
  loadError.value = '';
  try {
    const data = okOrThrow(await Api.authSessions());
    sessions.value = Array.isArray(data.items) ? data.items : [];
  } catch (error) {
    if (props.desktopSettings) loadError.value = `登录设备刷新失败：${apiError(error)}`;
    else ElMessage.error(apiError(error));
  } finally {
    loading.value = false;
  }
}

async function revokeSession(item) {
  if (!item || revokingId.value) return;
  const device = sessionDevice(item);
  const title = item.current ? "退出当前设备？" : "撤销这台设备的登录？";
  const message = item.current
    ? "撤销后当前页面会立即回到登录页，其他设备不受影响。"
    : `${device.label} 将立即失去访问权限，再次使用时需要重新登录。`;
  try {
    await ElMessageBox.confirm(message, title, {
      type: "warning",
      confirmButtonText: item.current ? "退出当前设备" : "撤销登录",
      cancelButtonText: "取消",
      distinguishCancelAndClose: true,
    });
  } catch {
    return;
  }
  await commitRevoke(item);
}

// Both confirmations use the same session boundary, including gateway logout.
async function commitRevoke(item) {
  if (!item || revokingId.value || !active.value) return;
  revokingId.value = String(item.id);
  try {
    if (item.current && isGateway()) await retireGatewayPush();
    const data = item.current && isGateway() ? {...okOrThrow(await Api.logout()), current: true} : okOrThrow(await Api.revokeAuthSession(item.id));
    if (data.current) {
      endPageSession({broadcast: true});
      window.location.replace("/login");
      return;
    }
    sessions.value = sessions.value.filter((entry) => String(entry.id) !== String(item.id));
    ElMessage.success("该设备的登录已撤销");
  } catch (error) {
    if (error?.response?.data?.error === "session_not_found") {
      sessions.value = sessions.value.filter((entry) => String(entry.id) !== String(item.id));
      ElMessage.info("该登录已经失效或被撤销");
    } else {
      ElMessage.error(apiError(error));
    }
  } finally {
    revokingId.value = '';
  }
}

</script>

<template>
  <AdminPage v-if="desktopSettings" ref="panel" class="settings-ui" title="登录设备" :busy="loading" :disabled="!!revokingId"
    :error="loadError" :count="activeCount ? `${activeCount} 台设备已登录` : ''" @refresh="loadSessions">
    <ManagedAccountForm />
    <LoginDevices :items="sessions" :active="active" :loading="loading" :failed="!!loadError" :revoking-id="revokingId" @revoke="commitRevoke"/>
  </AdminPage>
  <section v-else class="sessions-view settings-ui h-full min-h-0 flex flex-col bg-macbg" v-loading="loading">
    <header class="settings-page-header sessions-header h-14 shrink-0 flex items-center justify-between gap-4 px-3 sm:px-6 border-b border-macborder bg-ob-surface/75 backdrop-blur">
      <div class="min-w-0">
        <div class="flex min-w-0 items-center gap-2">
          <h1 class="text-base font-semibold whitespace-nowrap">登录设备</h1>
          <span class="text-xs text-macsub">查看并撤销仍可访问 OpenBear 的设备登录</span>
        </div>
      </div>
      <button class="sessions-toolbar-button" type="button" :disabled="loading" title="刷新登录设备" @click="loadSessions">
        <RefreshCw :class="{ 'is-spinning': loading }" class="ob-action-icon" aria-hidden="true" />
        <span>刷新</span>
      </button>
    </header>

    <main class="sessions-content flex-1 min-h-0 overflow-y-auto p-3 sm:p-4 lg:p-6">
      <div class="sessions-workspace">
        <ManagedAccountForm />
        <section class="sessions-overview" aria-label="登录设备概况">
          <div>
            <span>有效会话</span>
            <strong>{{ activeCount }}</strong>
          </div>
          <div>
            <span>其他设备</span>
            <strong>{{ otherCount }}</strong>
          </div>
          <p><Info class="ob-action-icon" aria-hidden="true" />撤销只影响所选登录，不会删除聊天内容或其他设备上的登录。</p>
        </section>

        <section class="sessions-panel">
          <header class="sessions-panel__header">
            <div>
              <h2>有效会话</h2>
              <p>当前设备排在第一位；最近活动时间最多每 5 分钟更新一次。</p>
            </div>
            <span>{{ activeCount }} 个</span>
          </header>

          <div v-if="sessions.length" class="sessions-list">
            <article
              v-for="item in sessions"
              :key="item.id"
              class="session-device"
              :class="{ 'is-current': item.current }"
            >
              <div class="session-device__symbol" aria-hidden="true">
                <Smartphone v-if="sessionDevice(item).deviceKind === 'mobile'" />
                <Monitor v-else />
              </div>

              <div class="session-device__content">
                <div class="session-device__title">
                  <h3>{{ sessionDevice(item).label }}</h3>
                  <span v-if="item.current" class="session-current-badge"><i></i>当前设备</span>
                </div>

                <div class="session-device__identity">
                  <span><MapPin class="ob-action-icon" aria-hidden="true" />{{ item.ip || 'IP 未记录' }}</span>
                  <span :title="item.userAgent || 'User-Agent 未记录'"><Compass class="ob-action-icon" aria-hidden="true" />{{ item.userAgent ? '客户端信息已记录' : '客户端信息未记录' }}</span>
                </div>

                <dl class="session-device__times">
                  <div>
                    <dt>最近活动</dt>
                    <dd :title="formatSessionTime(item.lastSeenAt)">{{ relativeSessionTime(item.lastSeenAt) }}</dd>
                  </div>
                  <div>
                    <dt>登录时间</dt>
                    <dd>{{ formatSessionTime(item.createdAt) }}</dd>
                  </div>
                  <div>
                    <dt>有效期至</dt>
                    <dd>{{ formatSessionTime(item.expiresAt) }}</dd>
                  </div>
                </dl>
              </div>

              <button
                class="session-revoke"
                :class="{ 'is-current': item.current }"
                type="button"
                :disabled="Boolean(revokingId)"
                @click="revokeSession(item)"
              >
                <LoaderCircle v-if="revokingId === String(item.id)" class="ob-action-icon is-spinning" aria-hidden="true" />
                <LogOut v-else class="ob-action-icon" aria-hidden="true" />
                <span>{{ revokingId === String(item.id) ? '处理中…' : (item.current ? '退出本机' : '撤销登录') }}</span>
              </button>
            </article>
          </div>

          <div v-else-if="!loading" class="sessions-empty">
            <CircleCheck :size="26" aria-hidden="true" />
            <strong>没有有效会话</strong>
            <p>刷新后仍为空时，请重新登录。</p>
          </div>
        </section>
      </div>
    </main>
  </section>
</template>

<style scoped>
.sessions-view {
  --session-ink: var(--ob-text-strong);
  --session-muted: var(--ob-text-subtle);
  --session-faint: var(--ob-text-muted);
  --session-line: var(--ob-border);
  --session-surface: var(--ob-sidebar);
  color: var(--session-ink);
}
.sessions-header { color: var(--session-ink); }
.sessions-toolbar-button,
.session-revoke {
  display: inline-flex;
  min-height: 32px;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--ob-chat-subtle);
  font-size: 13px;
  font-weight: 400;
  transition: background-color .15s ease, color .15s ease, opacity .15s ease;
}
.sessions-toolbar-button:hover:not(:disabled),
.session-revoke:hover:not(:disabled) {
  background: var(--ob-chat-hover);
}
.sessions-toolbar-button:disabled,
.session-revoke:disabled { cursor: not-allowed; opacity: .48; }
.sessions-workspace { width: min(852px, 100%); margin: 0 auto; }
.sessions-overview {
  display: flex;
  align-items: center;
  gap: 0;
  overflow: hidden;
  margin-bottom: 28px;
  border: 1px solid var(--ob-border-soft);
  border-radius: 12px;
  background: var(--session-surface);
}
.sessions-overview > div {
  display: flex;
  min-width: 140px;
  align-items: baseline;
  gap: 9px;
  padding: 11px 16px;
  border-right: 1px solid var(--session-line);
}
.sessions-overview span { color: var(--session-muted); font-size: 12px; }
.sessions-overview strong { color: var(--ob-text); font-size: 15px; font-weight: var(--ob-weight-title); }
.sessions-overview p {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  gap: 7px;
  padding: 0 16px;
  color: var(--session-muted);
  font-size: 12px;
  line-height: 1.5;
}
.sessions-overview p .ob-action-icon { flex: 0 0 auto; color: var(--session-faint); }
.sessions-list, .sessions-empty {
  overflow: hidden;
  border: 1px solid var(--ob-border-soft);
  border-radius: 16px;
  background: var(--session-surface);
}
.sessions-panel__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 0 4px 12px;
}
.sessions-panel__header h2 { font-size: var(--ob-size-section); font-weight: var(--ob-weight-title); line-height: var(--ob-line-body); }
.sessions-panel__header p { margin-top: 2px; color: var(--session-faint); font-size: 12px; }
.sessions-panel__header > span {
  flex: none;
  color: var(--session-muted);
  font-size: 12px;
}
.session-device {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 14px;
  padding: 18px 20px;
  overflow-wrap: anywhere;
  border-bottom: 1px solid var(--ob-border);
  transition: background-color .12s ease;
}
.session-device:last-child { border-bottom: 0; }
.session-device:hover { background: var(--ob-hover); }
.session-device.is-current {
  background: var(--ob-surface-soft);
}
.session-device__symbol {
  display: grid;
  width: 40px;
  height: 40px;
  place-items: center;
  border: 1px solid transparent;
  border-radius: 8px;
  background: var(--ob-hover);
  color: var(--ob-text-subtle);
}
.session-device__symbol svg { width: var(--ob-icon-touch); height: var(--ob-icon-touch); stroke-width: var(--ob-icon-stroke); }
.session-device.is-current .session-device__symbol {
  border-color: transparent;
  background: var(--ob-chat-selected);
  color: var(--ob-chat-text);
}
.session-device__content { min-width: 0; }
.session-device__title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.session-device__title h3 { color: var(--ob-text); font-size: 14px; font-weight: var(--ob-weight-title); }
.session-current-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 4px;
  background: var(--ob-chat-selected);
  color: var(--ob-chat-text);
  font-size: 12px;
  font-weight: 500;
}
.session-current-badge i {
  width: 6px;
  height: 6px;
  border-radius: 99px;
  background: var(--ob-success);
}
.session-device__identity {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  gap: 6px 14px;
  margin-top: 5px;
  color: var(--session-muted);
  font-size: 12px;
}
.session-device__identity span { display: inline-flex; min-width: 0; align-items: center; gap: 4px; }
.session-device__identity .ob-action-icon { color: var(--session-faint); }
.session-device__times { display: flex; flex-wrap: wrap; gap: 8px 22px; margin-top: 10px; }
.session-device__times div { display: grid; gap: 2px; }
.session-device__times dt { color: var(--session-faint); font-size: var(--ob-size-caption); }
.session-device__times dd { color: var(--ob-text); font: var(--ob-size-caption)/var(--ob-line-caption) var(--ob-font-mono); }
.session-revoke { min-width: 104px; color: var(--ob-danger); border-color: transparent; background: var(--ob-danger-soft); }
.session-revoke.is-current { color: var(--ob-chat-text); border-color: transparent; background: var(--ob-chat-hover); }
.sessions-empty { display: grid; min-height: 220px; place-items: center; align-content: center; gap: 7px; color: var(--session-faint); }
.sessions-empty strong { color: var(--ob-text); font-size: 12px; }
.sessions-empty p { color: var(--session-faint); font-size: 12px; }
.is-spinning { animation: session-spin .8s linear infinite; }
@keyframes session-spin { to { transform: rotate(360deg); } }

@media (max-width: 760px) {
  .sessions-toolbar-button { flex: none; min-width: 44px; min-height: 44px; padding: 0 10px; border: 0; border-radius: 9px; background: transparent; box-shadow: none; color: var(--session-muted); }
  .sessions-content { padding: 8px 16px calc(44px + env(safe-area-inset-bottom, 0px)); }
  .sessions-overview { display: grid; grid-template-columns: 1fr 1fr; margin-bottom: 22px; }
  .sessions-overview > div { min-width: 0; justify-content: space-between; padding: 10px 12px; }
  .sessions-overview > div:nth-child(2) { border-right: 0; }
  .sessions-overview p { grid-column: 1 / -1; padding: 9px 12px; border-top: 1px solid var(--session-line); }
  .sessions-panel__header { align-items: flex-start; }
  .sessions-panel__header p { max-width: 240px; line-height: 1.45; }
  .session-device { grid-template-columns: auto minmax(0, 1fr); gap: 11px; padding: 14px 13px; }
  .session-device__symbol { width: 38px; height: 38px; border-radius: 12px; }
  .session-device__content { display: contents; }
  .session-device__identity, .session-device__times { grid-column: 1 / -1; margin: 0; }
  .session-device__times { display: grid; gap: 6px; }
  .session-device__times div { grid-template-columns: 68px minmax(0, 1fr); align-items: baseline; }
  .session-revoke { grid-column: 1 / -1; width: 100%; min-height: 44px; }
}

@media (prefers-reduced-motion: reduce) { .is-spinning { animation: none; } }
</style>
