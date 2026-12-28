import fs from 'node:fs';
import vm from 'node:vm';
import * as Vue from 'vue';

export function assetRuntime(api, phone = false) {
  const isPhone = Vue.ref(phone), cleanups = [], scope = Vue.effectScope();
  let discard;
  const context = vm.createContext({...Vue, Api: api, apiError: e => e.message, useAdminPhone: () => isPhone,
    useWorkspaceRefresh: (_refresh, onDiscard) => { discard = onDiscard; },
    onBeforeUnmount: fn => cleanups.push(fn)});
  const source = fs.readFileSync(new URL('../components/useMobileAssets.js', import.meta.url), 'utf8');
  vm.runInContext(source.replace(/^import .*;\n/gm, '').replaceAll('export function', 'function'), context);
  return {isPhone, detail: (...args) => scope.run(() => context.useAssetDetail(...args)),
    search: (...args) => scope.run(() => context.useDocumentBodies(...args)),
    discard: () => discard?.(),
    stop() {scope.stop(); cleanups.forEach(fn => fn());}};
}
