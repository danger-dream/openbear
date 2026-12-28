<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ArrowUp, Ellipsis, FilePlus, FolderPlus, RefreshCw, ShieldCheck, Upload } from '@lucide/vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Document, Folder, Link } from '@element-plus/icons-vue';
import { Api } from '../api.js';
import { userStorage } from '../sessionBoundary.js';
import { ok } from '../instances/instanceHelpers.js';
import FloatingPanel from '../references/FloatingPanel.vue';
import FileViewer from './FileViewer.vue';
import { archiveBase, kind, modeBits, modeFrom } from './fileKinds.js';
import { pathsFor } from './filePaths.js';
import { bytes, dateTime, errorText, noAutofill, safeError } from './serverHelpers.js';

const props = defineProps({serverId: {type: String, required: true}, start: {type: String, default: ''}, platform: {type: String, default: 'linux'},
  phone: Boolean, rememberDirectory: Boolean});
const emit = defineEmits(['access-guide']);
const P = computed(() => pathsFor(props.platform));
const home = () => props.start || P.value.start;
const path = ref(home()), draft = ref(P.value.show(home())), entries = ref([]), truncated = ref(false);
const denied = ref(''), openingGuide = ref(false), guideMessage = ref('');
const directoryKey = computed(() => props.rememberDirectory && !props.start
  ? `openbear.desktop.files.${props.platform}.${props.serverId}` : '');
function lastDirectory() {
  if (!directoryKey.value) return '';
  try {
    const saved = userStorage(localStorage).getItem(directoryKey.value);
    if (saved && (saved === '/' || P.value.absolute(saved)) && !saved.includes('\0')) return saved;
  } catch { /* Storage can be unavailable in a private browser. */ }
  return '';
}
function rememberDirectory(value) {
  if (!directoryKey.value) return;
  try { userStorage(localStorage).setItem(directoryKey.value, value); } catch { /* Best effort. */ }
}
const loading = ref(false), error = ref(''), hidden = ref(false), dragging = ref(false), uploads = ref([]);
const picker = ref(null), selected = ref([]), busy = ref('');
const menu = reactive({open: false, anchor: null, targets: [], from: null});
const floating = ref(null), menuBox = ref(null);
const viewing = ref(null);
const chmod = reactive({open: false, targets: [], bits: [], octal: '', special: 0, recursive: false});
const pack = reactive({open: false, targets: [], name: '', format: 'tar.gz'});
let alive = true, navigation = 0;

const shown = computed(() => entries.value.filter(e => hidden.value || !e.name.startsWith('.')));
const crumbs = computed(() => P.value.crumbs(path.value));
// Windows has ACLs, not mode bits; and the drive list itself holds no files.
const modes = computed(() => !P.value.windows);
const drives = computed(() => P.value.windows && path.value === '/');
const picked = computed(() => shown.value.filter(e => selected.value.includes(e.name)));
const allPicked = computed(() => shown.value.length > 0 && picked.value.length === shown.value.length);
const join = (dir, name) => P.value.join(dir, name);
const full = entry => entry.location?.path || join(path.value, entry.name);
const place = entry => entry?.location || {server: props.serverId, dir: path.value, platform: props.platform};

async function go(target = draft.value, restoring = false) {
  const next = P.value.normalize(target), mine = ++navigation, server = props.serverId, platform = props.platform;
  loading.value = true; error.value = ''; denied.value = ''; guideMessage.value = ''; openingGuide.value = false;
  try {
    const data = ok(await Api.serverFiles(server, next));
    if (!alive || mine !== navigation || props.serverId !== server || props.platform !== platform) return;
    if (data.path !== path.value) selected.value = [];
    path.value = data.path;
    draft.value = P.value.show(data.path);
    entries.value = data.entries.map(entry => ({...entry, location: {server, dir: data.path, path: pathsFor(platform).join(data.path, entry.name), platform}}));
    truncated.value = data.truncated;
    rememberDirectory(data.path);
    selected.value = selected.value.filter(n => data.entries.some(e => e.name === n));
    return {navigation: mine, server, path: data.path, entries: entries.value};
  } catch (e) {
    if (!alive || mine !== navigation || props.serverId !== server || props.platform !== platform) return;
    const code = e?.response?.data?.error;
    const macDenied = platform === 'darwin' && code === 'permission_denied';
    if (restoring && next !== home() && ['not_found', 'not_a_directory', 'permission_denied', 'invalid_params'].includes(code)) {
      const fallback = await go(home());
      if (macDenied && alive && fallback?.navigation === navigation) denied.value = next;
      return fallback;
    }
    if (macDenied) denied.value = next;
    else error.value = safeError(e);
    draft.value = P.value.show(path.value);
  } finally { if (alive && mine === navigation) loading.value = false; }
}
async function openGuide() {
  if (!denied.value || openingGuide.value || props.platform !== 'darwin') return;
  const mine = navigation, server = props.serverId;
  openingGuide.value = true;
  guideMessage.value = '';
  try {
    const result = ok(await Api.serverFileAccessGuide(server));
    if (!alive || navigation !== mine || server !== props.serverId) return;
    if (!result.opened) throw new Error('guide_not_opened');
    guideMessage.value = '已在远端 Mac 上打开。完成授权后，请重试。';
    emit('access-guide', denied.value);
  } catch (e) {
    if (!alive || navigation !== mine || server !== props.serverId) return;
    const code = e?.response?.data?.error;
    guideMessage.value = ({
      desktop_session_locked: '远端 Mac 已锁屏，请解锁后再试。',
      desktop_no_active_session: '请先在远端 Mac 登录桌面。',
      desktop_session_changed: '远端登录用户已更换，请重新打开文件面板。',
      node_update_required: '请先在服务器页更新这台 Mac 的节点，再打开授权引导。',
      file_access_guide_failed: '未能打开系统设置和访达，请重试。',
      desktop_permission_denied: '无法访问远端 Mac 的桌面，请检查登录状态。',
      desktop_busy: '远端桌面正在处理其他操作，请稍后重试。',
    })[code] || (e?.response?.status === 404 ? '当前主控暂不支持打开授权引导。' : safeError(e));
  } finally { if (alive && navigation === mine) openingGuide.value = false; }
}
function retryAccess(target = denied.value) { if (target) void go(target); }
defineExpose({retryAccess});
function up() { if (path.value !== '/') go(P.value.parent(path.value)); }
// Folders open, text and images open in the viewer; anything else shows its menu.
function choose(entry, event) {
  const k = kind(entry);
  if (k === 'dir') go(full(entry));
  else if (k === 'text' || k === 'image') view(entry);
  else openMenu(event, entry);
}
function view(entry, asText = false) {
  const context = place(entry);
  viewing.value = {entry, path: full(entry), server: context.server, where: pathsFor(context.platform).show(context.dir) || '此电脑', asText};
}
function refreshViewed() {
  const context = viewing.value && place(viewing.value.entry);
  if (context && alive && !loading.value && props.serverId === context.server && path.value === context.dir) void go(path.value);
}
function toggle(entry) {
  selected.value = selected.value.includes(entry.name) ? selected.value.filter(n => n !== entry.name) : [...selected.value, entry.name];
}
function toggleAll() { selected.value = allPicked.value ? [] : shown.value.map(e => e.name); }
function download(entry) {
  const a = document.createElement('a');
  a.href = Api.serverFileDownloadUrl(place(entry).server, full(entry));
  a.download = entry.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// One menu for right-click, the row's ⋯ button and the empty area. A row
// inside a multiple selection acts on the whole selection.
// Inputs keep the browser's own menu for copy and paste.
function background(event) { if (!event.target.closest('input, textarea')) openMenu(event, null); }
function openMenu(event, entry) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  if (busy.value) return;
  menu.context = place(entry);
  menu.targets = entry ? (picked.value.length > 1 && selected.value.includes(entry.name) ? picked.value : [entry]) : [];
  menu.anchor = event?.type === 'contextmenu' ? new DOMRect(event.clientX, event.clientY, 0, 0) : event?.currentTarget || null;
  menu.from = event?.currentTarget instanceof HTMLElement ? event.currentTarget : document.activeElement;
  menu.open = Boolean(menu.anchor);
  if (menu.open) void focusMenu();
}
// Focus moves into the menu, so Escape closes only the menu, not a sheet around it.
async function focusMenu() {
  await nextTick();
  await floating.value?.position();
  await nextTick();
  menuBox.value?.querySelector('.fb-menu-item')?.focus({preventScroll: true});
}
function closeMenu(refocus = false) { menu.open = false; if (refocus) menu.from?.focus?.({preventScroll: true}); }
function menuKey(event) {
  const items = [...(menuBox.value?.querySelectorAll('.fb-menu-item') || [])], at = items.indexOf(document.activeElement);
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); }
  else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  }
}
const actions = computed(() => {
  const t = menu.targets;
  if (drives.value) return t.length === 1 ? [['open', '打开'], ['copy', '复制路径']] : [['refresh', '刷新']];
  if (!t.length) return [['mkdir', '新建文件夹'], ['touch', '新建文件'], ['upload', '上传文件'], ['refresh', '刷新']];
  if (t.length > 1) return [['compress', `压缩 ${t.length} 项`], modes.value && ['chmod', '修改权限'], ['delete', `删除 ${t.length} 项`, 'danger']].filter(Boolean);
  const k = kind(t[0]);
  return [
    k === 'dir' && ['open', '打开'], k === 'link' && ['open', '打开'],
    k === 'text' && ['edit', '编辑'], k === 'image' && ['view', '查看'], k === 'other' && t[0].size <= 2 * 1024 * 1024 && ['text', '以文本打开'],
    k === 'archive' && ['extract', '解压…'],
    k !== 'dir' && ['download', '下载'],
    ['rename', '重命名…'], modes.value && ['chmod', '修改权限…'], ['compress', '压缩…'], ['copy', '复制路径'],
    ['delete', '删除', 'danger'],
  ].filter(Boolean);
});
async function act(key) {
  const targets = menu.targets, one = targets[0], context = menu.context;
  closeMenu();
  if (key === 'open') go(full(one));
  else if (key === 'edit' || key === 'view') view(one);
  else if (key === 'text') view(one, true);
  else if (key === 'download') download(one);
  else if (key === 'copy') copy(P.value.show(full(one)));
  else if (key === 'upload') picker.value.click();
  else if (key === 'refresh') go(path.value);
  else if (key === 'mkdir' || key === 'touch') create(key, context);
  else if (key === 'rename') rename(one);
  else if (key === 'delete') remove(targets);
  else if (key === 'chmod') openChmod(targets);
  else if (key === 'compress') openPack(targets);
  else if (key === 'extract') extract(one);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); ElMessage.success('已复制路径'); }
  catch { ElMessage.warning('浏览器不允许复制'); }
}

// Every change runs on the server as a background job; long ones are polled.
async function run(op, data, label, context = place()) {
  busy.value = label;
  try {
    let job = ok(await Api.serverFileOp(context.server, {op, ...data})).job, wait = 250;
    while (job.state === 'running' && alive) {
      await new Promise(resolve => setTimeout(resolve, wait));
      wait = Math.min(1500, wait * 1.6);
      job = ok(await Api.serverFileOpJob(context.server, job.id)).job;
    }
    if (job.state === 'failed') { ElMessage.error(errorText(job.error) + (job.detail ? `（${job.detail}）` : '')); return false; }
    return true;
  } catch (e) { ElMessage.error(safeError(e)); return false; }
  finally { busy.value = ''; if (op !== 'touch' && alive && !loading.value && props.serverId === context.server && path.value === context.dir) void go(path.value); }
}
async function ask(title, label, value = '', platform = props.platform) {
  const valid = pathsFor(platform).validName;
  try {
    const {value: answer} = await ElMessageBox.prompt(label, title, {inputValue: value, inputValidator: valid, confirmButtonText: '确定', cancelButtonText: '取消',
      customClass: 'fb-prompt'});
    return answer.trim();
  } catch { return null; }
}
async function create(kindOf, context = place()) {
  const name = await ask(kindOf === 'mkdir' ? '新建文件夹' : '新建文件', `在 ${pathsFor(context.platform).show(context.dir) || '此电脑'} 中创建`, '', context.platform);
  if (!name || !await run(kindOf, {path: context.dir, name}, '正在创建…', context) || kindOf !== 'touch') return;
  if (props.serverId !== context.server || path.value !== context.dir || loading.value) return;
  const refreshed = await go(context.dir);
  if (!refreshed || !alive || refreshed.navigation !== navigation || props.serverId !== context.server
      || refreshed.server !== context.server || path.value !== context.dir || refreshed.path !== context.dir) return;
  const made = refreshed.entries.find(e => e.name === name);
  if (made) view(made);
}
async function rename(entry) {
  const context = place(entry), target = full(entry);
  const name = await ask('重命名', `「${entry.name}」的新名称`, entry.name, context.platform);
  if (name && name !== entry.name) await run('rename', {path: target, name}, '正在重命名…', context);
}
async function remove(targets) {
  const context = place(targets[0]), paths = targets.map(full);
  const list = targets.slice(0, 5).map(e => `「${e.name}」`).join('、') + (targets.length > 5 ? ` 等 ${targets.length} 项` : '');
  const folders = targets.some(e => e.dir);
  try {
    await ElMessageBox.confirm(`删除 ${list}？${folders ? '文件夹里的内容会一起删除。' : ''}删除后无法恢复。`, '删除', {confirmButtonText: '删除', cancelButtonText: '取消',
      type: 'warning', confirmButtonClass: 'el-button--danger'});
  } catch { return; }
  if (await run('delete', {paths}, '正在删除…', context) && props.serverId === context.server && path.value === context.dir) selected.value = [];
}
function openChmod(targets) {
  const mode = targets.length === 1 ? targets[0].mode : '0644';
  // setuid, setgid and sticky bits have no checkbox; keep them as they were.
  const special = (parseInt(mode || '0', 8) >> 9) & 7;
  Object.assign(chmod, {open: true, targets: [...targets], context: place(targets[0]), paths: targets.map(full), bits: modeBits(mode), octal: modeFrom(modeBits(mode), special), special, recursive: false});
}
function syncOctal() { chmod.octal = modeFrom(chmod.bits, chmod.special); }
function syncBits() {
  if (!/^[0-7]{3,4}$/.test(chmod.octal)) return;
  chmod.bits = modeBits(chmod.octal.slice(-3));
  chmod.special = chmod.octal.length === 4 ? Number(chmod.octal[0]) : 0;
}
async function applyChmod() {
  if (!/^[0-7]{3,4}$/.test(chmod.octal)) { ElMessage.error(errorText('invalid_file_mode')); return; }
  chmod.open = false;
  await run('chmod', {paths: chmod.paths, mode: chmod.octal, recursive: chmod.recursive}, '正在修改权限…', chmod.context);
}
function openPack(targets) {
  const context = place(targets[0]), paths = pathsFor(context.platform);
  const base = targets.length === 1 ? targets[0].name : (paths.leaf(context.dir) || 'archive');
  Object.assign(pack, {open: true, targets: [...targets], context, paths: targets.map(full), where: paths.show(context.dir) || '此电脑', name: base, format: paths.windows ? 'zip' : 'tar.gz'});
}
async function applyPack() {
  const name = pack.name.trim();
  if (pathsFor(pack.context.platform).validName(name) !== true) { ElMessage.error(errorText('invalid_file_name')); return; }
  pack.open = false;
  const context = pack.context;
  if (await run('compress', {paths: pack.paths, name, format: pack.format}, '正在压缩…', context) && props.serverId === context.server && path.value === context.dir) selected.value = [];
}
async function extract(entry) {
  const context = place(entry), target = full(entry), paths = pathsFor(context.platform);
  try {
    const {value} = await ElMessageBox.prompt(`「${entry.name}」解压到（不存在会自动创建，同名文件会被覆盖）`, '解压', {
      inputValue: paths.show(paths.join(context.dir, archiveBase(entry.name))), confirmButtonText: '解压', cancelButtonText: '取消', customClass: 'fb-prompt',
      inputValidator: v => (v && paths.absolute(v)) || (paths.windows ? '请填写带盘符的完整路径，例如 D:\\backup' : '请填写以 / 开头的完整路径')});
    await run('extract', {path: target, dest: paths.normalize(value)}, '正在解压…', context);
  } catch { /* cancelled */ }
}

const UPLOAD_LIMIT = 4 * 1024 ** 3;
// dir and server are where the files were chosen: browsing on during the upload does not move the rest.
async function send(file, dir, server, overwrite = false, platform = props.platform) {
  const target = pathsFor(platform).join(dir, file.name);
  const task = reactive({name: file.name, size: file.size, done: 0, state: 'running', error: ''});
  uploads.value = [task, ...uploads.value.filter(u => u.state === 'running')].slice(0, 6);
  // The controller refuses larger uploads from Content-Length before any data is sent.
  if (file.size > UPLOAD_LIMIT) { task.state = 'failed'; task.error = errorText('body_too_large'); return; }
  try {
    await Api.uploadServerFile(server, target, file, {overwrite, onProgress: e => { task.done = e.loaded; }});
    task.state = 'done';
  } catch (e) {
    if (e?.response?.data?.error === 'file_exists' && !overwrite) {
      uploads.value = uploads.value.filter(u => u !== task);
      try { await ElMessageBox.confirm(`「${file.name}」已存在，要覆盖吗？`, '覆盖文件', {confirmButtonText: '覆盖', cancelButtonText: '取消', type: 'warning'}); }
      catch { return; }
      return send(file, dir, server, true, platform);
    }
    task.state = 'failed'; task.error = safeError(e);
  }
  if (alive && !loading.value && props.serverId === server && path.value === dir) void go(path.value);
}
async function upload(files) {
  const dir = path.value, server = props.serverId, platform = props.platform;
  for (const file of files) await send(file, dir, server, false, platform);
}
function chosen(event) { upload([...event.target.files]); event.target.value = ''; }
function dropped(event) { dragging.value = false; if (event.dataTransfer?.files?.length) upload([...event.dataTransfer.files]); }
const icon = entry => entry.dir ? Folder : entry.type === 'link' ? Link : Document;
function startBrowsing() {
  const saved = lastDirectory();
  path.value = home(); draft.value = P.value.show(saved || home());
  void go(saved || home(), Boolean(saved));
}
watch(() => [props.serverId, props.platform], () => {
  selected.value = []; entries.value = []; closeMenu(); startBrowsing();
});
onMounted(startBrowsing);
onBeforeUnmount(() => { alive = false; });
</script>
<template>
  <div class="fb" :class="{'is-dragging': dragging}" @dragover.prevent="dragging = true" @dragleave.self="dragging = false" @drop.prevent="dropped"
    @contextmenu="background">
    <div class="fb-bar">
      <button type="button" class="ix-icon-button" title="上一级" aria-label="上一级" :disabled="path === '/'" @click="up"><ArrowUp class="ob-action-icon" aria-hidden="true" /></button>
      <input v-bind="noAutofill" v-model="draft" class="mono fb-path" aria-label="路径" spellcheck="false" :placeholder="P.windows ? '此电脑' : '/'" @keydown.enter="go()" />
      <button type="button" class="ix-icon-button" title="刷新" aria-label="刷新" @click="go(path)"><RefreshCw class="ob-action-icon" aria-hidden="true" /></button>
      <button type="button" class="ix-icon-button" title="新建文件夹" aria-label="新建文件夹" :disabled="Boolean(busy) || drives" @click="create('mkdir')"><FolderPlus class="ob-action-icon" aria-hidden="true" /></button>
      <button type="button" class="ix-icon-button" title="新建文件" aria-label="新建文件" :disabled="Boolean(busy) || drives" @click="create('touch')"><FilePlus class="ob-action-icon" aria-hidden="true" /></button>
      <button type="button" class="ix-icon-button" title="上传文件" aria-label="上传文件" :disabled="drives" @click="picker.click()"><Upload class="ob-action-icon" aria-hidden="true" /></button>
      <input ref="picker" type="file" multiple hidden @change="chosen" />
    </div>
    <nav class="fb-crumbs" aria-label="路径">
      <button v-for="c in crumbs" :key="c.path" type="button" @click="go(c.path)">{{ c.name }}</button>
      <span class="ob-grow" />
      <label class="fb-hidden"><input v-model="hidden" type="checkbox" />显示隐藏文件</label>
    </nav>
    <div v-if="picked.length" class="fb-selection" role="toolbar" aria-label="已选文件">
      <label class="fb-hidden"><input type="checkbox" :checked="allPicked" :indeterminate="!allPicked" aria-label="全选" @change="toggleAll" />已选 {{ picked.length }} 项</label>
      <span class="ob-grow" />
      <button type="button" class="ix-text-button" :disabled="Boolean(busy)" @click="openPack(picked)">压缩</button>
      <button v-if="modes" type="button" class="ix-text-button" :disabled="Boolean(busy)" @click="openChmod(picked)">权限</button>
      <button type="button" class="ix-text-button ob-danger" :disabled="Boolean(busy)" @click="remove(picked)">删除</button>
      <button type="button" class="ix-text-button" @click="selected = []">取消</button>
    </div>
    <p v-if="busy" class="fb-busy" role="status"><span class="fb-spinner" aria-hidden="true"></span>{{ busy }}</p>
    <ul v-if="uploads.length" class="fb-uploads" aria-label="上传">
      <li v-for="u in uploads" :key="u.name + u.size" :data-state="u.state">
        <span class="fb-upload-name">{{ u.name }}</span>
        <span>{{ u.state === 'failed' ? u.error : u.state === 'done' ? '已上传' : `${Math.round(u.done / Math.max(u.size, 1) * 100)}%` }}</span>
        <i class="sv-bar" :style="{'--v': (u.state === 'done' ? 100 : u.done / Math.max(u.size, 1) * 100) + '%'}" aria-hidden="true"></i>
      </li>
    </ul>
    <section v-if="denied" class="fb-access" aria-label="Mac 文件访问权限">
      <ShieldCheck class="ob-action-icon" aria-hidden="true" />
      <div>
        <strong role="alert">无法打开「{{ P.leaf(denied) || denied }}」</strong>
        <p>在远端 Mac 上，把访达选中的 <code>openbear-node</code> 拖入「完全磁盘访问权限」并开启。<template v-if="rememberDirectory">确认后点工具栏的「重试」。</template></p>
        <div class="fb-guide-actions">
          <button type="button" class="fb-open-guide" :disabled="openingGuide" @click="openGuide">{{ openingGuide ? '正在打开…' : '打开设置并定位节点' }}</button>
          <button type="button" :disabled="openingGuide" @click="retryAccess()"><RefreshCw class="ob-action-icon" aria-hidden="true"/>重试</button>
        </div>
        <p v-if="guideMessage" role="status">{{ guideMessage }}</p>
      </div>
    </section>
    <p v-if="error" role="alert" class="instance-error">{{ error }}</p>
    <p v-if="loading && !entries.length" class="instance-muted fb-note" role="status">正在读取…</p>
    <p v-else-if="!shown.length && !error && !denied" class="instance-muted fb-note">空目录{{ entries.length ? '（只有隐藏文件）' : '' }}</p>
    <ul class="fb-list" :aria-busy="loading">
      <li v-for="e in shown" :key="e.name" class="fb-item" :class="{'is-picked': selected.includes(e.name)}" @contextmenu.stop="openMenu($event, e)">
        <input type="checkbox" class="fb-check" :checked="selected.includes(e.name)" :aria-label="`选择 ${e.name}`" @change="toggle(e)" />
        <button type="button" class="fb-row" :class="{'is-dot': e.name.startsWith('.')}" :disabled="e.type === 'other'"
          :title="e.target ? `${e.name} → ${e.target}` : e.name" @click="choose(e, $event)">
          <el-icon class="fb-icon" :data-kind="e.dir ? 'dir' : e.type"><component :is="icon(e)" /></el-icon>
          <span class="fb-name">{{ e.name }}</span>
          <span class="fb-size">{{ e.dir ? '' : bytes(e.size) }}</span>
          <span class="fb-mode mono">{{ modes ? e.mode : '' }}</span>
          <time class="fb-time">{{ dateTime(e.mtime * 1000) }}</time>
        </button>
        <button type="button" class="fb-more" :aria-label="`${e.name} 的操作`" title="更多操作" @click="openMenu($event, e)"><Ellipsis class="ob-action-icon" aria-hidden="true" /></button>
      </li>
    </ul>
    <p v-if="truncated" class="instance-muted fb-note">目录内容太多，只显示了前 5000 项。</p>
    <p class="instance-muted fb-note fb-tip">点击文件夹进入，点击文本或图片直接打开；{{ phone ? '点 ⋯' : '右键或点 ⋯' }} 查看更多操作；把文件拖到这里上传。</p>

    <FloatingPanel ref="floating" :open="menu.open" :anchor="menu.anchor" placement="bottom-start" :width="200" label="文件操作" @close="closeMenu()">
      <div ref="menuBox" class="fb-menu" role="menu" @keydown="menuKey" :aria-label="menu.targets.length === 1 ? `${menu.targets[0].name} 的操作` : '文件操作'">
        <p v-if="menu.targets.length === 1" class="fb-menu-title" :title="menu.targets[0].name">{{ menu.targets[0].name }}</p>
        <button v-for="[key, label, tone] in actions" :key="key" type="button" role="menuitem" class="fb-menu-item" :data-tone="tone" @click="act(key)">{{ label }}</button>
      </div>
    </FloatingPanel>

    <el-dialog v-model="chmod.open" title="修改权限" width="380px" append-to-body class="admin-dialog instance-dialog instance-ui servers-ui fb-dialog">
      <p class="instance-muted fb-dialog-note">{{ chmod.targets.length === 1 ? chmod.targets[0].name : `${chmod.targets.length} 项` }}</p>
      <table class="fb-perm">
        <thead><tr><th></th><th>读</th><th>写</th><th>执行</th></tr></thead>
        <tbody>
          <tr v-for="(who, row) in ['所有者', '用户组', '其他人']" :key="who">
            <th scope="row">{{ who }}</th>
            <td v-for="col in 3" :key="col"><input v-model="chmod.bits[row * 3 + col - 1]" type="checkbox" :aria-label="`${who}${['读', '写', '执行'][col - 1]}`" @change="syncOctal" /></td>
          </tr>
        </tbody>
      </table>
      <label class="ob-field"><span>数字</span><input v-model="chmod.octal" v-bind="noAutofill" class="mono sv-day" maxlength="4" inputmode="numeric" aria-label="权限数字" @input="syncBits" /></label>
      <label v-if="chmod.targets.some(e => e.dir)" class="ob-check"><input v-model="chmod.recursive" type="checkbox" />同时应用到文件夹里的所有内容</label>
      <template #footer>
        <div class="instance-form-footer"><el-button @click="chmod.open = false">取消</el-button><el-button type="primary" @click="applyChmod">修改</el-button></div>
      </template>
    </el-dialog>
    <el-dialog v-model="pack.open" title="压缩" width="420px" append-to-body class="admin-dialog instance-dialog instance-ui servers-ui fb-dialog">
      <p class="instance-muted fb-dialog-note">{{ pack.targets.length === 1 ? pack.targets[0].name : `${pack.targets.length} 项` }} → {{ pack.where }}</p>
      <div class="ob-fields">
        <label class="ob-field"><span>文件名</span><input v-model="pack.name" v-bind="noAutofill" aria-label="压缩包名称" @keydown.enter="applyPack" /></label>
        <label class="ob-field"><span>格式</span>
          <select v-if="pack.context?.platform === 'windows'" v-model="pack.format" aria-label="压缩格式"><option value="zip">zip</option><option value="tar.gz">tar.gz</option></select>
          <select v-else v-model="pack.format" aria-label="压缩格式"><option value="tar.gz">tar.gz（通用）</option><option value="zip">zip（Windows 友好）</option><option value="tar.xz">tar.xz（更小，更慢）</option></select>
        </label>
      </div>
      <template #footer>
        <div class="instance-form-footer"><el-button @click="pack.open = false">取消</el-button><el-button type="primary" @click="applyPack">压缩</el-button></div>
      </template>
    </el-dialog>
    <FileViewer v-if="viewing" :key="viewing.server + ':' + viewing.path" :server-id="viewing.server" :path="viewing.path" :where="viewing.where" :entry="viewing.entry" :as-text="viewing.asText" :phone="phone"
      @close="viewing = null" @saved="refreshViewed" @download="download(viewing.entry)" />
  </div>
</template>
