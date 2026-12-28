'use strict';
function settingsNavigation(api,stopRecording,isRecording,catalog,sectionChanged){
  const get=id=>document.getElementById(id);
  const root=document.documentElement,sidebar=get('sidebar'),toggle=get('navToggle'),grip=get('divider');
  const nav=sidebar.querySelector('nav'),main=document.querySelector('main');
  const query=get('query'),results=get('matches'),compact=matchMedia('(max-width:704px)');
  const panels=new Map(catalog.controller.map(item=>[item.id,item]));
  const indexed=catalog.controller.find(item=>item.indexed);
  const icons=new Map(Array.from(get('navIcons').content.children,svg=>[svg.dataset.icon,svg]));
  const buttons=new Map();
  function add(item,host){
    if(item.parent)return;
    const button=document.createElement('button'),label=document.createElement('span');
    button.dataset.section=item.id;button.dataset.terms=item.terms||'';
    if(host)button.dataset.host='';else get(item.id).setAttribute('aria-label',item.title);
    if(item.pageTitle)button.dataset.pageTitle='';
    label.textContent=item.title;
    button.append((icons.get(item.icon)||icons.get('controls')).cloneNode(true),label);
    nav.insertBefore(button,host?results:get('hostGroup'));
    buttons.set(item.id,button);
  }
  for(const item of catalog.local)add(item,false);
  for(const item of catalog.controller)add(item,true);
  const items=Array.from(buttons.values());
  const updateAction=get('legacyVersion').querySelector('button');
  let legacy=false,current=catalog.initialSection,drawer=false,collapsed=false,customWidth,link,availability='idle',index=[],tick;
  const isRemote=()=>panels.has(current);
  function layout(){
    const active=isRemote()&&!drawer&&link?.state==='online';
    const rect=main.getBoundingClientRect();
    api.layout(active?{x:rect.x,y:rect.y}:null);
  }
  function resize(){
    const narrow=compact.matches,shown=narrow?drawer:!collapsed;
    const limit=Math.min(330,Math.floor(innerWidth*.31));
    const width=Math.min(limit,Math.max(156,customWidth||Math.min(218,Math.max(168,Math.round(innerWidth*.161)))));
    document.body.style.setProperty('--rail',width+'px');
    root.classList.toggle('collapsed',!shown);
    sidebar.inert=!shown;get('shade').hidden=!drawer;
    toggle.setAttribute('aria-expanded',String(shown));
    toggle.title=shown?'收起导航':'展开导航';toggle.setAttribute('aria-label',toggle.title);
    grip.setAttribute('aria-valuemin','156');grip.setAttribute('aria-valuenow',String(width));grip.setAttribute('aria-valuemax',String(limit));
    layout();
  }
  function showNav(open){
    if(compact.matches)drawer=open;else collapsed=!open;
    resize();
    if(drawer)query.focus();
  }
  toggle.onclick=()=>showNav(sidebar.inert);
  api.onToggle(toggle.onclick);
  get('shade').onclick=()=>showNav(false);
  let drag;
  grip.onpointerdown=e=>{
    if(e.button!==0)return;
    drag={x:e.clientX,width:sidebar.offsetWidth};grip.setPointerCapture(e.pointerId);grip.classList.add('dragging');e.preventDefault();
  };
  function adjust(width){customWidth=width?Math.min(Math.floor(innerWidth*.31),330,Math.max(156,width)):0;resize()}
  grip.onpointermove=e=>{if(drag&&grip.hasPointerCapture(e.pointerId))adjust(drag.width+e.clientX-drag.x)};
  grip.onlostpointercapture=()=>{drag=null;grip.classList.remove('dragging')};
  grip.ondblclick=()=>adjust(0);
  grip.onkeydown=e=>{
    if(e.key==='Enter')return adjust(0);
    if(!['ArrowLeft','ArrowRight'].includes(e.key))return;
    e.preventDefault();adjust(sidebar.offsetWidth+(e.key==='ArrowLeft'?-12:12));
  };
  window.addEventListener('resize',()=>{if(!compact.matches)drawer=false;resize()});
  new ResizeObserver(layout).observe(main);
  function filter(){
    const terms=query.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches=source=>terms.every(t=>source.toLowerCase().includes(t));
    for(const button of items){
      const panel=get(button.dataset.section);
      button.hidden=button.hasAttribute('data-host')&&!link||legacy&&button.dataset.section==='notification-management'||!matches([button.textContent,button.dataset.terms,panel?.textContent||''].join(' '));
    }
    results.replaceChildren();
    if(terms.length&&link&&indexed)for(const [path,title,hint] of index){
      if(!matches([path,title,hint].join(' ')))continue;
      const row=document.createElement('button');row.type='button';row.title=path;row.textContent=title;
      const desc=document.createElement('small');desc.textContent=path;row.append(desc);
      row.onclick=()=>open({section:indexed.id,setting:path});results.append(row);
    }
    get('localGroup').hidden=!items.some(b=>!b.hidden&&!b.hasAttribute('data-host'));
    get('hostGroup').hidden=!results.childElementCount&&!items.some(b=>!b.hidden&&b.hasAttribute('data-host'));
    get('empty').hidden=!get('hostGroup').hidden||!get('localGroup').hidden;
  }
  function display(id){
    main.inert=false;
    for(const panel of main.children)panel.hidden=panel.id!==id;
    main.scrollTop=0;
  }
  api.onDisplay(section=>{if(current===section&&isRemote())display('host')});
  function open(route){
    const {section,setting=''}=legacy&&route.section==='notification-management'?{section:'notifications'}:route;
    const panel=panels.get(section);
    const button=buttons.get(panel?.parent||section);
    if(!button)return;
    stopRecording();get('feedback').hidden=true;
    query.value='';filter();current=section;
    for(const b of items){
      if(b===button)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');
    }
    if(!isRemote())display(current);
    else if(link?.state!=='online'||availability!=='ready')display('host');
    else if(get('host').hidden)main.inert=true;
    const title=button.hasAttribute('data-page-title')&&get('workspaceScope').hidden?document.title:button.textContent;
    get('sectionTitle').textContent=panel?.heading||title;
    if(drawer)showNav(false);
    if(!sidebar.inert)button.scrollIntoView({block:'nearest'});
    sectionChanged(current,isRemote());
    api.select({section,setting});layout();
  }
  for(const button of items)button.onclick=()=>open({section:button.dataset.section});
  for(const button of document.querySelectorAll('[data-jump]'))button.onclick=()=>open({section:button.dataset.jump,setting:button.dataset.path});
  function showConnection(){
    clearTimeout(tick);
    const online=link?.state==='online',failed=availability==='error',expired=link?.state==='expired';
    const label=({idle:'正在连接',connecting:'正在连接',online:'主控已连接',restarting:'主控重启中',offline:'网络已断开',retrying:'主控连接中断',expired:'登录已失效'})[link?.state]||'未登录';
    const seconds=Math.max(0,Math.ceil(((link?.retryAt||0)-Date.now())/1000));
    const connection=get('connection');
    connection.hidden=!link;connection.dataset.online=String(online);connection.disabled=online||expired;
    connection.querySelector('span').textContent=label;
    connection.title=online||expired?label:'立即重连';
    if(isRemote()&&(!online||failed))display('host');
    get('placeholder').hidden=online&&availability==='ready';
    get('linkTitle').textContent=online?(failed?'设置未能载入':'正在打开设置…'):label;
    get('linkHint').textContent=online?(failed?'可以重试加载，本机设置仍可使用。':''):expired?'请在主窗口重新登录。':seconds?`${seconds} 秒后重连`:'本机设置仍可使用。';
    get('retry').hidden=expired||!link||online&&!failed;
    get('retry').textContent=online?'重新载入':'立即重连';
    if(seconds&&!online)tick=setTimeout(showConnection,Math.min(1000,Math.max(60,link.retryAt-Date.now()-(seconds-1)*1000)));
  }
  function update(data){
    const was=link;link=data.controller;
    if(!link&&was){index=[];availability='idle';if(isRemote())open({section:catalog.initialSection})}
    const old=legacy;
    legacy=data.workspaces?.items.find(item=>item.origin===data.workspaces.current)?.legacy===true;
    if(!was||!link||old!==legacy)filter();
    showConnection();layout();
    get('controllerVersion').hidden=data.workspaces?!data.workspaces.items.length:!link;
    for(const name of ['prerelease','packages'])get(name).hidden=!link;
    if(link&&!data.workspaces){
      get('serverVersion').textContent=[link.version&&'版本 '+link.version,link.updating?'正在更新…':link.latest&&'可更新至 '+link.latest].filter(Boolean).join(' · ')||'暂无版本信息';
      updateAction.textContent=link.latest?'查看主控更新':'主控版本';
    }
    const upgrade=!!data.update.pending||['available','mismatch','runtime','downloading'].includes(data.update.state)||!!link?.latest||!!data.workspaces?.items.some(item=>item.latest);
    buttons.get(catalog.updateSection).classList.toggle('upgrade',upgrade);
  }
  query.oninput=()=>{filter();nav.scrollTop=0};
  function focusSearch(){showNav(true);query.focus();query.select()}
  document.addEventListener('keydown',e=>{
    if(e.isComposing||e.defaultPrevented||isRecording()||get('workspaceDialog').open)return;
    const mod=e.ctrlKey||e.metaKey;
    if(mod&&e.code==='KeyF'){e.preventDefault();focusSearch();return}
    if(settingsToggle(e)){e.preventDefault();showNav(sidebar.inert);return}
    if(e.key==='Escape'&&query.value){query.value='';filter();return}
    if(e.key==='Escape'&&drawer){showNav(false);toggle.focus();return}
    if(!sidebar.contains(e.target))return;
    const list=Array.from(nav.querySelectorAll('button:not([hidden])'));
    if(e.key==='Enter'&&e.target===query)list[0]?.click();
    if(!['ArrowUp','ArrowDown'].includes(e.key)||!list.length)return;
    e.preventDefault();const pos=list.indexOf(e.target);
    list[pos===-1?(e.key==='ArrowDown'?0:list.length-1):(pos+(e.key==='ArrowDown'?1:-1)+list.length)%list.length].focus();
  });
  get('connection').onclick=get('retry').onclick=()=>api.retry();
  api.onHost(state=>{availability=state;showConnection()});
  api.onIndex(rows=>{index=rows;filter()});
  resize();
  return {open,update};
}
