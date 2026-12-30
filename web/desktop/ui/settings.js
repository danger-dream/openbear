'use strict';
const $=id=>document.getElementById(id);
const command=name=>document.querySelector(`[data-command="${name}"]`);
const root=document.documentElement;
const mac=settings.platform==='darwin',windows=settings.platform==='win32';
const scheme=matchMedia('(prefers-color-scheme: dark)');
let state,recording,feedbackTimer,navigation,preferences,workspaceUI,syncUI;
const preferenceInputs=document.querySelectorAll('main input:not(#syncEnabled),main select:not(#updateOrigin,#syncWhich)');

function frame(){
  root.classList.add(mac?'obd-mac':windows?'obd-win':'obd-linux');
  if(mac||windows)root.classList.add('obd-native');
  const square=windows?'M3.5 3.5h9v9h-9Z':'M5 4h10q1 0 1 1v10q0 1-1 1H5q-1 0-1-1V5q0-1 1-1Z';
  const restore=windows?'M5.5 5V3.5H12.5V10.5H11M3.5 5.5h7v7h-7Z':'M7 7V4H16V13H13M4 7H13V16H4Z';
  if(!mac)for(const [action,title,d] of [
    ['min','最小化',windows?'M3 8.5h10':'M4 10h12'],['max','最大化',square],
    ['close','关闭设置',windows?'m3.5 3.5 9 9m0-9-9 9':'M4.5 4.5l11 11m0-11-11 11'],
  ]){
    const button=document.createElement('button');
    button.dataset.action=action;button.title=title;button.setAttribute('aria-label',title);
    button.innerHTML=`<svg viewBox="${windows?'0 0 16 16':'0 0 20 20'}" aria-hidden="true"><path d="${d}"/></svg>`;
    button.onclick=()=>settings.window(action);
    $('obd-controls').append(button);
  }
  settings.onSize((expanded,maximized)=>{
    root.classList.toggle('obd-max',expanded);
    const button=document.querySelector('[data-action=max]');
    if(!button)return;
    button.title=maximized?'还原':'最大化';button.setAttribute('aria-label',button.title);
    button.querySelector('path').setAttribute('d',maximized?restore:square);
  });
  window.addEventListener('focus',()=>root.classList.remove('obd-inactive'));
  window.addEventListener('blur',()=>{root.classList.add('obd-inactive');stopRecording()});
}
function feedback(text,error=false){
  clearTimeout(feedbackTimer);
  $('feedback').textContent=text;
  $('feedback').classList.toggle('error',error);
  $('feedback').hidden=false;
  feedbackTimer=setTimeout(()=>{$('feedback').hidden=true},error?4600:2300);
}
function colors(){
  const mode=state?.appearance;
  root.classList.toggle('dark',mode?mode==='dark'||mode==='auto'&&scheme.matches:state?.dark??scheme.matches);
  for(const button of document.querySelectorAll('[data-theme]'))button.setAttribute('aria-pressed',String(button.dataset.theme===(mode||'auto')));
}
function bytes(n){
  const units=['B','KB','MB','GB','TB'];
  let i=0;
  while(n>=1024&&i<units.length-1){n/=1024;i++}
  return `${Number(n.toFixed(n<100?1:0))} ${units[i]}`;
}
function renderProgress({state,received,total,verifying}){
  $('updateProgress').hidden=state!=='downloading';
  if(state!=='downloading')return;
  const bar=$('updateProgress').querySelector('progress');
  const measured=Number.isFinite(received)&&received>=0;
  if(measured&&Number.isFinite(total)&&total>0&&!verifying){
    bar.max=total;bar.value=Math.min(received,total);
    $('updateAmount').textContent=`${bytes(received)} / ${bytes(total)}`;
    $('updatePercent').textContent=`${Math.floor(100*bar.value/total)}%`;
  }else{
    bar.removeAttribute('value');
    $('updateAmount').textContent=measured?`已接收 ${bytes(received)}`:'总大小未知';
    $('updatePercent').textContent='';
  }
}
function renderUpdate(data){
  const labels={idle:'尚未检查更新',checking:'正在检查更新…',current:'已是最新版本',available:'发现新版本',
    downloading:(data.verifying?'正在校验':'正在下载')+(data.packageUpdate?'安装包':'更新'),
    runtime:data.canInstall?'有可用的整包更新':'需要更新客户端安装包',ahead:'本机版本较新',unavailable:'暂无可用版本',mismatch:'同一版本有不同构建',withdrawn:'版本已撤回',
    pending:data.packageUpdate?'安装包已就绪':'更新已就绪',error:'更新未完成',offline:'未连接主控'};
  const busy=['checking','downloading'].includes(data.state);
  $('auto').disabled=!data.runtime;
  $('version').textContent=`版本 ${data.version} · ${data.runtime?'基础环境 '+data.runtime:'源码运行'}`;
  const label=!data.runtime?'源码运行，不提供自动更新':data.paused?'已暂停下载':labels[data.state]||'更新状态未知';
  const full=data.state==='runtime',missing=full&&!data.canInstall&&!data.installerUrl;
  const target=data.state==='downloading'&&data.target?`版本 ${data.target}`:'';
  let message=!data.runtime?'':data.message||target||(data.state==='offline'?'连接主控后可检查更新':'');
  if(missing)message=(data.target?`版本 ${data.target} · `:'')+(message||'请手动获取适用于本机的安装包。');
  if(full&&data.changesTrust)message=[message,'安装公开版后将无法开启开发通道。'].filter(Boolean).join(' ');
  const readyPackage=data.pending&&data.packageUpdate;
  $('autoHint').textContent=data.packageConfirm?'此版本仅自动下载核心，安装包需单独确认。':'优先更新核心。需要完整安装包时自动下载，退出时安装。';
  // Keep byte ticks out of the live status announcement.
  if($('state').textContent!==label)$('state').textContent=label;
  if($('message').textContent!==message)$('message').textContent=message;
  $('state').classList.toggle('warning',['mismatch','withdrawn'].includes(data.state));
  $('state').classList.toggle('error',data.state==='error');
  $('message').classList.toggle('warning',full&&!!message);
  renderProgress(data);
  const checking=command('check');
  checking.textContent=data.state==='downloading'&&!data.verifying?(data.paused?'继续下载':'暂停下载'):'检查更新';
  checking.disabled=!data.runtime||data.state==='checking'||data.state==='offline'||data.state==='downloading'&&data.verifying;
  checking.onclick=()=>send(data.state==='downloading'?(data.paused?'resume':'pause'):'check');
  $('previous').textContent=data.previous?`版本 ${data.previous} · 恢复后下次启动生效`:'本机暂无可恢复的版本';
  command('rollback').onclick=()=>send('rollback',data.previous);
  command('rollback').disabled=busy||!data.previous||!!data.pending;
  $('dev').disabled=!data.canDev||busy;
  $('devHint').textContent=data.canDev?'同时接收可信开发版和允许的公开版，优先选择较新版本。':'此安装包仅支持公开版。';
  if($('notes').textContent!==(data.notes||''))$('notes').textContent=data.notes||'';
  $('notes').parentElement.hidden=!data.notes;
  let action;
  if(data.pending)action=['restart',data.packageUpdate?'更新并重启':'重启客户端'];
  else if(data.state==='runtime'){
    if(data.canInstall)action=['download','下载完整安装包'];
    else if(data.installerUrl)action=['installer','获取安装包'];
  }else if(['available','mismatch'].includes(data.state)&&data.target)action=['download','下载更新'];
  $('next').hidden=!action;
  if(action){
    const version=data.pending||data.target;
    const prefix=data.pending&&!readyPackage?'下次启动生效 · ':'版本 ';
    const size=full&&data.packageBytes?` · ${(data.packageBytes/1048576).toFixed(1)} MB`:'';
    $('target').textContent=version?prefix+version+size:'客户端安装包';
    $('cancelUpdate').hidden=!data.pending||!data.canCancel;
    $('cancelUpdate').onclick=()=>send('cancel',data.pendingId);
    $('updateAction').textContent=action[1];
    $('updateAction').disabled=busy;
    $('updateAction').onclick=()=>send(action[0],data.pending||data.packageId||undefined);
  }
}
function renderKeys(){
  for(const button of document.querySelectorAll('[data-key]')){
    const active=recording===button;
    button.setAttribute('aria-pressed',String(active));
    if(active){button.textContent='请按组合键…';continue}
    const names=mac?{CommandOrControl:'⌘',Control:'⌃',Alt:'⌥',Shift:'⇧'}:{CommandOrControl:'Ctrl'};
    const parts=state.keys[button.dataset.key].split('+'),key=parts.pop();
    if(mac&&parts[0]==='CommandOrControl')parts.push(parts.shift());
    button.replaceChildren(...[...parts,key].map(name=>{
      const kbd=document.createElement('kbd');kbd.textContent=names[name]||name;return kbd;
    }));
  }
  $('keyWarning').textContent=state.keyWarning||'';
  $('keyWarning').hidden=!state.keyWarning;
}
function setupChoices(rules){
  for(const el of document.querySelectorAll('main select:not(#display,#updateOrigin,#syncWhich)')){
    el.replaceChildren(...rules.options[el.id].map(([value,label,macLabel])=>{
      const suffix=el.id==='duration'&&value===rules.defaults.duration?'（默认）':'';
      return new Option((mac&&macLabel||label)+suffix,value);
    }));
  }
}
function render(data){
  const previous=state;
  state=data;
  colors();
  if(!previous||previous.display!==data.display||JSON.stringify(previous.displays)!==JSON.stringify(data.displays)){
    const options=[...preferences.options.display,...data.displays];
    if(!options.some(([id])=>id===data.display))options.push([data.display,'已断开，暂用主屏']);
    $('display').replaceChildren(...options.map(([id,label])=>new Option(label,id)));
  }
  for(const el of preferenceInputs){
    if(el.type==='checkbox')el.checked=data[el.id]??data.update[el.id];
    else el.value=data[el.id];
  }
  const ui=data.surface;
  const kind=ui?.builtin?'内置版':ui?.development?'开发版':'公开版';
  $('surfaceStatus').textContent=ui?[`公共界面：${kind}`,ui.changed&&'请重开设置',
    ui.frameChanged&&'请刷新工作区'].filter(Boolean).join(' · '):'';
  $('startHint').hidden=data.canStart&&!data.startHint;
  $('startHint').textContent=data.startHint||'安装客户端后可用';
  $('start').disabled=!data.canStart;
  $('background').disabled=!data.canStart||!data.start;
  for(const id of ['completed','failed','waiting'])$(id).disabled=!data.notices;
  $('targetedNoticeHint').hidden=!data.targetedNotices;
  $('screen').dataset.corner=data.position;
  workspaceUI?.render(data.workspaces);
  syncUI?.render(data.sync);
  const sync=data.sync;
  $('appearanceSync').hidden=!sync;
  $('appearanceHint').textContent=!sync?'聊天和设置窗口使用同一主题。':
    !sync.source?`外观同步由「${sync.sourceName}」管理。`:
    sync.enabled&&sync.groups.appearance?'外观会与勾选此项的其他设备双向同步。':'外观只影响这台电脑。';
  renderUpdate(data.update);renderKeys();navigation.update(data);
}
async function send(name,value,onError=message=>feedback(message,true)){
  try{
    const result=await settings.change(name,value);
    render(result.state);
    if(result.error){onError(result.error);return false}
    if(result.message)feedback(result.message);
    return true;
  }catch{
    if(state)render(state);
    onError('未能保存设置，请重试。');return false;
  }
}
function stopRecording(){
  if(!recording)return;
  recording=null;settings.recording(false);renderKeys();
}
for(const button of document.querySelectorAll('[data-theme]'))button.onclick=()=>send('appearance',button.dataset.theme);
for(const button of document.querySelectorAll('[data-command]'))button.onclick=()=>send(button.dataset.command);
for(const el of preferenceInputs)el.onchange=()=>send(el.id,el.type==='checkbox'?el.checked:el.id==='duration'?Number(el.value):el.value);
for(const button of document.querySelectorAll('[data-key]')){
  button.onclick=()=>{
    if(recording===button)return stopRecording();
    button.focus();recording=button;settings.recording(true);renderKeys();
  };
  button.onblur=()=>{if(recording===button)stopRecording()};
}
window.addEventListener('keydown',event=>{
  if(!recording||event.isComposing)return;
  if(event.key==='Tab'){stopRecording();return}
  event.preventDefault();
  if(event.repeat||['Shift','Alt','Meta','Control'].includes(event.key))return;
  const key=recording.dataset.key;
  stopRecording();
  if(event.key!=='Escape')void send('shortcut',{key,code:event.code,control:event.ctrlKey,meta:event.metaKey,alt:event.altKey,shift:event.shiftKey});
});
frame();colors();scheme.onchange=colors;
settings.load().then(data=>{
  preferences=data.preferences;
  setupChoices(preferences);
  // A signed UI may arrive before the core that implements workspace actions.
  const catalog={...data.catalog,local:data.catalog.local.filter(item=>
    (data.workspaces||!['workspaces','cache'].includes(item.id))&&(data.sync||item.id!=='sync'))};
  if(data.sync)syncUI=settingsSync(send);
  $('appearanceSync').onclick=()=>navigation.open({section:'sync'});
  navigation=settingsNavigation(settings,stopRecording,()=>!!recording,catalog,(section,remote)=>workspaceUI?.select(section,remote));
  if(data.workspaces)workspaceUI=settingsWorkspaces(send,bytes,()=>navigation.open({section:catalog.updateSection}));
  settings.onChange(render);
  settings.onSection(navigation.open);
  render(data);
  navigation.open(data.initialSection||{section:data.catalog.initialSection});
}).catch(()=>feedback('无法读取本机设置，请重新打开窗口。',true))
  .finally(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
    root.classList.add('settings-ready');
    settings.window('painted');
  })));
