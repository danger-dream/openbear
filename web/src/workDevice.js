import {computed, onBeforeUnmount, onMounted, shallowRef} from 'vue';
import {authMode, canManageInstances} from './authMode.js';
import {featurePageListed} from './featureToggles.js';
import {native} from './native/index.js';

export const workDevicesEnabled = computed(() => canManageInstances(authMode.value) && featurePageListed('servers'));

export function workDeviceError(code) {
  return {
    invalid_file_path: '请填写设备上的绝对路径，或留空使用默认目录。',
    work_device_not_found: '设备已不可用，请重新选择。',
    work_device_registration_changed: '无法确认设备登记，请重新关联电脑或选择工作设备。',
    work_device_changed: '工作设备、目录或执行账号已改变。消息未发送，请核对后重发。',
    node_offline: '设备已离线，请重新连接或选择其他设备。',
    work_device_busy: '会话运行中，结束后可以切换设备。',
    servers_disabled: '主机功能未开启，无法切换设备。',
  }[code] || code;
}

function currentDevice() {
  try {
    const device = native().device.current?.();
    return typeof device?.serverId === 'string' ? device : null;
  } catch { return null; }
}

export function useCurrentDevice() {
  const device = shallowRef(currentDevice());
  const update = () => { device.value = currentDevice(); };
  let stop;
  onMounted(() => { stop = native().device.onChange?.(update); });
  onBeforeUnmount(() => stop?.());
  return device;
}

// A creation hint, never an override. The controller resolves folder settings
// (including ancestors) before using this fallback. Don't write it on web sends.
export function newConversationWorkDevice(uuid, variant, override) {
  if (uuid !== 'local:new' || variant === 'assistant' || !workDevicesEnabled.value) return {};
  if (override !== undefined) return {workDevice: override};
  const device = currentDevice();
  return device ? {defaultWorkServerId: device.serverId, defaultWorkEnrolledAtMs: device.enrolledAtMs} : {};
}

export function isCurrentDevice(item, local) {
  return Boolean(local?.serverId && item?.serverId === local.serverId && !item.registrationChanged && Number.isSafeInteger(local.enrolledAtMs)
    && local.enrolledAtMs > 0 && item.enrolledAtMs === local.enrolledAtMs);
}

export function workDeviceName(device, devices) {
  if (!device) return '工作设备';
  const peers = devices.filter(item => item.name === device.name && item.serverId !== device.serverId);
  if (!peers.length) return device.name;
  const id = device.serverId || '主控';
  let size = 6;
  while (size < id.length && peers.some(item => item.serverId.endsWith(id.slice(-size)))) size++;
  return `${device.name} · ${size < id.length ? '…' : ''}${id.slice(-size)}`;
}

export function draftWorkTarget(folder, device, temporary = false) {
  const target = folder.effective;
  // A resolved controller path can also be the unconfigured system workspace.
  // With no source flag, preserve an existing project path rather than retarget it.
  const configured = folder.configured ?? (!temporary && Boolean(target.cwd));
  if (!device || configured || folder.override || target.serverId) return target;
  const local = folder.devices.find(item => isCurrentDevice(item, device));
  return local ? {...local, cwd: ''} : {...device, online: false, registrationChanged: true, cwd: ''};
}
