<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { onSessionEnd } from '../../sessionBoundary.js';
import { getThemeState, setThemeMode, subscribeTheme } from '../../theme.js';
import { connectNative } from './link.js';
import { desktopWindow } from '../desktopWindow.js';
import { soundPlayer, videoPlayer } from './media.js';
import { browserShortcut, buildShortcutItems, detectClientOS, isCrossPlatform, isEditableTarget, mapShortcutEvent } from './shortcuts.js';
import { createDesktopStage, pictureWidth, viewportSize, ZOOM_OPTIONS } from './stage.js';
import { ICONS } from './icons.js';
import DeskFiles from './DeskFiles.vue';

const props = defineProps({
  serverId: { type: String, required: true },
  name: { type: String, default: '' },
  platform: { type: String, default: 'linux' },
  files: { type: Boolean, default: false },
  viewOnly: { type: Boolean, default: false },
});

const emit = defineEmits(['legacy', 'back']);

const ROUTES = { lan: '局域网直连', mesh: '组网直连', rtc: '点对点直连', relay: '经主控中继' };
const SHEET_TITLES = { status: '连接状态', settings: '画面设置', keys: '发送快捷键', clip: '剪贴板与文本' };
const MAX_CLIP_BYTES = 64 * 1024;
const SENTINEL = '\u200b';
const byteLength = text => new TextEncoder().encode(text).length;

// DOM refs
const rootEl = ref(null);
const stageEl = ref(null);
const surfaceEl = ref(null);
const screenEl = ref(null);
const cursorEl = ref(null);
const imeEl = ref(null);
const compositionEl = ref(null);
const sheetEl = ref(null);
const panelsEl = ref(null);
const clipBufferEl = ref(null);

// Theme
const themeState = ref(getThemeState());
const isDark = computed(() => Boolean(themeState.value?.dark));
let unsubTheme = () => {};

function toggleTheme() {
  setThemeMode(isDark.value ? 'light' : 'dark');
}

// Viewport & compact detection
const isCompact = ref(false);
const viewportStyle = reactive({ '--bd-vh': '100dvh', '--bd-top': '0px', '--bd-safe': 'env(safe-area-inset-bottom, 0px)' });
const shortLandscape = ref(false);
let compactMq = null, landscapeMq = null;

function syncViewport() {
  const v = window.visualViewport;
  viewportStyle['--bd-vh'] = `${v?.height ?? window.innerHeight}px`;
  viewportStyle['--bd-top'] = `${v?.offsetTop ?? 0}px`;
  viewportStyle['--bd-safe'] = v && v.height < window.innerHeight - 100 ? '0px' : 'env(safe-area-inset-bottom, 0px)';
  if (compactMq) isCompact.value = compactMq.matches;
  if (landscapeMq && !softKeyboard.value) shortLandscape.value = landscapeMq.matches;
}

// Connection & stream state
const config = reactive({
  t: 'config',
  monitor: 0,
  fps: 30,
  kbps: 4500,
  height: 0,
  audio: false,
  control: false,
});

// An explicit switch to viewing must survive a reconnect.
const desiredControl = ref(!props.viewOnly);
const online = ref(false);
const hasFrame = ref(false);
const frameWidth = ref(0);
const frameHeight = ref(0);
const routeName = ref('');
const directPathsState = ref([]);
const statusDetail = ref('');
const hostError = ref('');
const errorCode = ref('');
const policy = ref({});
const display = ref({});
const stats = ref({});
const rendered = ref({});
const sessionsState = ref(null);
const confirmConsoleTarget = ref(null);
const displayWarning = ref('');
const waitingText = ref('正在获取画面…');
const transition = reactive({ active: true, title: '正在连接', caption: '正在验证 OpenBear 会话与设备权限…', canRetry: false, fatal: false });
const noticeText = ref('');
let noticeTimer = 0;

// UI overlays & modes
const activePanel = ref('');
const sheetOpen = ref(false);
const sheetBottom = ref(false);
const sheetAnchor = ref('12px');
const sheetDragging = ref(false);
const sheetOffset = ref(0);
const sheetShade = ref(1);
const immersive = ref(false);
const floatingTools = computed(() => shortLandscape.value && !transition.active);
const toolsOpen = ref(false);
const filesOpen = ref(false), filePanel = ref(null);
const fileRetry = computed(() => filePanel.value?.guidedPath ? `重试打开 ${filePanel.value.guidedPath}` : '');
const trackpad = ref(false);
const scaleState = reactive({ mode: 'fit', label: '适应', percent: 100 });
const portraitTipTop = ref(0);
const viewer = desktopWindow(props.serverId, 'native');
const followWindow = ref(!viewer);
const preferredZoom = ref('fit');
let restoreMonitor = null;
const pendingMonitor = ref(null);
// null: do not decode until the target display is confirmed. Zero denotes
// an older host without display ids; tagged frames may overtake control.
let displayId = null;
let earlyFrame = null;

// Pick the profile once. Resizing a window or rotating a phone must not
// overwrite the other device's preferences in the middle of a session.
function loadPreferences() {
  const phone = !viewer && isCompact.value;
  const key = `openbear.beardesk.${phone ? 'phone' : 'desktop'}`;
  try {
    const saved = viewer ? viewer.saved : JSON.parse(localStorage.getItem(key));
    if (viewer) {
      if (Number.isInteger(saved.monitor) && saved.monitor > 0) restoreMonitor = saved.monitor;
      if (ZOOM_OPTIONS.some(([mode]) => mode === saved.zoom) || (Number(saved.zoom) >= 0.1 && Number(saved.zoom) <= 4)) {
        preferredZoom.value = String(saved.zoom);
      }
    }
    if ([2000, 4500, 9000, 16000].includes(saved?.kbps)) config.kbps = saved.kbps;
    if ([15, 30, 45, 60].includes(saved?.fps)) config.fps = saved.fps;
    if ([0, 540, 720, 1080, 1440, 2160].includes(saved?.height)) config.height = saved.height;
    if (typeof saved?.followWindow === 'boolean') followWindow.value = saved.followWindow;
    if (phone) trackpad.value = saved?.trackpad === true;
  } catch {}
  const sources = [() => config.kbps, () => config.fps, () => config.height, followWindow, trackpad];
  if (viewer) sources.push(() => config.monitor, preferredZoom);
  watch(sources, () => {
    const { kbps, fps, height } = config;
    const prefs = { kbps, fps, height, followWindow: followWindow.value };
    if (viewer) return viewer.save({ ...prefs, monitor: restoreMonitor ?? config.monitor, zoom: preferredZoom.value });
    if (phone) prefs.trackpad = trackpad.value;
    try { localStorage.setItem(key, JSON.stringify(prefs)); } catch {}
  });
}

const canFollow = computed(() => config.control && permitted.value && display.value.viewport === true);
const following = computed(() => canFollow.value && followWindow.value);
const zoomOptions = computed(() => canFollow.value ? [['follow', '远程分辨率跟随窗口'], ...ZOOM_OPTIONS] : ZOOM_OPTIONS);
const viewport = ref(null);
const autoHeight = computed(() => {
  if (viewer && !following.value) {
    const pixels = window.screen.availHeight * window.devicePixelRatio;
    return pixels > 1440 ? 2160 : pixels > 1080 ? 1440 : 1080;
  }
  if (config.kbps >= 16000) return 2160;
  if (config.kbps >= 9000 || (config.kbps >= 4500 && following.value && viewport.value?.viewportHeight > 1080)) return 1440;
  return 1080;
});
let viewportTimer = 0;
const softKeyboard = ref(false);
const composingText = ref('');
const latchedMods = ref([]);

// Shortcut mapping state
const clientOS = detectClientOS();
const effectivePlatform = computed(() => policy.value.platform || props.platform || 'linux');
const crossPlatform = computed(() => isCrossPlatform(clientOS, effectivePlatform.value));
const mapShortcuts = ref(true);
const shortcutPalette = computed(() => buildShortcutItems(effectivePlatform.value));
const canOfferLegacy = computed(() => {
  const p = effectivePlatform.value;
  return p === 'windows' || p === 'darwin';
});

// Clipboard state
const clipBuffer = ref('');
const clipStatus = ref('');
const clipReading = ref(false);
let clipVersion = 0;
let clipPendingVersion = 0;
let clipTimer = 0;

// Derived capabilities
const displayName = computed(() => policy.value.name || props.name || '远程桌面');
const permitted = computed(() => !props.viewOnly && online.value && policy.value.control === true && display.value.control === true);
const allowed = computed(() => permitted.value && config.control && hasFrame.value && !document.hidden);
const canUseFiles = computed(() => Boolean(props.files && permitted.value && config.control));
const canSendSAS = computed(() => Boolean(policy.value.sas === true || effectivePlatform.value === 'windows'));
const sessionBanner = computed(() => {
  const st = sessionsState.value;
  if (!online.value || !st || !Array.isArray(st.items)) return null;
  const items = st.items;
  const consoleId = st.consoleId;
  const currentId = st.currentId;
  const desktop = String(st.desktop || '');
  const consoleItem = items.find(s => s.console);
  const disconnected = items.filter(s => s.detached && s.user);
  const activeRDPs = items.filter(s => s.active && !s.console && s.user);
  const isWinlogon = desktop.toLowerCase() === 'winlogon';

  if (currentId && currentId !== consoleId) {
    const cur = items.find(s => s.id === currentId);
    return {
      text: `正在同屏查看 RDP 会话 ${cur?.user || '#' + currentId}（未断开对方连接）`,
      actions: [
        { key: 'default', label: '切回本机屏幕', action: 'default', sessionId: 0, warn: false },
      ],
      showSAS: isWinlogon && canSendSAS.value,
    };
  }
  if (activeRDPs.length > 0) {
    const rdp = activeRDPs[0];
    return {
      text: `当前显示本机屏幕 · 另有活动 RDP 会话：${rdp.user}`,
      actions: [
        { key: `attach-${rdp.id}`, label: `同屏查看 ${rdp.user}（不断开 RDP）`, action: 'attach', sessionId: rdp.id, warn: false },
        { key: `console-${rdp.id}`, label: '接回本机屏幕（会断开 RDP）', action: 'console', sessionId: rdp.id, user: rdp.user, confirm: true, warn: true },
      ],
      showSAS: isWinlogon && canSendSAS.value,
    };
  }
  if ((!consoleItem || !consoleItem.user) && disconnected.length > 0) {
    const dis = disconnected[0];
    return {
      text: `控制台在登录界面 · 存在已断开会话：${dis.user}`,
      actions: [
        { key: `console-${dis.id}`, label: `把 ${dis.user} 的会话接回本机屏幕`, action: 'console', sessionId: dis.id, user: dis.user, confirm: false, warn: false },
      ],
      showSAS: canSendSAS.value,
    };
  }
  if (isWinlogon && canSendSAS.value) {
    return {
      text: '当前位于 Windows 锁屏 / 安全桌面（Winlogon）',
      actions: [],
      showSAS: true,
    };
  }
  return null;
});
const monitors = computed(() => {
  const list = display.value.monitors || [];
  if (!list.length) return [{ name: '默认显示器', width: 0, height: 0 }];
  return list;
});
const canAudio = computed(() => display.value.audio === true);
const suggestTraversal = computed(() => routeName.value === 'relay' && directPathsState.value.some(p => p.via === 'rtc' && !p.turn));
const routeLabel = computed(() => {
  const rtc = routeName.value === 'rtc' && directPathsState.value.find(p => p.via === 'rtc');
  if (rtc?.identifying) return '线路待确认';
  return rtc?.relay ? `经「${rtc.relay}」中转` : ROUTES[routeName.value] || '已连接';
});
// The direct routes other than the one in use, and how trying them went; the one in use
// too when it has a note (addresses WebRTC left out).
const directRows = computed(() => directPathsState.value
  .filter(p => p.via !== routeName.value || p.note)
  .map(p => {
    const text = p.via === routeName.value ? '正在使用'
      : p.state === 'ok' ? '可用' : p.state === 'trying' ? (p.reason || '正在尝试…') : (p.reason || '没有连通');
    const label = p.relay ? '节点中转' : p.identifying ? '线路待确认' : ROUTES[p.via];
    return { via: p.via, label, text: p.note ? `${text}；${p.note}` : text };
  }));
const rttText = computed(() => (stats.value.rtt == null ? '– ms' : `${Math.round(stats.value.rtt)} ms`));
const bitrateText = computed(() => (stats.value.kbps == null ? '– Mbps' : `${(stats.value.kbps / 1000).toFixed(2)} Mbps`));
const streamSizeText = computed(() => (frameWidth.value ? `${frameWidth.value} × ${frameHeight.value}` : '等待画面'));
const fpsValue = computed(() => (rendered.value.fps ?? '–'));
const permissionLabel = computed(() => {
  if (!permitted.value) return '仅看 · 主机未授权控制';
  return config.control ? '控制中' : '仅看 · 可切换到控制';
});
const soundLabel = computed(() => {
  if (!canAudio.value) return '不可用';
  if (!config.audio) return '关闭';
  return sound?.active() ? '开启' : '已暂停';
});
const gestureHint = computed(() => (
  isCompact.value
    ? '双指滑动滚动网页，捏合缩放，长按右键。直点模式下单指可拖动滚动条，放大后可平移画面。'
    : '按住 Alt 滚轮缩放，放大后按住 Alt 拖动画面。'
));
const keysHint = computed(() => (
  isCompact.value
    ? '轻点「键盘」打开软键盘，Ctrl、Alt 等修饰键会作用于下一次按键。'
    : '点击画面后可直接输入。按 Ctrl + Alt + 空格将键盘焦点交还浏览器。'
));

// Imperative engines
let link = null;
let video = null;
let sound = null;
let stage = null;
let generation = 0;
let samplingTimer = 0;
let soundGeneration = 0;
let sheetDrag = null;
let unsubSession = () => {};

// Keyboard tracking
const heldKeys = new Set();
const latchSet = new Set();
let composing = false;
let committed = null;
let commitTimer = 0;

function showNotice(msg = '', duration = 2700) {
  clearTimeout(noticeTimer);
  noticeText.value = msg;
  if (msg) noticeTimer = setTimeout(() => { noticeText.value = ''; }, duration);
}

function send(obj) {
  if (online.value && link) link.send(obj);
}

function measureViewport() {
  const el = stageEl.value;
  if (!el || document.hidden || softKeyboard.value || window.visualViewport?.height < window.innerHeight - 100) return null;
  return viewportSize(pictureWidth(el), el.clientHeight);
}

function reportDesktop() {
  if (!viewer || !online.value || immersive.value || displayId === null) return;
  const info = display.value;
  const monitor = info.monitors?.[config.monitor];
  // The encoder can send a smaller stream than the selected physical monitor.
  const size = monitor?.width && monitor.height ? monitor : info.width && info.height ? info : { width: frameWidth.value, height: frameHeight.value };
  viewer.report(stageEl.value, size, following.value);
}
if (viewer) watch([display, frameWidth, frameHeight, following, immersive], reportDesktop, { flush: 'post' });

function scheduleViewport() {
  reportDesktop();
  clearTimeout(viewportTimer);
  if (!following.value) return;
  viewportTimer = setTimeout(() => {
    if (!following.value) return;
    const next = measureViewport();
    if (!next || (next.viewportWidth === viewport.value?.viewportWidth && next.viewportHeight === viewport.value?.viewportHeight)) return;
    viewport.value = next;
    sendConfig();
  }, 550);
}

watch(following, active => {
  clearTimeout(viewportTimer);
  viewport.value = active ? measureViewport() : null;
  if (active || scaleState.mode === 'follow') stage?.setZoom(active ? 'follow' : 'fit');
  if (active && viewport.value) sendConfig();
}, { flush: 'post' });

function chooseZoom(mode) {
  const enable = mode === 'follow';
  const restore = following.value && !enable;
  followWindow.value = enable;
  stage?.setZoom(mode);
  if (restore) sendConfig();
}

function sendConfig(initialViewport = null) {
  send({
    t: 'config',
    monitor: config.monitor,
    ...(policy.value.displayIds === true ? { displayIds: true } : {}),
    fps: config.fps,
    kbps: config.kbps,
    height: config.height || (config.kbps === 4500 && initialViewport?.viewportHeight > 1080 ? 1440 : autoHeight.value),
    ...(initialViewport || (following.value && viewport.value ? viewport.value : {})),
    audio: config.audio,
    control: config.control,
  });
}

function sendInput(obj) {
  if (allowed.value) send(obj);
}

function syncLatched() {
  latchedMods.value = [...latchSet];
}

function resetImeValue() {
  const el = imeEl.value;
  if (!el) return;
  el.value = SENTINEL;
  try { el.setSelectionRange(1, 1); } catch {}
  composingText.value = '';
}

function clearKeyboardState() {
  heldKeys.clear();
  latchSet.clear();
  syncLatched();
  softKeyboard.value = false;
  composing = false;
  committed = null;
  clearTimeout(commitTimer);
  if (imeEl.value) imeEl.value.inputMode = 'none';
  resetImeValue();
}

function releaseStageAndHost() {
  stage?.release();
  if (config.control) send({ t: 'release' });
}

function releaseInputs() {
  if (document.activeElement !== imeEl.value) releaseStageAndHost();
  imeEl.value?.blur();
  clearKeyboardState();
}

function focusIme(useSoft = false) {
  if (!allowed.value || !imeEl.value) return;
  if (document.activeElement === imeEl.value) {
    if (!useSoft || softKeyboard.value) return;
    imeEl.value.blur();
  }
  if (useSoft) toolsOpen.value = false;
  softKeyboard.value = useSoft;
  imeEl.value.inputMode = useSoft ? 'text' : 'none';
  resetImeValue();
  imeEl.value.focus({ preventScroll: true });
}

function sendKey(code, down) {
  sendInput({ t: 'key', code, down });
}

function sendShortcutCodes(...codes) {
  if (!allowed.value) return;
  const seq = [...new Set([...latchSet, ...codes])].filter(c => !heldKeys.has(c));
  latchSet.clear();
  syncLatched();
  for (const c of seq) sendKey(c, true);
  for (const c of [...seq].reverse()) sendKey(c, false);
}

function sendSAS() {
  if (!allowed.value || !canSendSAS.value) return;
  send({ t: 'sas' });
  showNotice('已发送 Ctrl + Alt + Del');
}

function triggerSessionAction(item) {
  if (!allowed.value || !item) return;
  if (item.confirm) {
    confirmConsoleTarget.value = item;
    return;
  }
  send({ t: 'sessionAction', action: item.action, sessionId: item.sessionId });
}

function confirmConsoleTakeover() {
  const item = confirmConsoleTarget.value;
  confirmConsoleTarget.value = null;
  if (!item || !allowed.value) return;
  send({ t: 'sessionAction', action: 'console', sessionId: item.sessionId });
}

function cancelConsoleTakeover() {
  confirmConsoleTarget.value = null;
}

function sendDirectText(value) {
  if (!allowed.value || !value) return;
  if (latchSet.size) {
    if (/^[a-z]$/i.test(value)) return sendShortcutCodes('Key' + value.toUpperCase());
    if (/^\d$/.test(value)) return sendShortcutCodes('Digit' + value);
    if (value === ' ') return sendShortcutCodes('Space');
    latchSet.clear();
    syncLatched();
  }
  if (byteLength(value) <= MAX_CLIP_BYTES) sendInput({ t: 'text', text: value });
  else showNotice('文本超过 64 KiB，请分段输入');
}

function toggleModifier(code) {
  if (!allowed.value) return;
  if (!latchSet.delete(code)) latchSet.add(code);
  syncLatched();
}

function onImeBlur() {
  releaseStageAndHost();
  clearKeyboardState();
}

function onImeKeydown(e) {
  if (!allowed.value || composing || e.isComposing || e.keyCode === 229 || e.key === 'Process') return;
  if (isEditableTarget(e.target, imeEl.value) || browserShortcut(e)) return;
  if (e.ctrlKey && e.altKey && e.code === 'Space') {
    e.preventDefault();
    imeEl.value?.blur();
    showNotice('键盘焦点已释放');
    return;
  }
  if (!e.code || e.code === 'Unidentified' || e.key === 'Dead') return;
  e.preventDefault();

  const mapped = mapShortcutEvent(e, {
    clientOS,
    targetPlatform: effectivePlatform.value,
    enabled: mapShortcuts.value,
    imeElement: imeEl.value,
  });
  if (mapped) {
    // Release any currently held local modifier on the host before injecting mapped target chord.
    for (const mod of ['ControlLeft', 'ControlRight', 'MetaLeft', 'MetaRight', 'ShiftLeft', 'ShiftRight']) {
      if (heldKeys.delete(mod)) sendKey(mod, false);
    }
    sendShortcutCodes(...mapped.codes);
    return;
  }

  if (latchSet.size) {
    sendShortcutCodes(e.code);
    return;
  }
  heldKeys.add(e.code);
  sendKey(e.code, true);
}

function onImeKeyup(e) {
  if (heldKeys.delete(e.code)) {
    e.preventDefault();
    sendKey(e.code, false);
  }
}

function onImePasteOrDrop(e) {
  e.preventDefault();
  showNotice('请用剪贴板面板显式传送文本');
}

function onCompositionStart() {
  composing = true;
  committed = null;
}

function onCompositionUpdate(e) {
  composingText.value = e.data || '';
}

function onCompositionEnd(e) {
  if (!composing) return;
  composing = false;
  committed = e.data || '';
  sendDirectText(committed);
  resetImeValue();
  clearTimeout(commitTimer);
  commitTimer = setTimeout(() => { committed = null; }, 0);
}

function onImeBeforeInput(e) {
  if (composing || e.isComposing) return;
  if (['insertFromPaste', 'insertFromDrop'].includes(e.inputType)) {
    e.preventDefault();
    return;
  }
  const map = {
    deleteContentBackward: 'Backspace',
    deleteContentForward: 'Delete',
    insertLineBreak: 'Enter',
    insertParagraph: 'Enter',
  };
  const code = map[e.inputType];
  if (code && e.cancelable) {
    e.preventDefault();
    sendShortcutCodes(code);
    resetImeValue();
  }
}

function onImeInput(e) {
  if (composing || e.isComposing) return;
  const val = imeEl.value?.value || '';
  const added = val.startsWith(SENTINEL) ? val.slice(1) : val;
  if (val === '' && e.inputType?.startsWith('delete')) sendShortcutCodes('Backspace');
  else if (added === '\n') sendShortcutCodes('Enter');
  else if (added !== committed && !['insertFromPaste', 'insertFromDrop'].includes(e.inputType)) sendDirectText(added);
  resetImeValue();
}

function onStageKeydown(e) {
  if (e.target === stageEl.value && allowed.value && e.code === 'Enter') {
    e.preventDefault();
    focusIme();
  }
}

// Control mode switching (respects policy.control and remembers explicit view-only choice)
function setControlMode(enable, { userAction = false } = {}) {
  if (userAction) {
    desiredControl.value = Boolean(enable);
    link?.setDesiredControl(desiredControl.value);
  }
  if (enable && !(permitted.value && hasFrame.value)) {
    if (!permitted.value && config.control) enable = false;
    else return;
  }
  if (config.control !== enable) {
    if (!enable) {
      releaseInputs();
      if (['keys', 'clip'].includes(activePanel.value)) closeSheet();
      filesOpen.value = false;
      clearClipboard();
    }
    config.control = enable;
    sendConfig();
    stage?.paintCursor();
  }
  if (enable && !isCompact.value) focusIme(false);
}

// Clipboard helpers
function clearClipboard() {
  clipVersion++;
  clearTimeout(clipTimer);
  clipTimer = 0;
  clipBuffer.value = '';
  clipReading.value = false;
  clipStatus.value = '';
}

function receiveClipboard(text, source) {
  if (activePanel.value !== 'clip' || !allowed.value || typeof text !== 'string') return;
  if (byteLength(text) > MAX_CLIP_BYTES) {
    clipStatus.value = '文本超过 64 KiB，无法载入';
    return;
  }
  clipBuffer.value = text;
  clipStatus.value = text ? `已读取${source}文本` : `${source}剪贴板没有文本`;
}

function onClipInput() {
  clipVersion++;
  clipStatus.value = byteLength(clipBuffer.value) > MAX_CLIP_BYTES ? '文本超过 64 KiB，请缩短后发送' : '';
}

async function readLocalClip() {
  if (activePanel.value !== 'clip' || !allowed.value) return;
  const req = ++clipVersion;
  try {
    const txt = await navigator.clipboard.readText();
    if (req === clipVersion) receiveClipboard(txt, '本机');
  } catch {
    if (req === clipVersion) clipStatus.value = '无法读取，请在文本框中手动粘贴';
  }
}

async function writeLocalClip() {
  if (activePanel.value !== 'clip' || !allowed.value) return;
  if (!clipBuffer.value) { clipStatus.value = '请先输入或读取文本'; return; }
  const req = ++clipVersion;
  try {
    await navigator.clipboard.writeText(clipBuffer.value);
    if (req === clipVersion) clipStatus.value = '已复制到本机';
  } catch {
    if (req !== clipVersion) return;
    clipBufferEl.value?.focus();
    clipBufferEl.value?.select();
    clipStatus.value = '无法自动复制，请手动复制选中文本';
  }
}

function requestRemoteClip() {
  if (activePanel.value !== 'clip' || !allowed.value || clipTimer) return;
  clipStatus.value = '正在读取远端剪贴板…';
  clipReading.value = true;
  clipPendingVersion = ++clipVersion;
  // Tagged or not, allow ten seconds for X11 plus the round trip.
  clipTimer = setTimeout(() => {
    if (clipPendingVersion === clipVersion) clipStatus.value = '读取超时，请重试';
    clipReading.value = false;
    clipTimer = 0;
  }, effectivePlatform.value === 'linux' ? 12000 : 5000);
  sendInput({ t: 'clipGet', clipId: clipPendingVersion });
}

function transmitClip(type) {
  if (activePanel.value !== 'clip' || !allowed.value) return;
  const text = clipBuffer.value;
  if (!text) { clipStatus.value = '请先输入或读取文本'; return; }
  if (byteLength(text) > MAX_CLIP_BYTES) { clipStatus.value = '文本超过 64 KiB，请缩短后发送'; return; }
  clipVersion++;
  sendInput({ t: type, text });
  clipStatus.value = type === 'text' ? '已发送输入文本' : '已发送写入请求';
}

function acceptRemoteClip({ text, clipId, message }) {
  // N-1 workers return only text. A tagged late reply must never consume
  // the timer of a retry or of a newly opened clipboard panel.
  if (!clipTimer || (clipId != null && clipId !== clipPendingVersion)) return;
  clearTimeout(clipTimer);
  clipTimer = 0;
  clipReading.value = false;
  if (clipPendingVersion !== clipVersion) return;
  if (message) clipStatus.value = String(message);
  else receiveClipboard(text, '远端');
}

// Sheets
function openSheet(id, event) {
  if (!online.value) return;
  if ((id === 'keys' || id === 'clip') && !allowed.value) return;
  releaseInputs();
  showNotice();
  activePanel.value = id;
  sheetOffset.value = 0;
  sheetShade.value = 1;
  sheetDragging.value = false;
  const target = event?.currentTarget;
  if (target && typeof target.getBoundingClientRect === 'function') {
    const rect = target.getBoundingClientRect();
    sheetAnchor.value = `${Math.round(rect.right - 352)}px`;
    sheetBottom.value = rect.top > window.innerHeight / 2;
  } else {
    sheetAnchor.value = '12px';
    sheetBottom.value = false;
  }
  sheetOpen.value = true;
  nextTick(() => {
    const dlg = sheetEl.value;
    if (dlg && !dlg.open && typeof dlg.showModal === 'function') {
      try { dlg.showModal(); } catch {}
    }
    if (panelsEl.value) panelsEl.value.scrollTop = 0;
  });
}

function closeSheet() {
  if (!sheetOpen.value && !sheetEl.value?.open) return;
  if (activePanel.value === 'clip') clearClipboard();
  sheetOpen.value = false;
  activePanel.value = '';
  sheetDrag = null;
  sheetDragging.value = false;
  sheetOffset.value = 0;
  sheetShade.value = 1;
  if (sheetEl.value?.open && typeof sheetEl.value.close === 'function') {
    try { sheetEl.value.close(); } catch {}
  }
}

function onSheetBackdropClick(e) {
  const dlg = sheetEl.value;
  if (!dlg || e.target !== dlg) return;
  const r = dlg.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
    closeSheet();
  }
}

function onSheetHandleDown(e) {
  if (!isCompact.value || !activePanel.value || e.target?.closest?.('button')) return;
  sheetDrag = { y: e.clientY, at: e.timeStamp };
  sheetDragging.value = true;
  try { e.currentTarget?.setPointerCapture?.(e.pointerId); } catch {}
}

function onSheetHandleMove(e) {
  if (!sheetDrag) return;
  const dy = Math.max(0, e.clientY - sheetDrag.y);
  sheetOffset.value = dy;
  const h = sheetEl.value?.offsetHeight || 400;
  sheetShade.value = Math.max(0, 1 - dy / h);
}

function onSheetHandleUp(e) {
  if (!sheetDrag) return;
  const dy = e.clientY - sheetDrag.y;
  const fast = dy > 22 && dy > 0.45 * Math.max(1, e.timeStamp - sheetDrag.at);
  sheetDrag = null;
  sheetDragging.value = false;
  if (dy > 85 || fast) closeSheet();
  else {
    sheetOffset.value = 0;
    sheetShade.value = 1;
  }
}

// Files drawer
function openFiles() {
  if (!canUseFiles.value) return;
  releaseInputs();
  closeSheet();
  if (fileRetry.value) filePanel.value.retryAccess();
  filesOpen.value = true;
}

// Audio
function stopSound() {
  soundGeneration++;
  sound?.close();
  config.audio = false;
}

async function toggleSound() {
  if (!canAudio.value || !online.value) return;
  if (config.audio) {
    stopSound();
  } else {
    const id = ++soundGeneration;
    let ready = false;
    try { ready = await sound.start(); } catch {}
    if (id !== soundGeneration) return;
    if (!ready) {
      stopSound();
      closeSheet();
      showNotice('浏览器未能开启声音，请检查播放权限');
      return;
    }
    config.audio = true;
  }
  sendConfig();
}

// Fullscreen & immersive toolbar hiding
watch(floatingTools, () => {
  toolsOpen.value = false;
  if (following.value) stage?.setZoom('follow');
}, { flush: 'post' });

function toggleTools() {
  if (!toolsOpen.value) releaseInputs();
  toolsOpen.value = !toolsOpen.value;
}

function setImmersive(active) {
  immersive.value = Boolean(active);
}

function exitFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  setImmersive(false);
}

async function toggleFullscreen() {
  if (immersive.value) {
    exitFullscreen();
    return;
  }
  if (isCompact.value) {
    setImmersive(true);
    return;
  }
  try {
    await (rootEl.value || document.documentElement).requestFullscreen();
  } catch {
    setImmersive(true);
    showNotice('浏览器不支持全屏，已隐藏工具栏');
  }
}

function onFullscreenChange() {
  setImmersive(Boolean(document.fullscreenElement));
}

function onGlobalKeydown(e) {
  if (e.key === 'Escape' && (toolsOpen.value || immersive.value) && !sheetOpen.value && (!filesOpen.value || fileRetry.value)) {
    e.stopPropagation();
    if (toolsOpen.value) toolsOpen.value = false;
    else exitFullscreen();
  }
}

// Portrait quick fill-height action
function fillPortraitHeight() {
  chooseZoom('height');
  showNotice('单指平移，双指缩放。点下方「铺高」可切回适应。', 2200);
}

// Stream / display / settings controls
function selectMonitor(index) {
  releaseInputs();
  clearPicture();
  pendingMonitor.value = index;
  config.monitor = index;
  sendConfig();
}

function onHeightChange(e) {
  config.height = Number(e.target.value);
  sendConfig();
}

function onKbpsChange(e) {
  config.kbps = Number(e.target.value);
  sendConfig();
}

function setFpsCap(fps) {
  config.fps = fps;
  sendConfig();
}

function refreshPicture() {
  video?.refresh();
  closeSheet();
  showNotice('已请求新画面');
}

function clearPicture() {
  pendingMonitor.value = null;
  displayId = null;
  earlyFrame = null;
  video?.clear();
  hasFrame.value = false;
  stage?.clear();
  if (following.value) stage?.setZoom('follow');
  frameWidth.value = 0;
  frameHeight.value = 0;
  displayWarning.value = '';
  waitingText.value = '正在获取画面…';
  rendered.value = {};
}

function startFeedback() {
  clearInterval(samplingTimer);
  let previous = performance.now();
  samplingTimer = setInterval(() => {
    const now = performance.now();
    if (!video || document.hidden) return;
    const sample = video.sample((now - previous) / 1000);
    previous = now;
    rendered.value = sample;
    send({ t: 'feedback', queue: sample.queue, fps: sample.fps });
  }, 1000);
}

function showTransition(title, caption = '', canRetry = false, fatal = false) {
  transition.active = true;
  transition.title = title;
  transition.caption = caption;
  transition.canRetry = canRetry;
  transition.fatal = fatal;
}

function teardown() {
  clearTimeout(viewportTimer);
  viewport.value = null;
  clearInterval(samplingTimer);
  samplingTimer = 0;
  closeSheet();
  filesOpen.value = false;
  if (online.value) releaseInputs();
  config.control = false;
  online.value = false;
  // Re-probe from zero even on automatic reconnect. A remembered secondary
  // is a preference, not a valid index until the new host lists its outputs.
  if (config.monitor > 0) restoreMonitor = config.monitor;
  config.monitor = 0;
  stopSound();
  clearPicture();
  clearClipboard();
  stats.value = {};
  policy.value = {};
  display.value = {};
  sessionsState.value = null;
  confirmConsoleTarget.value = null;
  exitFullscreen();
  showNotice();
}

function shutdown() {
  generation++;
  teardown();
  link?.close();
  link = null;
}

function handleDisplay(msg) {
  const list = msg.monitors || [];
  // A saved monitor may be unplugged. Hosts reject an out-of-range index even on the first packet.
  if (restoreMonitor !== null) {
    const index = restoreMonitor;
    restoreMonitor = null;
    if (index < list.length && index !== msg.monitor) {
      selectMonitor(index);
      return;
    }
  }
  if (pendingMonitor.value !== null && msg.monitor !== pendingMonitor.value && list[pendingMonitor.value]) return;
  const id = msg.displayId ?? 0;
  const queued = earlyFrame?.id === id ? earlyFrame.bytes : null;
  if (displayId !== null && (displayId !== id || msg.monitor !== display.value.monitor)) {
    releaseInputs();
    clearPicture();
  }
  pendingMonitor.value = null;
  earlyFrame = null;
  displayId = id;
  display.value = msg;
  const previousMonitor = config.monitor;
  if (Number.isInteger(msg.monitor) && msg.monitor >= 0 && msg.monitor < Math.max(1, list.length)) {
    config.monitor = msg.monitor;
  }
  const lostSound = !msg.audio && config.audio;
  if (lostSound) stopSound();
  if (!permitted.value && config.control) {
    setControlMode(false);
  } else if (desiredControl.value && permitted.value && hasFrame.value && !config.control) {
    setControlMode(true);
  } else if (lostSound || previousMonitor !== config.monitor) {
    // An older transport may still have the removed display in its adaptive config.
    sendConfig();
  }
  if (queued) video?.push(queued);
}

function handleMessage(msg) {
  if (msg.t === 'paths') {
    directPathsState.value = Array.isArray(msg.items) ? msg.items : [];
  } else if (msg.t === 'policy') {
    policy.value = msg;
    if (msg.control !== true) {
      config.control = false;
    } else if (desiredControl.value) {
      config.control = true;
    }
  } else if (msg.t === 'stop') {
    shutdown();
    showTransition('共享已结束', '对方已停止共享，可重新发起连接。', true, false);
  } else if (msg.t === 'error') {
    hostError.value = String(msg.message || '主机报告错误');
    errorCode.value = String(msg.code || '');
    closeSheet();
    showNotice(hostError.value, 5500);
    if (!hasFrame.value) waitingText.value = hostError.value;
  } else if (online.value) {
    if (msg.t === 'displayProgress') {
      releaseInputs();
      clearPicture();
      waitingText.value = String(msg.message || '正在准备显示器…');
    } else if (msg.t === 'displayWarning') displayWarning.value = String(msg.message || '');
    else if (msg.t === 'display') handleDisplay(msg);
    else if (msg.t === 'sessions') sessionsState.value = msg;
    else if (msg.t === 'cursor') stage?.remoteCursor(msg);
    else if (msg.t === 'clip') acceptRemoteClip(msg);
    else if (msg.t === 'stats') stats.value = msg;
    else if (msg.t === 'timing') video?.acceptTxTiming(msg);
  }
}

function handlePacket(kind, bytes, id = 0) {
  if (!online.value) return;
  if (kind === 1) {
    if (id === displayId) video?.push(bytes);
    else if (id > (displayId ?? 0)) earlyFrame = { id, bytes };
  } else if (kind === 2 && config.audio) sound?.push(bytes);
}

function handleStateChange(st) {
  routeName.value = st.route || '';
  statusDetail.value = String(st.detail || '');
  errorCode.value = String(st.code || '');

  if (st.state === 'open') {
    if (!online.value) {
      online.value = true;
      hostError.value = '';
      errorCode.value = '';
      transition.active = false;
      config.control = Boolean(desiredControl.value && policy.value.control === true);
      startFeedback();
      if (document.hidden) send({ t: 'pause', paused: true });
      // The first config must carry the intended size: an intermediate empty
      // viewport would restore the host before the resumed session takes over.
      const current = generation;
      nextTick(() => {
        if (current !== generation || !online.value) return;
        sendConfig(config.control && followWindow.value && restoreMonitor === null ? measureViewport() : null);
      });
    }
  } else if (st.state === 'closed' && /停止共享|结束共享/.test(statusDetail.value)) {
    shutdown();
    showTransition('共享已结束', '对方已停止共享，可重新发起连接。', true, false);
  } else {
    if (online.value) teardown();
    if (st.state === 'connecting') {
      showTransition(`正在连接 ${displayName.value}`, statusDetail.value || '正在协商连接方式…', false, false);
    } else {
      const reason = [statusDetail.value, hostError.value && hostError.value !== statusDetail.value ? hostError.value : '']
        .filter(Boolean)
        .join(' · ');
      showTransition(
        st.state === 'error' ? '无法连接原生桌面' : '连接已断开',
        reason || '请检查设备在线状态后重试。',
        true,
        st.state === 'error',
      );
    }
  }
}

function beginConnect() {
  shutdown();
  hostError.value = '';
  errorCode.value = '';
  directPathsState.value = [];

  const issue = !window.isSecureContext
    ? '请通过 HTTPS 或 localhost 打开，才能安全连接并解码画面。'
    : !window.VideoDecoder || !window.EncodedVideoChunk
      ? '当前浏览器不支持 WebCodecs，请使用支持 H.264 的新版浏览器。'
      : '';
  if (issue) {
    showTransition('浏览器不支持原生桌面', issue, false, true);
    return;
  }

  showTransition(`正在连接 ${displayName.value}`, '正在验证 OpenBear 会话与设备权限…', false, false);
  const id = generation;
  const wrap = fn => (...args) => {
    if (id !== generation) return;
    if (link) fn(...args);
    else queueMicrotask(() => { if (id === generation && link) fn(...args); });
  };
  try {
    link = connectNative({
      serverId: props.serverId,
      control: desiredControl.value,
      rtc: true,
      onState: wrap(handleStateChange),
      onMessage: wrap(handleMessage),
      onPacket: wrap(handlePacket),
    });
  } catch (err) {
    showTransition('无法建立连接', err?.message || '请检查网络或登录后重试。', true, true);
  }
}

function disconnect() {
  shutdown();
  showTransition('已断开连接', `${displayName.value} · 终端和其他页面不受影响。`, true, false);
}

function onVisibilityChange() {
  if (!online.value) return;
  if (document.hidden) {
    releaseInputs();
    send({ t: 'pause', paused: true });
    video?.reset();
    sound?.flush();
    closeSheet();
  } else {
    syncViewport();
    scheduleViewport();
    send({ t: 'pause', paused: false });
    video?.refresh();
    if (config.audio && !sound?.active()) {
      sound?.start().catch(() => showNotice('请重新开启声音'));
    }
  }
}

function onPageHide() {
  shutdown();
}

watch(() => props.serverId, () => {
  if (video && stage) beginConnect();
});

onMounted(() => {
  unsubTheme = subscribeTheme(next => { themeState.value = next; });
  unsubSession = onSessionEnd(() => {
    shutdown();
    showTransition('登录会话已失效', '当前页面登录已失效或账号已切换，请重新登录。', false, true);
  });

  if (typeof window.matchMedia === 'function') {
    compactMq = window.matchMedia('(max-width: 760px), (pointer: coarse)');
    isCompact.value = compactMq.matches;
    compactMq.addEventListener?.('change', syncViewport);
    landscapeMq = window.matchMedia('(pointer: coarse) and (orientation: landscape) and (max-height: 520px)');
    landscapeMq.addEventListener?.('change', syncViewport);
  }
  window.visualViewport?.addEventListener('resize', syncViewport);
  window.visualViewport?.addEventListener('scroll', syncViewport);
  window.addEventListener('resize', syncViewport);
  syncViewport();
  loadPreferences();

  sound = soundPlayer();
  stage = createDesktopStage({
    stage: stageEl.value,
    surface: surfaceEl.value,
    cursor: cursorEl.value,
    ime: imeEl.value,
    composition: compositionEl.value,
    send: sendInput,
    allowed: () => allowed.value,
    focus: () => focusIme(false),
    isCompact: () => isCompact.value,
    pixelWheel: () => effectivePlatform.value === 'darwin',
    onViewport: scheduleViewport,
    onScaleChange: st => {
      Object.assign(scaleState, st);
      if (viewer && hasFrame.value && st.mode !== 'follow') preferredZoom.value = st.mode;
    },
    onPortraitTip: top => { portraitTipTop.value = top; },
    initialTrackpad: trackpad.value,
    onTrackpadChange: v => { trackpad.value = v; },
    onNotice: (m, d) => showNotice(m, d),
  });

  video = videoPlayer(
    screenEl.value,
    () => send({ t: 'idr' }),
    (w, h) => {
      if (displayId === null || !w || !h) return;
      // On older hosts, discard a delayed old-size keyframe after the new
      // display status. The normal keyframe retry will reseed the decoder.
      const info = display.value;
      if (!hasFrame.value && !displayId && info.width && info.height && (w !== info.width || h !== info.height)) {
        video.reset();
        return;
      }
      if (frameWidth.value === w && frameHeight.value === h && hasFrame.value) return;
      frameWidth.value = w;
      frameHeight.value = h;
      if (viewer && !hasFrame.value && !following.value) stage.setZoom(preferredZoom.value);
      hasFrame.value = true;
      stage.show(w, h);
      // Enter control automatically once the first frame arrives if authorized and user didn't choose view-only.
      if (desiredControl.value && permitted.value && !config.control) {
        setControlMode(true);
      } else if (config.control && !isCompact.value) {
        focusIme(false);
      }
    },
    msg => {
      if (!hasFrame.value) waitingText.value = msg;
      else showNotice(msg, 5000);
    },
    () => config.fps > 30,
  );

  window.addEventListener('blur', releaseInputs);
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  window.addEventListener('keydown', onGlobalKeydown, true);

  beginConnect();
});

onBeforeUnmount(() => {
  shutdown();
  clearTimeout(noticeTimer);
  clearTimeout(commitTimer);
  unsubTheme();
  unsubSession();
  compactMq?.removeEventListener?.('change', syncViewport);
  landscapeMq?.removeEventListener?.('change', syncViewport);
  window.visualViewport?.removeEventListener('resize', syncViewport);
  window.visualViewport?.removeEventListener('scroll', syncViewport);
  window.removeEventListener('resize', syncViewport);
  window.removeEventListener('blur', releaseInputs);
  window.removeEventListener('pagehide', onPageHide);
  document.removeEventListener('visibilitychange', onVisibilityChange);
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  window.removeEventListener('keydown', onGlobalKeydown, true);
  stage?.destroy();
  video?.destroy();
  sound?.close();
  stage = null;
  video = null;
  sound = null;
});
</script>

<template>
  <div
    ref="rootEl"
    class="bd-root"
    :class="{ 'is-immersive': immersive && !floatingTools, 'is-dark': isDark, 'is-landscape': floatingTools, 'tools-open': toolsOpen }"
    :style="viewportStyle"
  >
    <header class="bd-header">
      <div class="bd-brand" :class="{ 'is-active-session': !transition.active }">
        <svg viewBox="0 0 32 32" aria-hidden="true">
          <circle cx="9.2" cy="8.8" r="4.2" fill="currentColor" />
          <circle cx="22.8" cy="8.8" r="4.2" fill="currentColor" />
          <rect x="4.6" y="8.2" width="22.8" height="18.2" rx="8.6" fill="currentColor" />
          <rect x="8.2" y="12.2" width="15.6" height="10.2" rx="4.2" fill="var(--bd-panel)" />
          <circle cx="12.7" cy="17.3" r="1.7" fill="currentColor" />
          <circle cx="19.3" cy="17.3" r="1.7" fill="currentColor" />
          <path d="M14.7 19.7c.7.7 1.9.7 2.6 0" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        </svg>
        <span>BearDesk</span>
      </div>

      <button
        v-if="transition.active"
        type="button"
        class="bd-btn bd-icon bd-home-theme"
        :title="isDark ? '切换到浅色' : '切换到深色'"
        :aria-label="isDark ? '切换到浅色' : '切换到深色'"
        @click="toggleTheme"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="isDark ? ICONS.sun : ICONS.moon" /></svg>
      </button>

      <div v-show="!transition.active" class="bd-toolbar">
        <button
          type="button"
          class="bd-btn bd-peer"
          :title="`${displayName} · 连接状态`"
          aria-label="连接状态"
          @click="openSheet('status', $event)"
        >
          <span class="bd-led" aria-hidden="true" />
          <span class="bd-peer-name">{{ displayName }}</span>
        </button>

        <div class="bd-segment" role="group" aria-label="交互模式">
          <button
            type="button"
            class="bd-btn"
            :aria-pressed="String(!config.control)"
            @click="setControlMode(false, { userAction: true })"
          >仅看</button>
          <button
            type="button"
            class="bd-btn bd-control-btn"
            :aria-pressed="String(config.control)"
            :disabled="!permitted || !hasFrame"
            :title="!permitted ? '主机未授权控制' : hasFrame ? '控制远程桌面' : '正在等待画面'"
            @click="setControlMode(true, { userAction: true })"
          >控制</button>
        </div>

        <div class="bd-tools">
          <div class="bd-zoom bd-wide" role="group" aria-label="画面缩放">
            <button type="button" class="bd-btn bd-icon" title="缩小画面" aria-label="缩小画面" @click="stage?.stepZoom('out')">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.minus" /></svg>
            </button>
            <label class="bd-scale" :title="`当前 ${scaleState.percent}% · 选择缩放方式`">
              <span>{{ scaleState.label }}</span>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.down" /></svg>
              <select :value="scaleState.mode" aria-label="缩放模式" @change="chooseZoom($event.target.value)">
                <option v-for="[val, text] in zoomOptions" :key="val" :value="val">{{ text }}</option>
              </select>
            </label>
            <button type="button" class="bd-btn bd-icon" title="放大画面" aria-label="放大画面" @click="stage?.stepZoom('in')">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.plus" /></svg>
            </button>
          </div>

          <span class="bd-sep bd-wide" aria-hidden="true" />

          <button
            type="button"
            class="bd-btn bd-wide"
            :disabled="!allowed"
            :title="allowed ? '发送快捷键' : '请先切换到控制模式'"
            aria-label="快捷键"
            @click="openSheet('keys', $event)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.keys" /></svg>
            <span>快捷键</span>
          </button>

          <button
            type="button"
            class="bd-btn bd-wide"
            :disabled="!allowed"
            :title="allowed ? '剪贴板与文本' : '请先切换到控制模式'"
            aria-label="剪贴板"
            @click="openSheet('clip', $event)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.clip" /></svg>
            <span>剪贴板</span>
          </button>

          <button
            v-if="files"
            type="button"
            class="bd-btn bd-wide"
            :disabled="!canUseFiles"
            :title="canUseFiles ? fileRetry || '文件上传与下载' : '需拥有控制与文件权限'"
            :aria-label="fileRetry || '文件'"
            :class="{'bd-file-retry': fileRetry}"
            @click="openFiles"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="fileRetry ? ICONS.refresh : ICONS.folder" /></svg>
            <span>{{ fileRetry ? '重试' : '文件' }}</span>
          </button>

          <button
            type="button"
            class="bd-btn bd-icon bd-wide"
            :disabled="!canAudio"
            :aria-pressed="String(config.audio)"
            :title="!canAudio ? '主机不支持声音' : config.audio ? '关闭声音' : '开启声音'"
            :aria-label="!canAudio ? '主机不支持声音' : config.audio ? '关闭声音' : '开启声音'"
            @click="toggleSound"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="config.audio ? ICONS.volume : ICONS.muted" /></svg>
          </button>

          <button
            type="button"
            class="bd-btn bd-icon"
            title="画面设置"
            aria-label="画面设置"
            @click="openSheet('settings', $event)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.tune" /></svg>
          </button>

          <button
            v-if="!floatingTools"
            type="button"
            class="bd-btn bd-icon"
            :title="immersive ? '退出全屏' : '全屏'"
            :aria-label="immersive ? '退出全屏' : '全屏'"
            @click="toggleFullscreen"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="immersive ? ICONS.shrink : ICONS.expand" /></svg>
          </button>

          <span class="bd-sep" aria-hidden="true" />

          <button type="button" class="bd-btn bd-danger" title="断开连接" aria-label="断开连接" @click="disconnect">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.power" /></svg>
            <span>断开</span>
          </button>
        </div>
      </div>
    </header>

    <!-- Connecting / Error / Disconnected screen (no manual token entry) -->
    <main v-show="transition.active" class="bd-landing">
      <section class="bd-welcome">
        <svg class="bd-scene" viewBox="0 0 192 102" aria-hidden="true">
          <ellipse class="bd-sc-shadow" cx="96" cy="91" rx="71" ry="4" />
          <rect class="bd-sc-paper" x="28" y="13" width="90" height="63" rx="7" />
          <path class="bd-sc-base" d="M28 24h90M60 76l-5 12h36l-5-12" />
          <circle cx="35.5" cy="18.5" r="1" fill="currentColor" stroke="none" />
          <circle cx="40.5" cy="18.5" r="1" fill="currentColor" stroke="none" />
          <circle cx="45.5" cy="18.5" r="1" fill="currentColor" stroke="none" />
          <rect class="bd-sc-tint" x="38" y="33" width="38" height="26" rx="3.5" />
          <path class="bd-sc-base" d="M84 36h22M84 44h18M84 52h13" />
          <circle class="bd-sc-wave" cx="122" cy="48" r="16" />
          <rect class="bd-sc-paper" x="114" y="31" width="54" height="57" rx="8" />
          <path class="bd-sc-base" d="M135 37h12M134 82h14" />
          <path class="bd-sc-spark" d="M126 57l9-7-2 10 9-5" />
          <path class="bd-sc-tip" d="M97 57l14 6-6 2.5-2.5 6Z" />
        </svg>

        <h1>{{ transition.title }}</h1>
        <p class="bd-caption">{{ transition.caption }}</p>

        <div class="bd-actions">
          <button v-if="transition.canRetry" type="button" class="bd-btn bd-primary" @click="beginConnect">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.refresh" /></svg>
            <span>重新连接</span>
          </button>

          <button
            v-if="transition.fatal && canOfferLegacy"
            type="button"
            class="bd-btn bd-secondary"
            @click="emit('legacy')"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.monitor" /></svg>
            <span>改用旧协议（{{ effectivePlatform === 'darwin' ? '屏幕共享 VNC' : 'RDP' }}）</span>
          </button>

          <button type="button" class="bd-btn bd-ghost" @click="emit('back')">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.arrowLeft" /></svg>
            <span>返回服务器</span>
          </button>
        </div>

        <p v-if="transition.fatal && canOfferLegacy" class="bd-legacy-note">
          旧协议可能影响对方现有桌面会话，仅在您确认需要时手动切换。
        </p>
      </section>
    </main>

    <!-- Active native desktop session -->
    <main v-show="!transition.active" class="bd-session">
      <div v-if="displayWarning" class="bd-session-bar" role="status">
        <span class="bd-session-info">{{ displayWarning }}</span>
        <div class="bd-session-actions">
          <button type="button" class="bd-btn bd-session-btn" @click="beginConnect">重新连接</button>
          <button v-if="canOfferLegacy" type="button" class="bd-btn bd-session-btn" @click="emit('legacy')">改用 RDP</button>
          <button type="button" class="bd-btn bd-session-btn" @click="displayWarning = ''">关闭</button>
        </div>
      </div>
      <!-- Windows multi-session & secure desktop action bar -->
      <div v-if="sessionBanner" class="bd-session-bar" role="region" aria-label="Windows 会话控制">
        <span class="bd-session-info">{{ sessionBanner.text }}</span>
        <div class="bd-session-actions">
          <button
            v-if="sessionBanner.showSAS"
            type="button"
            class="bd-btn bd-session-btn"
            :disabled="!allowed"
            :title="allowed ? '发送安全注意序列 Ctrl + Alt + Del' : '请先切换到控制模式'"
            @click="sendSAS"
          >Ctrl + Alt + Del</button>
          <button
            v-for="act in sessionBanner.actions"
            :key="act.key"
            type="button"
            class="bd-btn bd-session-btn"
            :class="{ 'is-warn': act.warn }"
            :disabled="!allowed"
            :title="allowed ? act.label : '请先切换到控制模式'"
            @click="triggerSessionAction(act)"
          >{{ act.label }}</button>
        </div>
      </div>

      <div
        ref="stageEl"
        class="bd-stage"
        tabindex="0"
        aria-label="远程桌面，点击画面后输入，Ctrl + Alt + 空格释放键盘"
        @keydown="onStageKeydown"
      >
        <div ref="surfaceEl" class="bd-surface" :hidden="!hasFrame">
          <canvas ref="screenEl" class="bd-canvas" width="1" height="1" aria-label="远程桌面画面" />
          <svg ref="cursorEl" class="bd-cursor" viewBox="0 0 24 24" hidden aria-hidden="true">
            <path d="M2 1.5 3 19l5-4 4 7 3-1.8-4-7 6-.5Z" />
          </svg>
        </div>

        <textarea
          ref="imeEl"
          class="bd-ime"
          rows="1"
          aria-label="远程键盘输入"
          inputmode="none"
          tabindex="-1"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          @blur="onImeBlur"
          @keydown="onImeKeydown"
          @keyup="onImeKeyup"
          @paste="onImePasteOrDrop"
          @drop="onImePasteOrDrop"
          @compositionstart="onCompositionStart"
          @compositionupdate="onCompositionUpdate"
          @compositionend="onCompositionEnd"
          @beforeinput="onImeBeforeInput"
          @input="onImeInput"
        />
        <span ref="compositionEl" class="bd-composition" :hidden="!composingText">{{ composingText }}</span>

        <!-- Approved portrait quick fill-height control -->
        <div v-if="portraitTipTop && !trackpad && !immersive && !floatingTools && hasFrame" class="bd-portrait-tip" :style="{ top: `${portraitTipTop}px` }" @pointerdown.stop>
          <button type="button" class="bd-btn bd-portrait-btn" @click.stop="fillPortraitHeight">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.expand" /></svg>
            <span>铺满高度</span>
          </button>
          <span>双指上下滑动可滚动网页</span>
        </div>

        <div v-if="!hasFrame" class="bd-waiting" role="status">{{ waitingText }}</div>
      </div>

      <!-- Mobile soft keyboard modifiers -->
      <div v-if="softKeyboard" class="bd-modifiers" @pointerdown.prevent>
        <button type="button" class="bd-btn" :aria-pressed="String(latchedMods.includes('ControlLeft'))" @click="toggleModifier('ControlLeft')">Ctrl</button>
        <button type="button" class="bd-btn" :aria-pressed="String(latchedMods.includes('AltLeft'))" @click="toggleModifier('AltLeft')">Alt</button>
        <button type="button" class="bd-btn" :aria-pressed="String(latchedMods.includes('MetaLeft'))" @click="toggleModifier('MetaLeft')">{{ shortcutPalette.metaName }}</button>
        <button type="button" class="bd-btn" @click="sendShortcutCodes('Escape')">Esc</button>
        <button type="button" class="bd-btn" @click="sendShortcutCodes('Tab')">Tab</button>
        <button type="button" class="bd-btn" aria-label="左" @click="sendShortcutCodes('ArrowLeft')">←</button>
        <button type="button" class="bd-btn" aria-label="下" @click="sendShortcutCodes('ArrowDown')">↓</button>
        <button type="button" class="bd-btn" aria-label="上" @click="sendShortcutCodes('ArrowUp')">↑</button>
        <button type="button" class="bd-btn" aria-label="右" @click="sendShortcutCodes('ArrowRight')">→</button>
      </div>

      <!-- Mobile touch bar -->
      <div class="bd-touchbar" @pointerdown="e => { if (softKeyboard) e.preventDefault(); }">
        <button type="button" class="bd-btn" :disabled="!allowed" :aria-pressed="String(softKeyboard)" @click="softKeyboard ? imeEl?.blur() : focusIme(true)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.keyboard" /></svg>
          <span>键盘</span>
        </button>
        <button type="button" class="bd-btn" :disabled="!allowed" :aria-pressed="String(trackpad)" @click="stage?.toggleTrackpad()">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="trackpad ? ICONS.pad : ICONS.pointer" /></svg>
          <span>{{ trackpad ? '触控板' : '直点' }}</span>
        </button>
        <button type="button" class="bd-btn" :disabled="!allowed" @click="stage?.rightClick()">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.mouse" /></svg>
          <span>右键</span>
        </button>
        <button type="button" class="bd-btn" :disabled="!allowed" @click="openSheet('keys', $event)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.keys" /></svg>
          <span>快捷键</span>
        </button>
        <button type="button" class="bd-btn" :disabled="!allowed" @click="openSheet('clip', $event)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.clip" /></svg>
          <span>剪贴板</span>
        </button>
        <button v-if="files" type="button" class="bd-btn" :class="{'bd-file-retry': fileRetry}" :aria-label="fileRetry || undefined" :disabled="!canUseFiles" @click="openFiles">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="fileRetry ? ICONS.refresh : ICONS.folder" /></svg>
          <span>{{ fileRetry ? '重试' : '文件' }}</span>
        </button>
        <button type="button" class="bd-btn" :disabled="!canAudio" :aria-pressed="String(config.audio)" @click="toggleSound">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="config.audio ? ICONS.volume : ICONS.muted" /></svg>
          <span>声音</span>
        </button>
      </div>

      <!-- Status footer -->
      <footer class="bd-footer">
        <button type="button" class="bd-btn bd-metrics" aria-label="实时状态" @click="openSheet('status', $event)">
          <svg class="bd-signal-icon" viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.signal" /></svg>
          <span>{{ routeLabel }}</span>
          <span>{{ rttText }}</span>
          <span>{{ fpsValue }} fps</span>
          <span>{{ bitrateText }}</span>
          <svg class="bd-chevron-up" viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.down" /></svg>
        </button>

        <button type="button" class="bd-btn bd-resolution" @click="openSheet('settings', $event)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.monitor" /></svg>
          <span>{{ streamSizeText }}</span>
          <span>{{ scaleState.label }}</span>
        </button>

        <div class="bd-zoom bd-phone-zoom" role="group" aria-label="画面缩放">
          <button type="button" class="bd-btn bd-icon" title="缩小画面" aria-label="缩小画面" @click="stage?.stepZoom('out')">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.minus" /></svg>
          </button>
          <label class="bd-scale" :title="`当前 ${scaleState.percent}% · 选择缩放方式`">
            <span>{{ scaleState.label }}</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.down" /></svg>
            <select :value="scaleState.mode" aria-label="选择缩放方式" @change="chooseZoom($event.target.value)">
              <option v-for="[val, text] in zoomOptions" :key="val" :value="val">{{ text }}</option>
            </select>
          </label>
          <button type="button" class="bd-btn bd-icon" title="放大画面" aria-label="放大画面" @click="stage?.stepZoom('in')">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.plus" /></svg>
          </button>
        </div>

        <button
          type="button"
          class="bd-btn bd-icon bd-desk-theme"
          :title="isDark ? '切换到浅色' : '切换到深色'"
          :aria-label="isDark ? '切换到浅色' : '切换到深色'"
          @click="toggleTheme"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="isDark ? ICONS.sun : ICONS.moon" /></svg>
        </button>
      </footer>
    </main>

    <template v-if="floatingTools">
      <div v-if="toolsOpen" class="bd-tools-outside" aria-hidden="true" @click="toolsOpen = false" />
      <button
        type="button"
        class="bd-btn bd-landscape-handle"
        :aria-expanded="String(toolsOpen)"
        :aria-label="toolsOpen ? '收起工具栏' : '显示工具栏'"
        @click="toggleTools"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.down" /></svg>
      </button>
    </template>
    <button
      v-else-if="immersive"
      type="button"
      class="bd-btn bd-reveal"
      title="显示工具栏"
      aria-label="显示工具栏"
      @click="setImmersive(false)"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.down" /></svg>
    </button>

    <!-- Popover / bottom sheet dialog -->
    <dialog
      ref="sheetEl"
      class="bd-sheet"
      :class="{ 'is-bottom': sheetBottom, 'is-shown': sheetOpen, 'is-drag': sheetDragging }"
      :style="{
        '--bd-anchor': sheetAnchor,
        '--bd-offset': `${sheetOffset}px`,
        '--bd-shade': String(sheetShade),
      }"
      aria-labelledby="bd-sheet-heading"
      @cancel.prevent="closeSheet"
      @click="onSheetBackdropClick"
    >
      <div
        class="bd-sheet-handle"
        @pointerdown="onSheetHandleDown"
        @pointermove="onSheetHandleMove"
        @pointerup="onSheetHandleUp"
        @pointercancel="onSheetHandleUp"
      >
        <h2 id="bd-sheet-heading">{{ SHEET_TITLES[activePanel] || '' }}</h2>
        <button type="button" class="bd-btn bd-icon" aria-label="关闭面板" title="关闭面板" @click="closeSheet">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.x" /></svg>
        </button>
      </div>

      <div ref="panelsEl" class="bd-sheet-panels">
        <!-- Settings -->
        <section v-show="activePanel === 'settings'">
          <label class="bd-row">
            <span>显示器</span>
            <select class="bd-monitor" :value="String(config.monitor)" :disabled="monitors.length < 2 || pendingMonitor !== null" @change="selectMonitor(Number($event.target.value))">
              <option v-for="(m, idx) in monitors" :key="idx" :value="String(idx)">
                {{ m.name || `显示器 ${idx + 1}` }}{{ m.width ? ` · ${m.width}×${m.height}` : '' }}
              </option>
            </select>
          </label>

          <div v-if="display.viewport" class="bd-row">
            <span>远程分辨率跟随窗口</span>
            <button
              type="button"
              class="bd-btn bd-switch"
              :disabled="!canFollow"
              :aria-pressed="String(following)"
              aria-label="远程分辨率跟随窗口"
              :title="canFollow ? '关闭或断开后恢复原分辨率' : '仅在控制时可用'"
              @click="chooseZoom(following ? 'fit' : 'follow')"
            />
          </div>

          <div class="bd-row">
            <span>画面缩放</span>
            <div class="bd-zoom bd-row-zoom">
              <button type="button" class="bd-btn bd-icon" aria-label="缩小画面" @click="stage?.stepZoom('out')">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.minus" /></svg>
              </button>
              <label class="bd-scale">
                <span>{{ scaleState.label }}</span>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.down" /></svg>
                <select :value="scaleState.mode" aria-label="缩放模式" @change="chooseZoom($event.target.value)">
                  <option v-for="[val, text] in zoomOptions" :key="val" :value="val">{{ text }}</option>
                </select>
              </label>
              <button type="button" class="bd-btn bd-icon" aria-label="放大画面" @click="stage?.stepZoom('in')">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.plus" /></svg>
              </button>
            </div>
          </div>

          <hr class="bd-hr" />

          <label class="bd-row">
            <span>视频分辨率上限</span>
            <select :value="String(config.height)" @change="onHeightChange">
              <option value="0">自动 · 最高 {{ autoHeight }}p</option>
              <option value="540">540p</option>
              <option value="720">720p</option>
              <option value="1080">1080p</option>
              <option value="1440">1440p</option>
              <option value="2160">原始 · 最高 2160p</option>
            </select>
          </label>

          <label class="bd-row">
            <span>画质与码率</span>
            <select :value="String(config.kbps)" @change="onKbpsChange">
              <option value="2000">流畅 · 2 Mbps</option>
              <option value="4500">均衡 · 4.5 Mbps</option>
              <option value="9000">清晰 · 9 Mbps</option>
              <option value="16000">高清 · 16 Mbps</option>
            </select>
          </label>

          <div class="bd-row">
            <span>帧率上限</span>
            <div class="bd-segment" role="group" aria-label="帧率上限">
              <button
                v-for="fps in [15, 30, 45, 60]"
                :key="fps"
                type="button"
                class="bd-btn"
                :aria-pressed="String(config.fps === fps)"
                @click="setFpsCap(fps)"
              >{{ fps }}</button>
            </div>
          </div>

          <p class="bd-hint">帧率影响流畅度。画面静止时，码率和帧率会降低。</p>

          <div class="bd-row">
            <span>主机声音</span>
            <button
              type="button"
              class="bd-btn bd-switch"
              :disabled="!canAudio"
              :aria-pressed="String(config.audio)"
              :aria-label="config.audio ? '关闭声音' : '开启声音'"
              @click="toggleSound"
            />
          </div>

          <div v-if="crossPlatform" class="bd-row">
            <span>Win / Mac 快捷键映射</span>
            <button
              type="button"
              class="bd-btn bd-switch"
              :aria-pressed="String(mapShortcuts)"
              aria-label="Win / Mac 快捷键映射"
              @click="mapShortcuts = !mapShortcuts"
            />
          </div>

          <hr class="bd-hr" />

          <button type="button" class="bd-btn bd-action" @click="refreshPicture">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.refresh" /></svg>
            <span>刷新画面</span>
          </button>

          <p class="bd-hint">
            <template v-if="following">随窗时显示完整桌面，关闭跟随或断开时恢复原分辨率。</template>
            {{ gestureHint }}
          </p>
        </section>

        <!-- Connection status -->
        <section v-show="activePanel === 'status'">
          <strong class="bd-device-name">{{ displayName }}</strong>
          <dl class="bd-dl">
            <dt>连接方式</dt><dd>{{ routeLabel }}</dd>
            <template v-for="row in directRows" :key="row.via">
              <dt>{{ row.label }}</dt><dd>{{ row.text }}</dd>
            </template>
            <dt>操作权限</dt><dd>{{ permissionLabel }}</dd>
            <dt>画面</dt><dd>{{ streamSizeText }}</dd>
            <dt>编码器</dt><dd>{{ display.encoder || '–' }}</dd>
            <dt>往返延迟</dt><dd>{{ rttText }}</dd>
            <template v-if="stats.targetKbps && stats.targetFps">
              <dt>当前编码目标</dt><dd>{{ stats.targetKbps / 1000 }} Mbps · {{ stats.targetFps }} fps</dd>
            </template>
            <dt>接收码率</dt><dd>{{ bitrateText }}</dd>
            <dt>接收 / 呈现</dt><dd>{{ rendered.receivedFps ?? '–' }} / {{ fpsValue }} fps</dd>
            <dt>解码队列</dt><dd>{{ rendered.queue ?? '–' }} 帧</dd>
            <dt>传输 / 本地丢帧</dt><dd>{{ stats.dropped ?? '–' }} / {{ rendered.dropped ?? '–' }} 帧</dd>
            <dt>主机声音</dt><dd>{{ soundLabel }}</dd>
          </dl>
          <p v-if="suggestTraversal" class="bd-hint">想降低延迟？在组网里给一台离你近、有公网地址的节点打开「穿透服务」。</p>
          <p v-if="hostError || statusDetail" class="bd-hint">{{ hostError || statusDetail }}</p>
          <div class="bd-pair">
            <button type="button" class="bd-btn" @click="beginConnect">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.refresh" /></svg>
              <span>重新连接</span>
            </button>
            <button type="button" class="bd-btn bd-danger" @click="disconnect">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.power" /></svg>
              <span>断开连接</span>
            </button>
          </div>
        </section>

        <!-- Shortcuts (ordinary desktop only; no SAS / lock / session takeover) -->
        <section v-show="activePanel === 'keys'">
          <div v-if="crossPlatform" class="bd-shortcut-banner">
            <span>{{ mapShortcuts ? `已开启双向快捷键映射（${clientOS === 'darwin' ? 'macOS → ' : 'Win/Linux → '}${effectivePlatform === 'darwin' ? 'macOS' : 'Win/Linux'}）` : '已暂停双向快捷键映射（按物理键直传）' }}</span>
            <button type="button" class="bd-btn bd-link-btn" @click="mapShortcuts = !mapShortcuts">{{ mapShortcuts ? '暂停' : '开启' }}</button>
          </div>

          <div v-if="canSendSAS" class="bd-shortcut-list bd-sas-list">
            <button
              type="button"
              class="bd-btn bd-shortcut-item bd-sas-btn"
              :disabled="!allowed"
              @click="sendSAS(); closeSheet()"
            >
              <span>安全注意序列（解锁 / 登录）</span>
              <kbd>Ctrl + Alt + Del</kbd>
            </button>
          </div>

          <hr v-if="canSendSAS" class="bd-hr" />

          <div class="bd-shortcut-list">
            <button
              v-for="item in shortcutPalette.editItems"
              :key="item.name"
              type="button"
              class="bd-btn bd-shortcut-item"
              @click="sendShortcutCodes(...item.codes); closeSheet()"
            >
              <span>{{ item.name }}</span>
              <kbd>{{ item.hint }}</kbd>
            </button>
          </div>

          <hr class="bd-hr" />

          <div class="bd-shortcut-list">
            <button
              v-for="item in shortcutPalette.navItems"
              :key="item.name"
              type="button"
              class="bd-btn bd-shortcut-item"
              @click="sendShortcutCodes(...item.codes); closeSheet()"
            >
              <span>{{ item.name }}</span>
              <kbd>{{ item.hint }}</kbd>
            </button>
          </div>

          <div class="bd-keygrid">
            <button type="button" class="bd-btn" @click="sendShortcutCodes('Escape'); closeSheet()">Esc</button>
            <button type="button" class="bd-btn" @click="sendShortcutCodes('Tab'); closeSheet()">Tab</button>
            <button type="button" class="bd-btn" @click="sendShortcutCodes('Delete'); closeSheet()">Del</button>
            <button type="button" class="bd-btn" @click="sendShortcutCodes('Enter'); closeSheet()">Enter</button>
            <button type="button" class="bd-btn" aria-label="向左" @click="sendShortcutCodes('ArrowLeft')">←</button>
            <button type="button" class="bd-btn" aria-label="向下" @click="sendShortcutCodes('ArrowDown')">↓</button>
            <button type="button" class="bd-btn" aria-label="向上" @click="sendShortcutCodes('ArrowUp')">↑</button>
            <button type="button" class="bd-btn" aria-label="向右" @click="sendShortcutCodes('ArrowRight')">→</button>
          </div>

          <p class="bd-hint">{{ keysHint }}</p>
        </section>

        <!-- Clipboard & direct text -->
        <section v-show="activePanel === 'clip'">
          <p class="bd-hint">仅手动传送纯文本，最多 64 KiB。关闭面板后清空下方内容。</p>
          <textarea
            ref="clipBufferEl"
            v-model="clipBuffer"
            class="bd-buffer"
            rows="5"
            placeholder="粘贴或输入文本"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            aria-label="传送文本"
            @input="onClipInput"
          />
          <div class="bd-pair">
            <button type="button" class="bd-btn" @click="readLocalClip">读取本机</button>
            <button type="button" class="bd-btn" @click="writeLocalClip">复制到本机</button>
          </div>
          <div class="bd-pair">
            <button type="button" class="bd-btn" :disabled="clipReading" @click="requestRemoteClip">读取远端</button>
            <button type="button" class="bd-btn" @click="transmitClip('clipSet')">写入远端剪贴板</button>
          </div>
          <button type="button" class="bd-btn bd-primary" @click="transmitClip('text')">
            <span>直接输入到远端</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.arrow" /></svg>
          </button>
          <div class="bd-clip-status" role="status">{{ clipStatus }}</div>
        </section>
      </div>
    </dialog>

    <!-- Explicit confirmation modal before disconnecting an active RDP session via tscon -->
    <div v-if="confirmConsoleTarget" class="bd-confirm-backdrop" role="dialog" aria-modal="true" aria-label="确认接回本机屏幕" @click.self="cancelConsoleTakeover">
      <div class="bd-confirm-card">
        <h3>确认接回本机屏幕</h3>
        <p>确认把 <strong>{{ confirmConsoleTarget.user || ('会话 #' + confirmConsoleTarget.sessionId) }}</strong> 的 RDP 会话接回本机屏幕吗？此操作会断开对方当前的 RDP 连接。</p>
        <div class="bd-confirm-actions">
          <button type="button" class="bd-btn" @click="cancelConsoleTakeover">取消</button>
          <button type="button" class="bd-btn bd-danger bd-confirm-ok" @click="confirmConsoleTakeover">确认接回（断开 RDP）</button>
        </div>
      </div>
    </div>

    <!-- Toast notice -->
    <div v-if="noticeText" class="bd-notice" role="status">{{ noticeText }}</div>

    <!-- Reusable file transfer drawer (reuses existing FileBrowser.vue & protections) -->
    <DeskFiles
      ref="filePanel"
      v-if="files"
      v-model="filesOpen"
      :server-id="serverId"
      :platform="effectivePlatform"
      :phone="isCompact"
      :title="`文件传输 · ${displayName}`"
    />
  </div>
</template>

<style scoped>
.bd-root {
  --bd-ink: var(--ob-text-strong);
  --bd-muted: var(--ob-text-subtle);
  --bd-panel: var(--ob-surface);
  --bd-canvas: var(--ob-sidebar);
  --bd-well: var(--ob-surface-soft);
  --bd-stage: #1c1e21;
  --bd-floating-panel: rgb(var(--ob-surface-rgb) / .95);
  --bd-line: var(--ob-border);
  --bd-edge: var(--ob-border-strong);
  --bd-accent: #117f70;
  --bd-accent-soft: #d3efe8;
  --bd-primary-hover: #1d423c;
  --bd-danger: var(--ob-danger);
  --bd-danger-hover: var(--ob-danger-soft);
  --bd-shadow: var(--ob-shadow-popover);
  --bd-mono: var(--ob-font-mono);
  position: fixed;
  inset: var(--bd-top, 0px) 0 auto;
  height: var(--bd-vh, 100dvh);
  display: flex;
  flex-direction: column;
  background: var(--bd-canvas);
  color: var(--bd-ink);
  overflow: hidden;
  overscroll-behavior: none;
  font: var(--ob-size-body)/1.5 var(--ob-font-ui);
  -webkit-text-size-adjust: 100%;
  -webkit-font-smoothing: antialiased;
}

.bd-root.is-dark,
:global(.dark) .bd-root,
:global([data-theme="dark"]) .bd-root {
  --bd-stage: #101213;
  --bd-accent: #70d5bc;
  --bd-accent-soft: #21453e;
  --bd-primary-hover: #c5e6de;
}

.bd-root *,
.bd-root *::before,
.bd-root *::after {
  box-sizing: border-box;
  -webkit-tap-highlight-color: transparent;
}

.bd-btn,
.bd-scale {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: var(--ob-size-control);
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  padding: 0 9px;
  min-height: 34px;
  white-space: nowrap;
  touch-action: manipulation;
  user-select: none;
  transition: background 0.13s, color 0.13s;
}

.bd-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.bd-btn:focus-visible,
.bd-scale:focus-within,
.bd-buffer:focus-visible,
.bd-root select:focus-visible {
  outline: 2px solid var(--bd-accent);
  outline-offset: -1px;
}

.bd-btn[aria-pressed="true"] {
  background: var(--bd-well);
  color: var(--bd-accent);
}

@media (hover: hover) {
  .bd-btn:not(:disabled):hover,
  .bd-scale:hover {
    background-color: var(--bd-well);
  }
  .bd-danger:not(:disabled):hover {
    background-color: var(--bd-danger-hover);
  }
}

.bd-btn:not(:disabled):active {
  background: var(--bd-line);
}

.bd-btn svg,
.bd-scale svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linejoin: round;
  stroke-linecap: round;
  flex: none;
}

.bd-icon {
  width: 34px;
  flex: none;
  padding: 0;
}

.bd-danger {
  color: var(--bd-danger);
}

.bd-primary {
  width: 100%;
  height: 44px;
  background: var(--bd-ink);
  color: var(--bd-panel);
  border-radius: 9px;
  font-size: 14px;
  font-weight: 600;
  gap: 8px;
}

.bd-primary:not(:disabled):hover {
  background: var(--bd-primary-hover);
}

.bd-secondary {
  width: 100%;
  height: 42px;
  background: var(--bd-well);
  color: var(--bd-ink);
  border-radius: 9px;
  font-size: var(--ob-size-control);
}

.bd-btn.bd-file-retry {
  color: var(--ob-blue);
  background: var(--ob-blue-soft);
}

.bd-ghost {
  width: 100%;
  height: 38px;
  color: var(--bd-muted);
}

.bd-header,
.bd-footer,
.bd-touchbar,
.bd-modifiers {
  background: var(--bd-panel);
  flex: none;
  display: flex;
  align-items: center;
  user-select: none;
  padding-inline: max(12px, env(safe-area-inset-left)) max(12px, env(safe-area-inset-right));
}

.bd-header {
  border-bottom: 1px solid var(--bd-line);
  padding-block: calc(8px + env(safe-area-inset-top)) 8px;
}

.bd-brand {
  display: inline-flex;
  gap: 7px;
  align-items: center;
  margin: 0 7px;
  font: 700 17px/1 'Avenir Next', 'Trebuchet MS', 'DejaVu Sans', sans-serif;
  letter-spacing: -0.55px;
  user-select: none;
  flex: none;
}

.bd-brand svg {
  width: 26px;
  height: 26px;
  stroke: none;
}

.bd-home-theme,
.bd-tools {
  margin-left: auto;
}

.bd-toolbar,
.bd-tools,
.bd-zoom,
.bd-segment {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

.bd-toolbar {
  flex: 1;
  gap: 10px;
}

.bd-peer {
  gap: 8px;
  max-width: 34%;
  flex-shrink: 10;
}

.bd-peer-name {
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}

.bd-led {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--bd-accent);
}

.bd-segment {
  background: var(--bd-well);
  padding: 3px;
  border-radius: 9px;
  flex: none;
}

.bd-segment .bd-btn {
  min-height: 28px;
  padding: 0 13px;
  color: var(--bd-muted);
  border-radius: 6px;
}

.bd-segment .bd-btn[aria-pressed="true"]:not(:disabled) {
  background: var(--bd-panel);
  color: var(--bd-ink);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.08);
}

.bd-control-btn[aria-pressed="true"] {
  color: var(--bd-accent);
}

.bd-sep {
  width: 1px;
  height: 19px;
  margin-inline: 6px;
  background: var(--bd-line);
  flex: none;
}

.bd-scale {
  position: relative;
  gap: 4px;
  min-width: 64px;
  padding-inline: 6px;
  font-variant-numeric: tabular-nums;
}

.bd-scale svg {
  width: 14px;
  height: 14px;
}

.bd-scale select {
  position: absolute;
  inset: 0;
  width: 100%;
  opacity: 0;
  cursor: pointer;
}

/* Landing / Connecting / Error screen */
.bd-landing {
  flex: 1;
  overflow: auto;
  display: flex;
  padding: 24px 24px calc(32px + var(--bd-safe));
  background:
    radial-gradient(circle at center, var(--bd-canvas) 19%, transparent 93%),
    radial-gradient(circle, var(--bd-line) 0.8px, transparent 1px) center / 19px 19px;
}

.bd-welcome {
  margin: auto;
  width: min(100%, 360px);
  text-align: center;
  overflow-wrap: anywhere;
}

.bd-scene {
  width: 192px;
  height: 102px;
  fill: none;
  stroke: var(--bd-ink);
  stroke-width: 1.65;
  stroke-linejoin: round;
  stroke-linecap: round;
}

.bd-sc-paper { fill: var(--bd-panel); }
.bd-sc-base { stroke: var(--bd-edge); }
.bd-sc-shadow { fill: var(--bd-edge); stroke: none; }
.bd-sc-tint { fill: var(--bd-accent-soft); stroke-width: 1.2; }
.bd-sc-wave { fill: var(--bd-accent); opacity: 0.28; stroke: none; }
.bd-sc-spark { stroke: var(--bd-accent); stroke-width: 2; }
.bd-sc-tip { fill: var(--bd-accent); stroke: var(--bd-panel); }

.bd-welcome h1 {
  font-size: var(--ob-size-title);
  font-weight: 600;
  margin: 16px 0 6px;
  letter-spacing: 0.01em;
}

.bd-caption {
  margin: 0 0 22px;
  color: var(--bd-muted);
  font-size: var(--ob-size-control);
  line-height: 1.65;
}

.bd-actions {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.bd-legacy-note {
  margin: 14px 0 0;
  font-size: var(--ob-size-caption);
  color: var(--bd-muted);
  line-height: 1.6;
}

/* Active desktop viewport */
.bd-session {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.bd-stage {
  position: relative;
  flex: 1;
  overflow: hidden;
  background: var(--bd-stage);
  outline: none;
  user-select: none;
  touch-action: none;
  -webkit-touch-callout: none;
}

.bd-surface {
  position: absolute;
  top: 0;
  left: 0;
  overflow: hidden;
  isolation: isolate;
}

.bd-canvas {
  display: block;
  width: 100%;
  height: 100%;
}

:deep(.bd-live-picture) {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  display: block;
}

.bd-cursor[hidden] {
  display: none;
}

.bd-cursor {
  position: absolute;
  transform-origin: 2px 2px;
  width: 23px;
  height: 23px;
  margin: -2px 0 0 -2px;
  fill: #ffffff;
  stroke: #13151a;
  stroke-width: 1.5;
  stroke-linejoin: round;
  filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.35));
  pointer-events: none;
}

.bd-ime,
.bd-composition {
  position: absolute;
  pointer-events: none;
  font-size: 16px;
}

.bd-ime {
  width: 2px;
  height: 20px;
  border: 0;
  padding: 0;
  opacity: 0.001;
  resize: none;
}

.bd-composition {
  max-width: 180px;
  background: var(--bd-panel);
  border-bottom: 2px solid var(--bd-accent);
  padding: 2px 5px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.bd-portrait-tip {
  position: absolute;
  left: 0;
  right: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  color: #bcc2c7;
  font-size: var(--ob-size-caption);
  pointer-events: none;
}

.bd-portrait-btn {
  border: 1px solid var(--bd-edge);
  background: var(--bd-panel);
  padding: 0 15px;
  min-height: 38px;
  pointer-events: auto;
  color: var(--bd-ink);
  border-radius: 20px;
  gap: 7px;
  box-shadow: var(--bd-shadow);
}

.bd-portrait-btn svg {
  width: 16px;
  height: 16px;
}

.bd-waiting,
.bd-notice {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  max-width: min(90%, 460px);
  width: max-content;
  text-align: center;
  overflow-wrap: anywhere;
  border-radius: 9px;
  background: var(--bd-panel);
  padding: 9px 16px;
  box-shadow: var(--bd-shadow);
  font-size: var(--ob-size-control);
  pointer-events: none;
}

.bd-waiting {
  top: 46%;
}

.bd-notice {
  background: var(--bd-ink);
  color: var(--bd-panel);
  top: calc(env(safe-area-inset-top) + 64px);
  z-index: 40;
}

.bd-touchbar,
.bd-modifiers {
  display: none;
}

.bd-footer {
  min-height: 32px;
  color: var(--bd-muted);
  border-top: 1px solid var(--bd-line);
  padding-bottom: var(--bd-safe);
  gap: 4px;
  font-variant-numeric: tabular-nums;
}

.bd-footer .bd-btn {
  gap: 9px;
  min-height: 30px;
  font-size: var(--ob-size-caption);
  padding: 0 6px;
  font-weight: 400;
}

.bd-footer svg {
  max-width: 15px;
  max-height: 15px;
}

.bd-signal-icon {
  color: var(--bd-accent);
  stroke-width: 2.5;
}

.bd-chevron-up {
  transform: rotate(180deg);
}

.bd-resolution {
  margin-left: auto;
}

.bd-phone-zoom {
  display: none;
}

.bd-reveal {
  position: absolute;
  left: 50%;
  top: env(safe-area-inset-top);
  transform: translateX(-50%);
  border-radius: 0 0 9px 9px;
  background: var(--bd-panel);
  opacity: 0.72;
  min-height: 24px;
  width: 52px;
  box-shadow: var(--bd-shadow);
}

.bd-root.is-immersive :is(.bd-header, .bd-footer, .bd-touchbar, .bd-modifiers) {
  display: none;
}

/* Keep both toolbar states out of the stage layout, including during rotation. */
.bd-root.is-landscape .bd-stage {
  padding-inline: max(calc(34px + env(safe-area-inset-left)), env(safe-area-inset-right));
}

.bd-root.is-landscape :is(.bd-header, .bd-touchbar, .bd-footer) {
  position: absolute;
  inset-inline: 0;
  z-index: 3;
  background: var(--bd-floating-panel);
  backdrop-filter: blur(12px);
}

.bd-root.is-landscape:not(.tools-open) :is(.bd-header, .bd-touchbar, .bd-footer) {
  display: none;
}

.bd-root.is-landscape .bd-header {
  top: 0;
  box-shadow: 0 2px 8px rgb(0 0 0 / 12%);
}

.bd-root.is-landscape .bd-touchbar {
  bottom: calc(37px + var(--bd-safe));
  box-shadow: 0 -2px 8px rgb(0 0 0 / 12%);
}

.bd-root.is-landscape .bd-footer {
  bottom: 0;
}

.bd-tools-outside {
  position: absolute;
  inset: 0;
  z-index: 2;
  touch-action: none;
}

.bd-btn.bd-landscape-handle {
  position: absolute;
  left: env(safe-area-inset-left);
  top: 50%;
  transform: translateY(-50%);
  z-index: 4;
  width: 34px;
  min-height: 50px;
  padding: 0 8px 0 0;
  background: transparent;
  color: #eef1f4;
}

.bd-landscape-handle svg {
  width: 26px;
  height: 42px;
  padding: 10px 3px;
  border: 1px solid rgb(255 255 255 / 20%);
  border-left: 0;
  border-radius: 0 12px 12px 0;
  background: rgb(65 70 75 / 78%);
}

.bd-landscape-handle path {
  transform-origin: center;
  transform: rotate(-90deg);
}

.bd-landscape-handle[aria-expanded="true"] path {
  transform: rotate(90deg);
}

/* Sheet dialog */
.bd-sheet {
  margin: 0;
  position: fixed;
  left: clamp(12px, var(--bd-anchor, 12px), 100vw - 364px);
  top: calc(var(--bd-top, 0px) + 55px + env(safe-area-inset-top));
  color: var(--bd-ink);
  background: var(--bd-panel);
  border: 1px solid var(--bd-line);
  width: 352px;
  max-width: 100%;
  max-height: calc(var(--bd-vh, 100dvh) - 72px);
  padding: 0;
  border-radius: 13px;
  box-shadow: var(--bd-shadow);
  overflow: hidden;
}

.bd-sheet[open] {
  display: flex;
  flex-direction: column;
}

.bd-sheet.is-bottom {
  top: auto;
  bottom: 40px;
}

.bd-sheet::backdrop {
  background: rgba(17, 23, 25, 0.14);
}

.bd-sheet-handle {
  padding: 10px 12px 7px 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  user-select: none;
}

.bd-sheet-handle h2 {
  font-weight: 600;
  font-size: var(--ob-size-nav);
  margin: 0;
}

.bd-sheet-panels {
  padding: 2px 18px 16px;
  overflow: auto;
  overscroll-behavior: contain;
  font-size: var(--ob-size-control);
}

.bd-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 44px;
}

.bd-row > select,
.bd-row-zoom {
  width: 186px;
  background: var(--bd-well);
  color: inherit;
  border-radius: 7px;
  padding: 0 7px;
  min-height: 34px;
  border: 0;
  font: inherit;
}

.bd-row-zoom {
  padding: 0;
}

.bd-row-zoom .bd-scale {
  flex: 1;
}

.bd-row .bd-segment .bd-btn {
  width: 42px;
  padding: 0;
}

.bd-switch {
  position: relative;
  width: 40px;
  min-height: 24px;
  padding: 0;
}

.bd-switch::before,
.bd-switch::after {
  content: '';
  position: absolute;
  border-radius: 24px;
  transition: 0.18s;
}

.bd-switch::before {
  width: 100%;
  height: 24px;
  background: var(--bd-edge);
}

.bd-switch::after {
  width: 18px;
  height: 18px;
  left: 3px;
  background: #ffffff;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18);
}

.bd-switch[aria-pressed="true"]::before {
  background: var(--bd-accent);
}

.bd-switch[aria-pressed="true"]::after {
  transform: translateX(16px);
}

.bd-switch:hover,
.bd-switch[aria-pressed="true"] {
  background: transparent;
}

.bd-hr {
  border: 0;
  border-top: 1px solid var(--bd-line);
  margin: 8px 0;
}

.bd-action {
  margin-left: -7px;
}

.bd-hint {
  font-size: var(--ob-size-caption);
  line-height: 1.6;
  margin: 8px 0 0;
  color: var(--bd-muted);
  overflow-wrap: anywhere;
}

.bd-device-name {
  display: block;
  font-size: 14px;
  font-weight: 600;
  margin-bottom: 10px;
  overflow-wrap: anywhere;
}

.bd-dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 8px 16px;
  margin: 0;
}

.bd-dl dt {
  color: var(--bd-muted);
}

.bd-dl dd {
  margin: 0;
  text-align: right;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}

.bd-pair,
.bd-keygrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin: 10px 0;
}

.bd-keygrid {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.bd-pair .bd-btn,
.bd-keygrid .bd-btn {
  background: var(--bd-well);
  min-height: 38px;
}

.bd-pair .bd-btn:not(:disabled):hover,
.bd-keygrid .bd-btn:not(:disabled):hover {
  background: var(--bd-line);
}

.bd-shortcut-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  margin-bottom: 8px;
  border-radius: 8px;
  background: var(--bd-well);
  font-size: var(--ob-size-caption);
  color: var(--bd-muted);
}

.bd-link-btn {
  min-height: 26px;
  padding: 0 8px;
  font-size: var(--ob-size-caption);
  color: var(--bd-accent);
}

.bd-shortcut-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.bd-shortcut-item {
  width: 100%;
  justify-content: space-between;
  padding-inline: 6px;
  min-height: 36px;
}

.bd-shortcut-item kbd {
  color: var(--bd-muted);
  font: 12px var(--bd-mono);
}

.bd-buffer {
  margin-top: 10px;
  width: 100%;
  padding: 10px;
  resize: vertical;
  max-height: 35vh;
  display: block;
  border: 1px solid var(--bd-edge);
  border-radius: 8px;
  background: var(--bd-panel);
  color: inherit;
  font-size: 16px;
}

.bd-clip-status {
  min-height: 20px;
  margin-top: 7px;
  font-size: var(--ob-size-caption);
  color: var(--bd-muted);
  text-align: center;
}

/* Responsive desktop narrow */
@media (max-width: 1000px) {
  .bd-tools .bd-btn span {
    display: none;
  }
  .bd-toolbar {
    gap: 4px;
  }
  .bd-brand {
    margin-left: 0;
  }
  .bd-peer {
    padding: 0 6px;
  }
}

@media (max-width: 850px) {
  .bd-brand.is-active-session span {
    display: none;
  }
}

/* Mobile / touch layout (390px target) */
@media (max-width: 760px), (pointer: coarse) {
  .bd-header,
  .bd-footer,
  .bd-touchbar,
  .bd-modifiers {
    padding-inline: max(7px, env(safe-area-inset-left)) max(7px, env(safe-area-inset-right));
  }
  .bd-header {
    padding-block: calc(4px + env(safe-area-inset-top)) 4px;
  }
  .bd-brand.is-active-session {
    display: none;
  }
  .bd-icon,
  .bd-tools .bd-btn,
  .bd-peer {
    min-height: 40px;
    padding: 0;
  }
  .bd-icon,
  .bd-tools .bd-btn {
    width: 38px;
  }
  .bd-tools {
    gap: 0;
  }
  .bd-tools .bd-wide,
  .bd-tools .bd-sep,
  .bd-tools .bd-btn span {
    display: none;
  }
  .bd-segment .bd-btn {
    min-height: 32px;
    padding: 0 10px;
  }
  .bd-toolbar {
    gap: 4px;
  }
  .bd-peer {
    flex: 1;
    max-width: none;
    justify-content: flex-start;
    gap: 6px;
  }
  .bd-touchbar,
  .bd-modifiers {
    display: flex;
    justify-content: space-evenly;
    border-top: 1px solid var(--bd-line);
    padding-block: 4px;
    gap: 2px;
  }
  .bd-touchbar .bd-btn {
    flex: 1;
    flex-direction: column;
    gap: 3px;
    font-size: var(--ob-size-caption);
    min-height: 48px;
    padding: 0;
  }
  .bd-modifiers .bd-btn {
    padding: 0;
    flex: 1;
    min-height: 36px;
    font-size: var(--ob-size-control);
  }
  .bd-footer {
    gap: 0;
  }
  .bd-footer .bd-btn {
    min-height: 36px;
    gap: 6px;
    font-size: var(--ob-size-caption);
  }
  .bd-metrics {
    padding-inline: 4px;
  }
  .bd-resolution {
    display: none;
  }
  .bd-phone-zoom {
    display: flex;
    margin-left: auto;
  }
  .bd-phone-zoom .bd-icon {
    width: 34px;
  }
  .bd-row > .bd-monitor {
    width: min(268px, calc(100% - 68px));
  }
  .bd-desk-theme {
    display: none;
  }
  .bd-sheet,
  .bd-sheet.is-bottom {
    left: 0;
    right: 0;
    top: auto;
    bottom: 0;
    width: 100%;
    max-height: calc(var(--bd-vh, 100dvh) - 10px);
    border-radius: 16px 16px 0 0;
    border-bottom: 0;
    transform: translateY(var(--bd-offset, 0px));
    transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .bd-sheet.is-drag {
    transition: none;
  }
  .bd-sheet-handle {
    padding-top: 18px;
    touch-action: none;
  }
  .bd-sheet-handle::before {
    content: '';
    position: absolute;
    top: 7px;
    left: 50%;
    transform: translateX(-50%);
    width: 36px;
    height: 4px;
    border-radius: 2px;
    background: var(--bd-edge);
  }
}

@media (max-width: 360px) {
  .bd-segment .bd-btn {
    padding-inline: 7px;
  }
  .bd-toolbar {
    gap: 2px;
  }
}

.bd-session-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 7px max(12px, env(safe-area-inset-left)) 7px max(12px, env(safe-area-inset-right));
  background: var(--bd-well);
  border-bottom: 1px solid var(--bd-line);
  font-size: var(--ob-size-caption);
  flex: none;
}

.bd-session-info {
  color: var(--bd-ink);
  font-weight: 500;
  min-width: 0;
}

.bd-session-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.bd-session-btn {
  min-height: 28px;
  padding: 0 10px;
  font-size: var(--ob-size-caption);
  border: 1px solid var(--bd-edge);
  background: var(--bd-panel);
  color: var(--bd-ink);
}

.bd-session-btn.is-warn {
  border-color: var(--bd-danger);
  color: var(--bd-danger);
}

.bd-sas-btn {
  border: 1px solid var(--bd-edge);
  background: var(--bd-well);
}

.bd-confirm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(15, 23, 21, 0.45);
}

.bd-confirm-card {
  width: min(400px, 100%);
  padding: 18px 20px;
  border-radius: 12px;
  background: var(--bd-panel);
  border: 1px solid var(--bd-line);
  box-shadow: var(--bd-shadow);
}

.bd-confirm-card h3 {
  margin: 0 0 8px;
  font-size: var(--ob-size-nav);
  font-weight: 600;
  color: var(--bd-ink);
}

.bd-confirm-card p {
  margin: 0 0 16px;
  font-size: var(--ob-size-control);
  line-height: 1.55;
  color: var(--bd-muted);
}

.bd-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.bd-confirm-ok {
  border: 1px solid var(--bd-danger);
}
</style>
