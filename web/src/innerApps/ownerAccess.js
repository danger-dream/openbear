import {request} from './api.js';

export function notifyAccess({appId, version}, access) {
  window.dispatchEvent(new CustomEvent('openbear:owner-access', {detail:{appId, version, access}}));
}

export async function setOwnerAccess(doc, scope, mode) {
  const {appId, version} = doc;
  const {ownerAccess} = await request('owner_access', {appId, version, scope, mode});
  if (!ownerAccess || ownerAccess.scope !== scope || ownerAccess.mode !== mode) throw Error('设置未保存，请重新打开应用');
  notifyAccess(doc, ownerAccess);
  return ownerAccess;
}
