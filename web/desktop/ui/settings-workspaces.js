'use strict';
// Local file surface only. Keep the catalog, origins and profile form out of controller routes.
function settingsWorkspaces(send,bytes,openAbout){
  const get=id=>document.getElementById(id);
  const icons=new Map(Array.from(get('navIcons').content.children,svg=>[svg.dataset.icon,svg]));
  const icon=id=>(icons.get(id)||icons.get('server')).cloneNode(true);
  const dialog=get('workspaceDialog'),form=dialog.querySelector('form'),accept=get('workspaceSubmit');
  const source=get('updateOrigin');
  let data,previous;
  const find=origin=>data.items.find(item=>item.origin===origin);
  const status=item=>item.expired?'登录已失效':item.online?'在线':'未连接';
  const invoke=(action,origin='')=>send('workspace',{action,origin});
  function node(tag,cls='',text=''){
    const el=document.createElement(tag);el.className=cls;el.textContent=text;return el;
  }
  function button(label,action,item,click){
    const el=node('button','',label);el.type='button';el.dataset.workspaceAction=action;
    el.setAttribute('aria-label',label+' · '+item.name);
    el.onclick=click||(()=>invoke(action,item.origin));return el;
  }
  function mark(id,tag='span'){
    const el=node(tag,'workspace-mark');el.append(icon(id));return el;
  }
  for(const [id,name] of Object.entries({briefcase:'工作',home:'日常',flask:'测试',layers:'项目',server:'服务器'})){
    const label=mark(id,'label'),input=node('input');
    input.type='radio';input.name='icon';input.value=id;input.setAttribute('aria-label',name);
    label.title=name;label.prepend(input);get('workspaceMarks').append(label);
  }
  function question(title,detail,label,action,item){
    const edit=action==='edit';
    get('workspaceQuestion').textContent=title;
    get('workspaceDetail').textContent=detail;
    get('workspaceProfile').hidden=!edit;
    get('workspaceError').textContent='';
    accept.textContent=label;
    if(edit){
      get('workspaceName').value=item.name;
      form.elements.icon.value=item.icon;
      get('workspaceAuto').checked=item.autoConnect;
      get('workspaceKeep').checked=item.keepAlive;
    }
    form.onsubmit=async e=>{
      e.preventDefault();
      if(accept.disabled)return;
      if(action==='choose'){
        dialog.close();openAbout();source.focus();return;
      }
      const value={action,origin:item?.origin||''};
      if(edit)Object.assign(value,{name:get('workspaceName').value.trim(),icon:form.elements.icon.value,
        autoConnect:get('workspaceAuto').checked,keepAlive:get('workspaceKeep').checked});
      get('workspaceError').textContent='';
      accept.disabled=get('workspaceCancel').disabled=get('workspaceProfile').disabled=true;
      const ok=await send('workspace',value,message=>{get('workspaceError').textContent=message});
      accept.disabled=get('workspaceCancel').disabled=get('workspaceProfile').disabled=false;
      if(ok)dialog.close();
      else if(edit)get('workspaceName').focus();
    };
    dialog.showModal();
    if(edit)get('workspaceName').focus();
  }
  get('workspaceCancel').onclick=()=>dialog.close();
  dialog.oncancel=e=>{if(accept.disabled)e.preventDefault()};
  function changeSource(item){
    if(!item||item.expired||item.origin===data.source||!data.canChangeSource)return;
    question('更换客户端更新来源？',`「${item.name}」\n${item.origin}\n\n客户端将从这台主控检查、下载更新和获取公共界面。不会切换工作区、改变开发通道或关联本机节点。`,'确认更换','source',item);
  }
  source.onchange=()=>{
    const next=find(source.value);
    source.value=data.source||''; // Keep the committed source until confirmation and save succeed.
    changeSource(next);
  };
  function clear(item){
    const name=item?`「${item.name}」`:'全部';
    const scope=item?`${item.origin}\n\n`:'包括客户端公共界面的磁盘缓存。';
    question(`清理${name}缓存？`,`${scope}保留登录、配置、草稿和未发送附件。再次打开页面时，部分资源需要重新下载。`,'清理','clearCache',item);
  }
  function manage(item){
    const menu=node('div','workspace-menu'),more=button('管理','more',item);
    menu.popover='auto';more.popoverTargetElement=menu;more.onclick=null;
    more.title='管理 '+item.name;more.replaceChildren(icon('more'));
    const currentSource=item.origin===data.source,locked=currentSource&&!data.canChangeSource;
    function option(text,action,click,disabled=false){
      const el=button(text,action,item,()=>{menu.hidePopover();return click()});
      el.disabled=disabled;menu.append(el);
    }
    option('编辑名称与连接选项','edit',()=>question('编辑主控',item.origin,'保存','edit',item));
    option(currentSource?'当前客户端更新来源':'设为客户端更新来源','source',()=>changeSource(item),currentSource||!data.canChangeSource||item.expired);
    if(!item.expired)option('退出此主控的登录','logout',()=>invoke('logout',item.origin));
    option('移除主控','remove',()=>{
      if(currentSource&&data.items.length>1){
        question('请先更换更新来源',`「${item.name}」正在为本机提供客户端更新。移除前，请先选择另一台主控。`,'去选择','choose');
      }else return invoke('remove',item.origin);
    },locked);
    if(locked)menu.append(node('small','','请先完成当前客户端更新。'));
    const slot=node('div','workspace-options');slot.append(more,menu);return slot;
  }
  function identity(item,description,manager=false){
    const cell=node('div','workspace-identity'),line=node('div','workspace-title');
    line.append(node('strong','',item.name));
    if(item.origin===data.current)line.append(node('span','workspace-tag','本窗口'));
    if(manager&&item.origin===data.source)line.append(node('span','workspace-tag source','更新来源'));
    if(manager&&item.unread>0)line.append(node('span','workspace-tag unread',`${item.unread} 未读`));
    cell.append(line,node('small',description===item.origin?'origin':'',description));
    return cell;
  }
  function activate(item){return button(item.online?'打开':item.expired?'重新登录':'连接','activate',item)}
  function managerRow(item){
    const row=node('div','workspace-row'),meta=node('small','workspace-meta');
    const info=[item.version&&`版本 ${item.version}`,item.autoConnect&&'启动时连接',item.keepAlive&&'后台在线'];
    meta.textContent=info.filter(Boolean).join(' · ');
    const actions=node('div','workspace-actions');
    if(data.items.length>1&&item.online){
      const key=item.detached?'merge':'split',toggle=button(item.detached?'合并':'分离',key,item);
      toggle.prepend(icon(key));actions.append(toggle);
    }
    actions.append(activate(item));
    row.append(mark(item.icon),identity(item,item.origin,true),node('span','workspace-status '+(item.expired?'warning':item.online?'online':''),status(item)),
      manage(item),meta,actions);
    return row;
  }
  function versionRow(item){
    const row=node('div','row workspace-entry');
    const info=[item.version?`主控版本 ${item.version}`:'暂无版本信息',item.latest&&`可更新至 ${item.latest}`,!item.online&&status(item)];
    row.append(mark(item.icon),identity(item,info.filter(Boolean).join(' · ')),
      item.online?button(item.latest?'查看更新':'查看版本','version',item):activate(item));
    return row;
  }
  const size=value=>Number.isFinite(value)?bytes(value):'暂未统计';
  function cacheRow(item){
    const row=node('div','row workspace-entry');
    row.append(mark(item.icon),identity(item,item.origin),node('span','cache-size',size(item.cacheBytes)),button('清理','clearCache',item,()=>clear(item)));
    return row;
  }
  function list(id,build){
    const rows=data.items.map(build);
    if(!rows.length)rows.push(node('p','workspace-empty','尚未添加主控'));
    get(id).replaceChildren(...rows);
  }
  function renderCache(){
    const {items,publicBytes}=data;
    const hosts=items.reduce((sum,item)=>sum+(item.cacheBytes??NaN),0);
    const total=hosts+(publicBytes??NaN);
    get('cacheTotal').textContent=size(total);
    get('clearAllCache').disabled=!items.length&&total===0;
    get('workspaceBytes').textContent='主控缓存 '+size(hosts);
    get('publicBytes').textContent='公共界面 '+size(publicBytes);
    get('workspaceBar').style.width=(total?100*hosts/total:0)+'%';
    get('publicBar').style.width=(total?100*publicBytes/total:0)+'%';
    list('cacheList',cacheRow);
  }
  function renderAbout(){
    const current=find(data.source);
    get('sourceRow').hidden=!data.items.length;
    source.disabled=!data.canChangeSource;
    const options=data.items.map(item=>{
      const option=new Option(item.name+(item.online?'':' · '+status(item)),item.origin);
      option.disabled=item.expired;return option;
    });
    if(!current)options.unshift(new Option('请选择更新来源',''));
    source.replaceChildren(...options);source.value=current?.origin||'';
    get('sourceStatus').textContent=current?`${current.origin} · ${status(current)}`:'未选择主控';
    get('sourceHint').textContent=!data.canChangeSource?'当前更新完成后才能更换来源。':current&&!current.online?
      '来源不可用时，不会自动切换到其他主控。':'客户端更新和公共界面使用同一来源。';
    get('connectSource').hidden=!current||current.online;
    get('connectSource').onclick=current?()=>invoke('activate',current.origin):null;
    get('legacyVersion').hidden=true;
    get('workspaceVersions').hidden=false;
    list('versionList',versionRow);
  }
  function render(snapshot){
    // Updater byte ticks should not interrupt an open menu or a keyboard selection.
    const key=JSON.stringify(snapshot);
    if(previous===key)return;
    data=snapshot;previous=key;
    const owner=find(data.current),device=find(data.deviceOrigin);
    get('workspaceScope').hidden=!owner;
    if(owner){
      const title=`${owner.name} · 设置`;
      document.title=title;
      document.querySelector('header h1').textContent=title;
      get('hostGroup').textContent=`主控 · ${owner.name}`;
      get('scopeName').textContent=owner.name;
      get('scopeOrigin').textContent=owner.origin;
      get('workspaceScope').title=owner.origin;
      get('prereleaseLabel').textContent=`「${owner.name}」接收测试版`;
    }
    list('workspaceList',managerRow);
    get('deviceName').textContent=device?`已关联「${device.name}」`:owner?`未关联主控 · 可关联到「${owner.name}」`:'未关联主控';
    get('pairDevice').hidden=!!device||!owner;
    get('pairDevice').disabled=!owner?.online;
    get('pairDevice').onclick=()=>invoke('pair',data.current);
    renderAbout();renderCache();
  }
  function select(section,remote){
    if(dialog.open)dialog.close();
    get('scopeLabel').textContent=remote?'正在编辑主控':'本机设置 · 当前窗口';
    if(section==='cache'){
      if(document.hasFocus())invoke('cacheSizes');
      else window.addEventListener('focus',()=>{if(!get('cache').hidden)invoke('cacheSizes')},{once:true});
    }
  }
  get('addWorkspace').onclick=()=>invoke('add');
  get('clearAllCache').onclick=()=>clear();
  get('measureCache').onclick=()=>invoke('cacheSizes');
  return {render,select};
}
