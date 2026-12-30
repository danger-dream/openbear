'use strict';
function settingsSync(send){
  const get=id=>document.getElementById(id);
  const dialog=get('syncDialog'),master=get('syncEnabled'),now=get('syncNow');
  const invoke=(action,options={})=>send('sync',{action,...options});
  let current,lastDevices;
  function ask(title,detail,label,run){
    get('syncQuestion').textContent=title;
    get('syncDetail').textContent=detail;
    const accept=get('syncConfirm');accept.textContent=label;
    accept.onclick=()=>{dialog.close();run()};
    dialog.showModal();
  }
  get('syncCancel').onclick=()=>dialog.close();
  const enable=enabled=>invoke('enable',{enabled});
  master.onchange=()=>enable(master.checked);
  now.onclick=()=>{
    now.disabled=true;
    return current.enabled?invoke('now'):enable(true);
  };
  get('syncSource').onclick=()=>ask('改用当前主控同步客户端偏好？',
    `外观、通用设置、快捷键和通知将改由「${current.name}」同步。将优先使用这里已保存的值。各主控的站点和布局仍然独立。`,
    '切换来源',()=>invoke('source'));
  const inputs=new Map(),which=get('syncWhich');
  which.onchange=()=>renderDevices(current);
  function renderDevices({enabled,devices,deviceName,deviceId,status,name}){
    const self=devices.find(d=>d.id===deviceId)||{id:deviceId,name:deviceName,platform:settings.platform};
    const rows=[self,...devices.filter(d=>d.id!==deviceId)];
    const local=enabled&&inputs.get(which.value).checked;
    const key=JSON.stringify([rows,which.value,local,status]);if(key===lastDevices)return;
    lastDevices=key;
    get('syncHub').textContent=name;
    let count=0;
    get('syncDevices').replaceChildren(...rows.map((device,i)=>{
      const on=i?device.groups?.includes(which.value):local;
      if(on)count++;
      const row=document.createElement('div'),text=document.createElement('span'),hint=document.createElement('small');
      const line=document.createElement('span');
      const mode=!i&&on&&status!=='ok'?'wait':on===undefined?'unknown':on?'on':'off';
      line.dataset.mode=mode;line.className='sync-link';
      line.textContent=({on:'双向同步',off:'不同步',unknown:'待确认',wait:'待同步'})[mode];
      row.className='sync-device';text.textContent=device.name+(i?'':' · 本机');
      const os={win32:'Windows',linux:'Linux',darwin:'macOS',ios:'iOS',android:'Android'}[device.platform]||'其他设备';
      hint.textContent=os+(device.lastSyncAtMs?' · '+new Date(device.lastSyncAtMs).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}):'');
      hint.title='上次同步时间';text.append(hint);
      const icon=['ios','android'].includes(device.platform)?'phone':'laptop';
      row.append(line,get('navIcons').content.querySelector(`[data-icon="${icon}"]`).cloneNode(true),text);
      if(i){
        const stop=document.createElement('button');stop.textContent='停止同步';
        stop.setAttribute('aria-label','停止同步 · '+device.name);
        stop.onclick=()=>ask('停止「'+device.name+'」的全部同步？','保留这台设备上的设置，其他设备继续同步。要重新加入，请在该设备上开启同步。',
          '停止同步',()=>invoke('stop',{targetId:device.id}));
        row.append(stop);
      }
      return row;
    }));
    get('syncParticipants').textContent=`${count} 台参与`;
    get('syncExplanation').textContent=!local?'本机不上传也不接收这项设置。其他设备照常同步。':count>1?
      '任一参与设备修改后，主控会同步给其余参与设备。离线设备重新连接后更新。':'本机与主控双向同步。在其他设备勾选这项设置即可加入。';
  }
  for(const [group,name,detail] of [
    ['sites','快捷站点','名称、网址、图标、打开方式和保留页面状态选项'],
    ['navigation','导航排序与收纳','快捷栏顺序、收到「更多」的入口及其顺序'],
    ['layout','会话布局','左侧最近或目录视图、右侧概览和各区块的展开状态'],
    ['appearance','外观','浅色、深色或跟随系统'],
    ['general','通用设置','关闭窗口的行为、是否记住窗口布局'],
    ['keys','快捷键','唤起窗口、新建会话和打开设置'],
    ['notifications','通知偏好','提醒类型、弹出位置和停留时间'],
  ]){
    const label=document.createElement('label'),input=document.createElement('input');
    const text=document.createElement('span'),hint=document.createElement('small');
    input.type='checkbox';input.dataset.syncGroup=group;input.setAttribute('aria-label',name);
    which.add(new Option(name,group));
    input.onchange=()=>{which.value=group;invoke('category',{group,enabled:input.checked})};
    text.textContent=name;hint.textContent=detail;text.append(hint);label.append(input,text);
    get(inputs.size<3?'workspaceChoices':'clientChoices').append(label);inputs.set(group,input);
  }
  function render(data){
    if(!data)return;
    current=data;master.checked=data.enabled;
    const status=get('syncStatus');status.dataset.status=data.status;status.textContent=data.message;
    get('syncHost').textContent='开启后，本机会自动上传和接收下方勾选的内容。';
    get('syncSourceRow').hidden=!data.multiple&&data.source;
    get('syncSourceName').textContent=data.sourceName;
    get('syncSource').hidden=data.source;
    let count=0,total=0;
    for(const [group,input] of inputs){
      input.disabled=!data.source&&get('clientChoices').contains(input);
      input.checked=!input.disabled&&data.groups[group];
      if(!input.disabled)total++;
      if(input.checked)count++;
    }
    get('syncCount').textContent=`已选 ${count} / ${total}`;
    const busy=data.status==='busy';
    now.disabled=busy||!count;
    now.textContent=busy?'同步中…':data.enabled?'立即同步':'开启并同步';
    now.classList.toggle('primary',!data.enabled&&!!count);
    if(!count&&!busy&&['off','ok'].includes(data.status))status.textContent='请至少选择一项同步内容。';
    renderDevices(data);
  }
  return {render};
}
