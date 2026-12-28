import {computed, ref, shallowRef} from 'vue';
import {Api} from './api.js';
import {native} from './native/index.js';

const groups = [
  ['Windows', 'x64', ['win-x64.exe']],
  ['macOS', 'Apple 芯片', ['mac-arm64.dmg']],
  ['Linux', 'x64', ['linux-amd64.deb', 'linux-x86_64.rpm', 'linux-x86_64.AppImage']],
  ['Linux', 'ARM64', ['linux-arm64.deb', 'linux-aarch64.rpm', 'linux-arm64.AppImage']],
];
const publicVersion = /^\d+\.\d+\.\d+(?:-(?:beta|rc)\.\d+)?$/;
const developmentVersion = /^\d+\.\d+\.\d+-dev\.[1-9]\d*$/;
function fileFormat(name) {
  const format = name.split('.')[1];
  return format === 'AppImage' ? format : format.toUpperCase();
}

// Local entries are names for the native download manager, never arbitrary links.
function developmentFiles(result) {
  const {version, runtimeVersion, files, sha256} = result || {};
  if (result?.error || !developmentVersion.test(version) || !developmentVersion.test(runtimeVersion)
      || !/^[a-f0-9]{64}$/.test(sha256) || !Array.isArray(files)) return null;
  const platforms = groups.map(([os, arch, names]) => ({os, arch, label:`${os} · ${arch}`,
    links: names.filter(name => files.includes(name)).map(name => ({name, format:fileFormat(name)})),
  })).filter(group => group.links.length);
  return {development:true, version, runtimeVersion, sha256, platforms};
}

// The controller checks all three core assets and both signed versions before
// returning installer links. The newer core lives under its own tag in the same repo.
export function clientDownloads(result) {
  const {version, runtimeVersion, files} = result || {};
  if (result?.error || !publicVersion.test(version) || !publicVersion.test(runtimeVersion)) return null;
  let repository;
  const platforms = groups.map(([os, arch, names]) => {
    const links = [];
    for (const name of names) {
      const url = files?.[name];
      if (typeof url !== 'string') continue;
      const suffix = `/client-v${runtimeVersion}/OBd-${runtimeVersion}-${name}`;
      if (!url.endsWith(suffix)) continue;
      const base = url.slice(0, -suffix.length);
      if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download$/i.test(base)) continue;
      if (repository && repository !== base) return null;
      repository = base;
      links.push({url, format:fileFormat(name)});
    }
    return {os, arch, label:`${os} · ${arch}`, links};
  });
  if (!repository || platforms.some(group => !group)) return null;
  const core = `${repository}/client-v${version}`;
  return {version, runtimeVersion, platforms: platforms.filter(group => group.links.length),
    asar:`${core}/core.asar`, manifest:`${core}/manifest.json`, signature:`${core}/manifest.sig`};
}

export function useClientDownloads() {
  const busy = ref(false), release = shallowRef(null), message = ref('');
  const platforms = computed(() => release.value?.platforms || []);
  let serial = 0, source;
  async function load(refresh = false, development = false) {
    if (busy.value && source === development) return;
    source = development;
    const request = ++serial;
    busy.value = true;
    message.value = '';
    release.value = null;
    try {
      const result = development ? await native().files.listReferences?.() : await Api.clientInstallers(refresh);
      if (request !== serial) return;
      release.value = development ? developmentFiles(result) : clientDownloads(result);
      if (!release.value) {
        message.value = ({
          no_development_build: '主控上还没有可供这台电脑下载的开发版。',
          unsupported: '此主控暂不支持下载开发版。',
          no_client_release: '还没有可下载的公开版客户端。',
          client_installers_unavailable: '暂时没有与当前客户端匹配的完整安装包。',
          github_unreachable: '暂时无法连接 GitHub，请稍后重试。',
        })[result?.error] || '暂时无法获取下载列表。';
      }
    } catch {
      if (request === serial) message.value = '暂时无法获取下载列表。';
    } finally { if (request === serial) busy.value = false; }
  }
  function invalidate() {
    serial++;
    busy.value = false;
    release.value = null;
  }
  return {busy, release, message, platforms, load, invalidate};
}
