<script setup>
import { onBeforeUnmount, reactive, ref, toRefs, watch } from "vue";
import { authMode } from '../authMode.js';
import { pageSession, announceSessionChange, endPageSession } from '../sessionBoundary.js';
import { retireGatewayPush } from '../pwa/pushClient.js';
import { ElMessage } from "element-plus";
import { Api } from "../api";
import { createLoginFlow } from "./loginFlow.js";
import { loginSuccessTarget } from "../loginRedirect.js";
import { Send } from "@lucide/vue";
import BearLogo from "../components/BearLogo.vue";

const state = reactive({confirmCode: "", loading: false, requestUuid: "", status: "", retryAfter: 0, notice: ""});
const { confirmCode, loading, status, retryAfter, notice } = toRefs(state);
const flow = createLoginFlow({
  state,
  api: Api,
  error: (message) => ElMessage.error(message),
  authenticated: () => window.location.replace(loginSuccessTarget(window.location)),
});
const username = ref('');
const password = ref('');
const passwordBusy = ref(false);
const passwordError = ref('');
const logoutRequired = ref(false);
async function logoutGateway() {
  if (passwordBusy.value) return;
  passwordBusy.value = true;
  try {
    if (!pageSession.contextToken) { window.location.assign('/login'); return; }
    await retireGatewayPush();
    const result = await Api.logout();
    if (result?.ok !== true) throw new Error('logout_failed');
    endPageSession({broadcast: true}); window.location.replace('/login');
  } catch { passwordError.value = '退出未确认成功，请检查连接后重试。'; }
  finally { passwordBusy.value = false; }
}
let alive = true;
async function submitPassword() {
  if (!['managed', 'gateway'].includes(authMode.value) || passwordBusy.value || !username.value.trim() || !password.value) return;
  passwordBusy.value = true;
  passwordError.value = '';
  try {
    const result = await Api.passwordLogin(username.value.trim(), password.value);
    if (result?.ok !== true) throw new Error('login_failed');
    if (alive) { announceSessionChange(); window.location.replace(loginSuccessTarget(window.location)); }
  } catch (error) {
    if (alive) {
      logoutRequired.value = error?.response?.status === 409 && error?.response?.data?.error === 'logout_required';
      passwordError.value = logoutRequired.value ? '此浏览器已有登录。请先退出当前账号，再切换账号。' : error?.response?.status === 429 ? '尝试过于频繁，请稍后再试。' : '登录失败，请检查账号密码或网络连接。';
    }
  } finally { password.value = ''; passwordBusy.value = false; }
}
const submit = () => authMode.value === 'controller' && flow.submit();
watch(() => retryAfter.value > 0, (limited, _, onCleanup) => {
  if (!limited) return;
  const timer = window.setInterval(flow.refreshCooldown, 1000);
  onCleanup(() => window.clearInterval(timer));
});
onBeforeUnmount(() => { alive = false; password.value = ''; flow.dispose(); });
</script>

<template>
  <div class="login-screen min-h-screen flex items-center justify-center bg-macbg px-4 text-mactext">
    <section class="w-full max-w-md mac-panel mac-shadow p-7 space-y-5">
      <div class="text-center space-y-2">
        <div class="mx-auto w-14 h-14"><BearLogo /></div>
        <h1 class="text-xl font-semibold">OpenBear 管理台登录</h1>
        <p v-if="authMode === 'managed' || authMode === 'gateway'" class="text-sm text-macsub">{{ authMode === 'gateway' ? '使用你的账号登录，自动进入你的实例。' : '使用此实例的账号密码登录。' }}</p>
      </div>

      <div v-if="authMode === 'gateway' && pageSession.contextToken" class="space-y-4"><p>当前已登录：{{ pageSession.username }}。切换账号前请先退出。</p><a href="/" class="mac-text-button">进入当前实例</a><el-button :loading="passwordBusy" @click="logoutGateway">退出当前账号</el-button><p v-if="passwordError" role="alert">{{ passwordError }}</p></div>
      <form v-else-if="authMode === 'managed' || authMode === 'gateway'" class="password-login space-y-4" @submit.prevent="submitPassword">
        <label>账号<el-input v-model="username" aria-label="账号" autocomplete="username" :disabled="passwordBusy" /></label>
        <label>密码<el-input v-model="password" aria-label="密码" type="password" autocomplete="current-password" :disabled="passwordBusy" /></label>
        <p v-if="passwordError" role="alert" class="text-ob-danger text-sm">{{ passwordError }}</p>
        <el-button v-if="logoutRequired" @click="logoutGateway">重新打开登录页并确认退出</el-button>
        <el-button type="primary" size="large" class="w-full" native-type="submit" :loading="passwordBusy" :disabled="passwordBusy || !username.trim() || !password">登录</el-button>
      </form>
      <template v-else-if="authMode === 'controller'">
        <div v-if="confirmCode" class="login-wait text-center text-sm text-macsub" role="status">
          <p v-if="status === 'verifying'">{{ notice || '正在确认登录…' }}</p>
          <template v-else>
            <p>等待 Telegram 确认</p>
            <div class="login-code" :aria-label="`确认码 ${confirmCode}`">
              <span v-for="(char, index) in confirmCode" :key="index">{{ char }}</span>
            </div>
            <p>请核对 Telegram 消息中的确认码，<br>一致后点击「确认登录」。</p>
            <p v-if="notice" class="mt-2">{{ notice }}</p>
          </template>
        </div>
        <button v-else class="telegram-login" type="button" :disabled="loading || retryAfter > 0" @click="submit">
          <Send v-if="!loading && !retryAfter" :size="18" aria-hidden="true" />
          {{ retryAfter ? `请在 ${retryAfter} 秒后重试` : loading ? '正在发送…' : '通过 Telegram 登录' }}
        </button>
      </template>
    </section>
  </div>
</template>

<style scoped>
.login-screen { background: var(--ob-chat-sidebar); }
.login-screen > section { max-width: 400px; border-radius: 16px; box-shadow: var(--ob-shadow-panel); }
.login-screen h1 { color: var(--ob-text-strong); letter-spacing: -.02em; }
.password-login :deep(.el-input__wrapper) { min-height: 40px; }
@media (prefers-reduced-motion: no-preference) {
  .telegram-login { transition: opacity .14s; }
  .login-code { animation: show-code .18s ease-out; }
  @keyframes show-code { from { opacity: 0; transform: translateY(4px); } }
}
.telegram-login {
  display: flex; align-items: center; justify-content: center; gap: 8px;
  width: 100%; min-height: 44px; border-radius: 9px; font-size: 14px; font-weight: 500;
  background: var(--ob-chat-button); color: var(--ob-chat-button-text);
}
.telegram-login:disabled { opacity: .65; cursor: default; }
.telegram-login:enabled:hover { opacity: .85; }
.login-wait { margin-top: 8px !important; }
.login-code { display: flex; justify-content: center; gap: 8px; margin: 18px 0; }
.login-code span {
  width: 44px; border: 1px solid var(--ob-border); border-radius: 10px;
  background: var(--ob-bg); color: var(--ob-text); font: 600 28px/52px var(--ob-font-mono);
}
.password-login label { display: grid; gap: 6px; font-size: var(--ob-size-control); font-weight: var(--ob-weight-medium); }
/* Keep desktop sizing intact; a short mobile/keyboard viewport can scroll naturally. */
@media (max-width: 767px) {
  .login-screen :deep(input) { font-size: 16px; }
  .login-screen {
    min-height: 100dvh;
    padding-top: max(1rem, env(safe-area-inset-top, 0px));
    padding-bottom: max(1rem, env(safe-area-inset-bottom, 0px));
    padding-left: max(1rem, env(safe-area-inset-left, 0px));
    padding-right: max(1rem, env(safe-area-inset-right, 0px));
  }
}
</style>
