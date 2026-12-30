import { shallowReactive } from 'vue';
import { contextWebSocket, pageSession, onSessionEnd } from '../sessionBoundary.js';
import Fuse from 'fuse.js';
import { catalogKey, referenceKey } from './codec.js';
import { applyActivityReadVersions } from '../conversationActivity.js';
import { serverDirectory, serverItem, serverReferencesOffered } from './servers.js';

export const referenceCatalog = shallowReactive({items:[],ready:false,connected:false,connection:'idle',retryAt:0,syncing:false,stale:false,includeArchived:false,epoch:'',seq:0,version:null,treeStatus:null,activityReadVersions:new Map(),conversationContentLimit:0,referenceSizes:new Map(),pinyinReady:false});
const records = new Map();
let searchIndex = new Fuse([], {includeScore:true,threshold:0.32,ignoreLocation:true,keys:[{name:'normalized',weight:0.6},{name:'pinyin',weight:0.2},{name:'initials',weight:0.12},{name:'pathText',weight:0.08}]});
let socket = null, timer = null, heartbeat = null, stopped = true, retry = 0, lastMessageAt = 0;
let networkDown = false, pingAt = 0, deferIndex = false;
let wakePreferences;
const FOREGROUND_RETRY = 3000;
let overviewSubscription = null, overviewSerial = 0;
let scopeSync = null, scopeSyncTimer = null;
function clearScopeSync() { clearTimeout(scopeSyncTimer); scopeSyncTimer = null; scopeSync = null; }
function waitForScope(current, includeArchived) {
  clearScopeSync();
  scopeSync = {socket: current, includeArchived};
  // Reconnect with backoff if a handshake/resync never produces its snapshot.
  scopeSyncTimer = setTimeout(() => { if (socket === current && scopeSync?.socket === current) dropConnection(); }, 10000);
}
function sendOverviewSubscription() {
  if (socket?.readyState === 1 && overviewSubscription) socket.send(JSON.stringify({type:'conversation-overview',conversationUuid:overviewSubscription.uuid,subscriptionId:overviewSubscription.id}));
}
export function watchConversationOverview(uuid, listener) {
  const subscription = {uuid:String(uuid),id:String(++overviewSerial),listener};
  overviewSubscription = subscription;
  sendOverviewSubscription();
  return () => {
    if (overviewSubscription !== subscription) return;
    overviewSubscription = null;
    if (socket?.readyState === 1) socket.send(JSON.stringify({type:'conversation-overview',conversationUuid:'',subscriptionId:subscription.id}));
  };
}
export function applyConversationOverviewPacket(packet) {
  const current = overviewSubscription;
  if (!current || packet.subscriptionId !== current.id || packet.conversationUuid !== current.uuid) return false;
  current.listener(packet);
  return true;
}
export function normalizeQuery(value) { return String(value || '').normalize('NFKC').toLowerCase().trim(); }
// The pinyin dictionary is large; it loads with the first search, and until
// then items carry no pinyin forms. Loading fills them in for every record.
let pinyin = null, pinyinLoading = null;
export function loadReferencePinyin() {
  pinyinLoading ||= import('pinyin-pro').then(module => {
    pinyin = module.pinyin;
    for (const [key, item] of records) records.set(key, searchableItem(item));
    serverSource = null;
    rebuild();
    referenceCatalog.pinyinReady = true;
  }, () => { pinyinLoading = null; });
  return pinyinLoading;
}
export function searchableItem(item) {
  const label = String(item.label || item.name || '');
  const syllables = pinyin ? pinyin(label,{toneType:'none',type:'array',nonZh:'consecutive'}) : [];
  const initials = pinyin ? (label.match(/[\p{Script=Han}]+|[^\p{Script=Han}]+/gu)||[]).map(part=>/\p{Script=Han}/u.test(part)?pinyin(part,{toneType:'none',type:'array'}).map(word=>word[0]).join(''):part).join('') : '';
  return {...item,normalized:normalizeQuery(label+' '+(item.name || '')+(item.searchText ? ' '+item.searchText : '')),pinyin:normalizeQuery(syllables.join('')).replace(/\s/g,''),initials:normalizeQuery(initials).replace(/\s/g,''),pathText:normalizeQuery(item.group)};
}
function updatedItem(row) {
  const previous = records.get(row.key);
  if (!previous || row.label !== previous.label || row.name !== previous.name ||
      row.group !== previous.group || row.searchText !== previous.searchText) return searchableItem(row);
  // Streaming revisions and character counts don't change the search forms.
  const {normalized, pinyin, initials, pathText} = previous;
  return {...row, normalized, pinyin, initials, pathText};
}
function rebuild() {
  referenceCatalog.items = [...records.values()];
  searchIndex.setCollection([...records.values()]);
}
export function acceptReferenceSizes(items=[],limit=0) {
  if (Number(limit)>0) referenceCatalog.conversationContentLimit=Number(limit);
  const current = referenceCatalog.referenceSizes;
  let sizes = current;
  for (const item of items) {
    if (!Number.isFinite(item.bodyChars)) continue;
    const key = referenceKey({...item,mode:''});
    if (sizes.get(key) === item.bodyChars) continue;
    if (sizes === current) sizes = new Map(current);
    sizes.set(key,item.bodyChars);
  }
  if (sizes !== current) referenceCatalog.referenceSizes = sizes;
}
export function referenceBodyChars(ref) {
  if (Number.isFinite(ref.bodyChars)) return ref.bodyChars;
  const source=referenceItem(ref);
  if (ref.kind==='chat' && source) {
    if (ref.scope==='recent' && Array.isArray(source.recentTurnChars)) return source.recentTurnChars.slice(0,ref.turns||20).reduce((a,b)=>a+b,0);
    if (ref.scope!=='recent' && Number.isFinite(source.bodyChars)) return source.bodyChars;
  }
  return referenceCatalog.referenceSizes.get(referenceKey({...ref,mode:''}));
}
export function referencePolicyOptions() {return {limit:referenceCatalog.conversationContentLimit,sizeOf:referenceBodyChars};}
export function applyCatalogPacket(packet) {
  if (packet.type === 'snapshot') {
    // User intent is not a property an older server response may overwrite.
    if (Boolean(packet.includeArchived) !== referenceCatalog.includeArchived) { referenceCatalog.stale = true; return false; }
    records.clear();
    for (const row of packet.items || []) records.set(row.key,searchableItem(row));
    Object.assign(referenceCatalog,{epoch:packet.epoch,seq:packet.seq,ready:true,stale:false});
    rebuild();
  } else if (packet.type === 'patch') {
    if (packet.epoch !== referenceCatalog.epoch || packet.previousSeq !== referenceCatalog.seq) {
      if (packet.epoch === referenceCatalog.epoch && packet.seq <= referenceCatalog.seq) return true;
      referenceCatalog.stale = true; return false;
    }
    const affected = new Set([...(packet.removed || []), ...(packet.upserts || []).map(row=>row.key)]);
    if (affected.size) searchIndex.remove(item=>affected.has(item.key));
    for (const key of packet.removed || []) records.delete(key);
    for (const row of packet.upserts || []) { const item=updatedItem(row); records.set(row.key,item); searchIndex.add(item); }
    referenceCatalog.seq = packet.seq; referenceCatalog.stale = false;
    if (affected.size) referenceCatalog.items = [...records.values()];
  } else return true;
  acceptReferenceSizes(packet.items||packet.upserts||[],packet.conversationContentLimit);
  if (packet.version) referenceCatalog.version = packet.version;
  if (packet.treeStatus) referenceCatalog.treeStatus = applyActivityReadVersions(packet.treeStatus, referenceCatalog.activityReadVersions);
  return true;
}
export function acceptActivityReadReceipt(receipt = {}) {
  const versions = new Map(referenceCatalog.activityReadVersions);
  for (const item of receipt.items || []) versions.set(item.conversationUuid, Math.max(versions.get(item.conversationUuid) || 0, Number(item.activityReadVersion || 0)));
  referenceCatalog.activityReadVersions = versions;
  if (referenceCatalog.treeStatus) referenceCatalog.treeStatus = applyActivityReadVersions(referenceCatalog.treeStatus, versions);
}
export function referenceItem(ref) { if (ref?.kind === 'server') return serverItem(ref.id); void referenceCatalog.seq; return records.get(catalogKey(ref)); }
// Server rows join the default (non-history) candidates only while offered.
let serverSource = null, serverSearchable = [], serverIndex = null;
function serverCandidates() {
  if (!serverReferencesOffered()) return [];
  if (serverSource !== serverDirectory.items) {
    serverSource = serverDirectory.items;
    serverSearchable = serverSource.map(searchableItem);
    serverIndex = serverSearchable.length ? new Fuse(serverSearchable,{includeScore:true,threshold:0.3,ignoreLocation:true,keys:['normalized','pinyin','initials']}) : null;
  }
  return serverSearchable;
}
// Ordered substrings give '*' its literal glob meaning without regex injection
// or fuzzy fallback admitting candidates that do not satisfy the wildcard.
function wildcardMatch(value, pattern) {
  let offset = 0;
  for (const part of pattern.split('*')) {
    if (!part) continue;
    const at = value.indexOf(part, offset);
    if (at < 0) return false;
    offset = at + part.length;
  }
  return true;
}
export function searchReferences(query='', {kind='',currentConversation='',limit=30,items=null}={}) {
  const q = normalizeQuery(query), compact = q.replace(/[\s._-]/g,'');
  if (q && !referenceCatalog.pinyinReady) void loadReferencePinyin();
  const wildcard = q.includes('*');
  // Without the dictionary a Chinese query has empty pinyin forms, which every item would contain.
  const queryForms = pinyin && /\p{Script=Han}/u.test(q) ? searchableItem({label:q}) : null;
  const servers = items || (kind && kind !== 'server') ? [] : serverCandidates();
  const candidates = items ? items.map(searchableItem) : servers.length ? [...referenceCatalog.items, ...servers] : referenceCatalog.items;
  const matches = new Map();
  for (const item of candidates) {
    if (kind && item.kind !== kind) continue;
    if (item.kind === 'chat' && item.id === currentConversation) continue;
    let score = Infinity;
    const label = normalizeQuery(item.label), full = item.pinyin, initials = item.initials;
    if (!q) score = 10;
    else if (wildcard) {
      if (wildcardMatch(item.normalized, q)) score = 2;
      else if (wildcardMatch(full, compact) || (queryForms && wildcardMatch(full, queryForms.pinyin))) score = 3;
      else if (wildcardMatch(initials, compact) || (queryForms && wildcardMatch(initials, queryForms.initials))) score = 4;
      else if (wildcardMatch(item.pathText, q)) score = 5;
    }
    else if (label === q || normalizeQuery(item.name) === q) score = 0;
    else if (label.startsWith(q)) score = 1;
    else if (item.normalized.includes(q)) score = 2;
    else if (full.includes(compact) || (queryForms && full.includes(queryForms.pinyin))) score = 3;
    else if (initials.includes(compact) || (queryForms && initials.includes(queryForms.initials))) score = 4;
    else if (item.pathText.includes(q)) score = 5;
    if (Number.isFinite(score)) matches.set(item.key,{item,score});
  }
  if (q.length > 1 && !wildcard) {
    const engines = items ? [new Fuse(candidates,{includeScore:true,threshold:0.3,ignoreLocation:true,keys:['normalized','pinyin','initials']})] : [searchIndex, ...(servers.length && serverIndex ? [serverIndex] : [])];
    for (const engine of engines) for (const {item,score} of engine.search(compact,{limit:limit*3})) {
      if ((kind && item.kind!==kind) || (item.kind==='chat' && item.id===currentConversation)) continue;
      if (!matches.has(item.key)) matches.set(item.key,{item,score:6+(score || 0)});
    }
  }
  return [...matches.values()].sort((a,b)=>a.score-b.score || Number(b.item.updatedAt || 0)-Number(a.item.updatedAt || 0) || Number(a.item.order || 0)-Number(b.item.order || 0) || a.item.label.localeCompare(b.item.label,'zh-CN')).slice(0,limit).map(x=>x.item);
}
function sendScope() {
  if (socket?.readyState !== 1 || scopeSync) return;
  const current = socket, includeArchived = referenceCatalog.includeArchived;
  waitForScope(current, includeArchived);
  current.send(JSON.stringify({type:'resync',includeArchived}));
}
export function includeArchivedReferences(value) {
  if (referenceCatalog.includeArchived===Boolean(value)) return;
  referenceCatalog.includeArchived=Boolean(value); referenceCatalog.stale=true; sendScope();
}
function cancelRetry() {
  clearTimeout(timer);
  timer = null;
  referenceCatalog.retryAt = 0;
}
function disconnected(code) {
  cancelRetry();
  clearScopeSync();
  socket = null;
  Object.assign(referenceCatalog, {connected:false, syncing:false, stale:true});
  if (code === 1008) {
    stopReferenceCatalog({clear:true});
    referenceCatalog.connection = 'expired';
    return;
  }
  if (stopped || pageSession.blocked) return;
  if (networkDown) {
    referenceCatalog.connection = 'offline';
    return;
  }
  const restarting = code === 1012 || referenceCatalog.connection === 'restarting';
  const limit = document.visibilityState === 'hidden' ? 15000 : FOREGROUND_RETRY;
  const delay = Math.min(limit, Math.round(800 * 2 ** Math.min(retry++,5) * (0.85 + Math.random() * 0.3)));
  referenceCatalog.connection = restarting ? 'restarting' : 'retrying';
  referenceCatalog.retryAt = Date.now() + delay;
  timer = setTimeout(reconnectReferenceCatalog, delay);
}
function dropConnection(code) {
  const old = socket;
  disconnected(code);
  old?.close();
}
function offline() {
  if (stopped) return;
  networkDown = true;
  dropConnection();
}
function online() {
  networkDown = false;
  if (referenceCatalog.connection === 'offline') reconnectReferenceCatalog();
}
export function reconnectReferenceCatalog() {
  if (stopped || pageSession.blocked || socket || referenceCatalog.connection === 'online') return;
  if (referenceCatalog.connection === 'offline') referenceCatalog.connection = 'retrying';
  connect();
}
function connect() {
  if (stopped || socket || pageSession.blocked || typeof window === 'undefined') return;
  cancelRetry();
  const initialScope = referenceCatalog.includeArchived;
  let current;
  try {
    current = contextWebSocket(`${location.protocol==='https:'?'wss:':'ws:'}//${location.host}/api/events/ws${initialScope?'?archived=1':''}`);
  } catch {
    disconnected();
    return;
  }
  socket = current;
  lastMessageAt = Date.now();
  pingAt = 0;
  current.onopen=()=>{
    if(socket!==current)return;
    referenceCatalog.syncing=true;lastMessageAt=Date.now();
    waitForScope(current, initialScope);sendOverviewSubscription();
  };
  current.onmessage=event=>{
    if(socket!==current)return;
    lastMessageAt=Date.now();pingAt=0;
    let packet;try{packet=JSON.parse(event.data);}catch{return;}
    if(packet.type==='reconnect'){dropConnection(1012);return;}
    if(packet.type==='conversation-overview'){applyConversationOverviewPacket(packet);return;}
    if (packet.type === 'preference-sync') {
      // Device changes can use the same revision. The core reads the actual data.
      if (Number.isSafeInteger(packet.revision) && packet.revision >= 0) wakePreferences?.();
      return;
    }
    if(packet.type==='ping'){current.send(JSON.stringify({type:'ping'}));return;}
    if(packet.type==='resource-changed'){window.dispatchEvent(new CustomEvent('openbear:resource-changed',{detail:packet}));return;}
    if(packet.type==='resync'||packet.type==='stale'){referenceCatalog.stale=true;sendScope();return;}
    if(packet.type==='snapshot') {
      // Only the response for the pending scope releases its single-flight gate.
      if (scopeSync && Boolean(packet.includeArchived) !== scopeSync.includeArchived) return;
      clearScopeSync();
      // A successful handshake alone says nothing about whether the new controller is ready.
      if (applyCatalogPacket(packet)) {
        retry = 0;
        networkDown = false;
        const reconnected = ['retrying', 'restarting'].includes(referenceCatalog.connection);
        Object.assign(referenceCatalog, {connected:true, syncing:false, connection:'online'});
        if (reconnected) wakePreferences?.();
      }
      else sendScope(); // An old scope completed; send the newest user choice once.
      return;
    }
    if(packet.type==='patch' && scopeSync) return;
    if (deferIndex && document.hidden && packet.type === 'patch') {
      // Keep the global channel for restart/auth and legacy activity receipts.
      // No need to reindex every streaming revision: resume() requests a full
      // current scope before accepting more patches.
      referenceCatalog.stale = true;
      if (packet.treeStatus) referenceCatalog.treeStatus = applyActivityReadVersions(packet.treeStatus, referenceCatalog.activityReadVersions);
      return;
    }
    if(!applyCatalogPacket(packet))sendScope();
  };
  current.onerror=()=>{};
  current.onclose=event=>{if(socket===current)disconnected(event.code);};
}
function resume() {
  if (stopped || document.visibilityState==='hidden') return;
  if (socket?.readyState===1) sendScope();
  else if (!networkDown && (!timer || referenceCatalog.retryAt - Date.now() > FOREGROUND_RETRY)) connect();
}
function checkHeartbeat() {
  if (!socket) return;
  const now = Date.now(), idle = now - lastMessageAt;
  if (socket.readyState === 0) {
    if (idle >= 8000) dropConnection();
    return;
  }
  if (socket.readyState !== 1 || scopeSync) return;
  if (document.visibilityState === 'hidden') {
    if (idle >= 65000) dropConnection();
  } else if (pingAt && now - pingAt >= 8000) {
    dropConnection();
  } else if (!pingAt && idle >= 4000) {
    pingAt = now;
    socket.send(JSON.stringify({type:'ping'}));
  }
}
onSessionEnd(() => stopReferenceCatalog({clear:true}));
export function startReferenceCatalog({deferHiddenIndex = false, onPreferenceSync} = {}) {
  if(!stopped || typeof window==='undefined')return;
  deferIndex = deferHiddenIndex;
  wakePreferences = onPreferenceSync;
  stopped=false;retry=0;networkDown=window.navigator?.onLine === false;
  referenceCatalog.connection=networkDown?'offline':'connecting';
  if (!networkDown) connect();
  window.addEventListener('pageshow',resume);document.addEventListener('visibilitychange',resume);
  window.addEventListener('offline',offline);window.addEventListener('online',online);
  heartbeat=setInterval(checkHeartbeat,4000);
}
export function stopReferenceCatalog({clear=false}={}) {
  stopped=true;cancelRetry();clearInterval(heartbeat);clearScopeSync();
  wakePreferences = undefined;
  const old=socket;socket=null;old?.close();
  Object.assign(referenceCatalog,{connected:false,syncing:false,connection:'idle'});
  if(typeof window!=='undefined'){
    window.removeEventListener('pageshow',resume);document.removeEventListener('visibilitychange',resume);
    window.removeEventListener('offline',offline);window.removeEventListener('online',online);
  }
  if(clear){overviewSubscription=null;records.clear();rebuild();Object.assign(referenceCatalog,{ready:false,stale:false,epoch:'',seq:0,version:null,treeStatus:null,includeArchived:false,activityReadVersions:new Map(),conversationContentLimit:0,referenceSizes:new Map()});}
}
