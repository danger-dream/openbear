import {startBrowserTestServer} from '../../browserTestServer.mjs';

// Use the real console, projection, answer slot, workspace, renderer and
// composer. Only the server-side operations and application store are fixtures.
const entry = `
import {createApp,h} from 'vue';
import ElementPlus from 'element-plus';
import * as Icons from '@element-plus/icons-vue';
import 'element-plus/dist/index.css';
import 'element-plus/theme-chalk/dark/css-vars.css';
import '/src/style.css';
import '/src/dark-theme.css';
import '/src/mobile-inputs.css';
import '/src/mobile-overlays.css';
import {installMobileViewport} from '/src/mobileViewport.js';
import ConsoleView from '/src/views/consoleView/ConsoleView.vue';
import {Api} from '/src/api.js';
const conversationUuid = 'sample';
const model = {key:'demo', id:'demo', label:'测试', provider:'demo'};
const operations = [];
const docs = {
  disk: {appId:'disk', title:'空间分布', view:'breakdown', summary:'已用 230 GiB，剩余 70 GiB。',
    fields:{label:'name', value:'used', unit:'GiB', total:300, scope:'系统盘', sampledAt:'今天 10:00'},
    data:[{name:'/data',used:126,old:105},{name:'/var',used:58,old:55},{name:'/home',used:32,old:31},{name:'其他',used:14,old:15}]},
  cost: {appId:'cost', title:'月费试算', view:'html', summary:'月费 75 元', data:{fee:75}, manifest:{actions:[{name:'calculate'}]},
    html:'<label>预算<input value="60"></label><button onclick="run()">计算</button><output></output><script>async function run(){const {runId}=await ob.call("calculate",{});ob.watch(runId,0,t=>document.querySelector("output").textContent=t.state)}</script>'},
};
const pinned = new Set(), stars = new Set(), saved = {}, revisions = {};
window.trace = [];
window.latest = 1;
window.fixtureDocs = docs;
function get(appId, version) {
  const latest = appId === 'disk' ? window.latest : 1;
  version ||= latest;
  const doc = {...docs[appId], latest, version, trusted:true, snapshot:appId+version, starred:stars.has(appId)};
  if (version === 2) doc.fields = {...doc.fields, previous:'old'};
  if (version === window.broken) doc.libs = ['missing'];
  return doc;
}
function display(appId,version) {
  const {title,summary,snapshot} = get(appId,version);
  return {title,summary,snapshot,appId,version,displayId:snapshot,intent:'inline'};
}
window.answer = (text, appId, version, section) => {
  const turnId = 'turn'+operations.length;
  for (const opType of ['user_message','assistant_message']) {
    const payload = {text:opType === 'user_message' ? operations.length ? '继续' : '这台机器的空间都被什么占了？' : text, complete:true};
    if (opType === 'assistant_message' && appId) payload.presentations = [{...display(appId,version),section}];
    operations.push({opId:'op'+operations.length, displaySeq:operations.length+1, opType, turnId, status:'completed', payload});
  }
  dispatchEvent(new CustomEvent('openbear:console-refresh'));
};
if (window.scenario === 'pins' || window.scenario === 'legacyPins') {
  pinned.add('disk');
  window.answer('本轮没有内应用。');
} else if (window.scenario === 'live') {
  operations.push({opId:'question', displaySeq:1, opType:'user_message', turnId:'live', status:'completed', payload:{text:'请给我一张图。'}},
    {opId:'run', displaySeq:2, opType:'run', turnId:'live', status:'running', lifecycle:'active', revision:1, payload:{status:'running'}});
} else window.answer('/data 占已用空间约 55%。系统盘还剩 70 GiB。','disk',1);
let frameSeq = operations.length;
window.frame = ({opType='assistant_message', opId, payload={}, appId, version=1, action='end'}) => {
  if (appId) {
    if (appId==='disk') window.latest=version;
    const card = display(appId,version);
    opId = 'presentation:'+card.displayId;
    payload = {text:card.summary,presentationOnly:true,presentations:[card],complete:true,answerType:'presentation',answerSource:'runtime'};
  }
  const i = operations.findIndex(op => op.opId === opId);
  const op = {opId,opType,turnId:'live',conversationUuid,action,payload,frameSeq:++frameSeq,revision:(operations[i]?.revision || 0)+1,
    displaySeq:operations[i]?.displaySeq || frameSeq,status:payload.status || 'completed',lifecycle:'terminal'};
  if (i === -1) operations.push(op); else operations[i] = op;
  return {type:'frame', frame:op};
};
Api.rathOptions = async () => ({models:[model],primaryModel:model.key,agents:[]});
Api.conversationState = async () => ({conversationUuid, model:model.key, frameSeq:Math.max(frameSeq,operations.length),
  conversation:{conversationUuid,title:'空间分析'}, running:operations.some(op=>op.status==='running'), operations:[...operations], usage:{},
  pinnedApps:window.scenario==='legacyPins' ? undefined : [...pinned].map(appId => {
    const {title,version}=get(appId); return {appId,title,version};
  }),
});
Api.innerApp = async p => {
  trace.push(p);
  const {appId,version} = p;
  switch(p.action){
    case 'opened':return {lastOpenedAt:Date.now()};
    case 'list':return {apps:Object.keys(docs).map(id=>get(id)),pinned:[...pinned]};
    case 'get':return {doc:get(appId,version), state:saved[appId], stateRevision:revisions[appId] || 0};
    case 'state':
      if (version!==get(appId).latest || p.stateRevision!==(revisions[appId] || 0)) throw {response:{data:{code:'state_conflict'}}};
      saved[appId]=p.state;revisions[appId]=p.stateRevision+1;
      return {ok:true,stateRevision:revisions[appId]};
    case 'mark':stars[p.starred?'add':'delete'](appId);return {};
    case 'pin':pinned[p.pinned?'add':'delete'](appId);return {};
    case 'versions':return {versions:[display(appId,2),display(appId,1)]};
    case 'restore':window.latest++;return {doc:get(appId)};
    case 'owner_access':return {ownerAccess:{...docs[appId].ownerAccess, mode:p.mode}};
    case 'call_saved':
    case 'call':return {runId:'run_1'};
    case 'task':return {runId:p.runId,seq:1,state:'completed'};
    case 'selection':return {kind:'app_selection', id:appId, version, itemId:'sel_'+'a'.repeat(32), indices:p.indices, snapshot:p.snapshot, label:'/var · 58 GiB'};
    default:throw Error('unsupported');
  }
};
for (const key of ['app-ask','apps-center']) addEventListener('openbear:'+key, e=>window.lastEvent=e.detail);
installMobileViewport();
const app = createApp({render:()=>h(ConsoleView,{conversationUuid})});
app.use(ElementPlus);
for(const [name,component] of Object.entries(Icons)) app.component(name,component);
app.mount('#app');`;

const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><script>window.__OPENBEAR_AUTH_MODE__="controller"</script></head><body><div id="app"></div><script type="module" src="/@id/__x00__virtual:workspace"></script></body></html>';
export function workspaceFixture(t) {
  return startBrowserTestServer(t, {name:'inner-app-workspace', entries:['virtual:workspace','/src/innerApps/render/AppContent.vue'], plugins:[{
    name:'workspace-test',
    resolveId(id){if(id==='virtual:workspace') return '\0virtual:workspace';},
    load(id){if(id==='\0virtual:workspace') return entry;},
    configureServer(server){server.middlewares.use((req,res,next)=>{
      if(req.url!=='/__workspace') return next();
      res.setHeader('content-type','text/html'); res.end(html);
    });},
  }]});
}
