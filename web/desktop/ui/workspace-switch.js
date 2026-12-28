'use strict';
(()=>{
  const frame=window.nativeFrame;
  if(!frame?.onWorkspaces||frame.child||frame.viewer||frame.desktop)return;
  const paths={
    briefcase:'M3 7h18v13H3z M8 7V4h8v3 M3 12q9 4 18 0 M12 13v2',
    home:'M3 10l9-7 9 7v11h-7v-7h-4v7H3z',flask:'M9 3h6 M10 3v7L4 20h16l-6-10V3 M8 14h8',
    layers:'M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5',
    server:'M3 3h18v7H3z M3 14h18v7H3z M7 6.5h1 M7 17.5h1',
    bell:'M6 10a6 6 0 0 1 12 0q0 4 2 7H4q2-3 2-7 M10 20q2 2 4 0',
    split:'M12 4H4v16h16v-8 M15 3h6v6 M21 3l-9 9',merge:'M3 4h18v16H3z M3 9h18 M10 9v11',
    plus:'M12 5v14 M5 12h14',manage:'M4 7h5m4 0h7 M4 17h8m4 0h4 M9 5h4v4H9z M12 15h4v4h-4z',
    check:'M4 12l5 5L20 6',expand:'M8 9l4-4 4 4 M8 15l4 4 4-4',
  };
  const style=new CSSStyleSheet();
  style.replaceSync(`
    :host{display:block;min-width:0;flex:none;-webkit-app-region:no-drag;color:var(--ob-text,CanvasText);font:var(--ob-size-control,13px)/var(--ob-line-control,20px) var(--ob-font-ui,sans-serif)}
    :host(.obd-spaces){max-height:clamp(122px,31vh,260px);margin:0 10px 8px 0;border-bottom:1px solid var(--ob-border);padding-bottom:8px;overflow:auto;scrollbar-width:thin}
    :host(.obd-label){flex:1}
    :host(.obd-workspace-menu){position:fixed;inset:auto;margin:0;padding:6px;box-sizing:border-box;width:min(294px,100vw - 16px);overflow:auto;overscroll-behavior:contain;background:var(--ob-surface,Canvas);color:var(--ob-text,CanvasText);border:1px solid var(--ob-border-strong);border-radius:12px;box-shadow:var(--ob-shadow-popover);scrollbar-width:thin}
    :host(.obd-workspace-menu:not(:popover-open)){display:none}
    .menu-title{display:flex;justify-content:space-between;color:var(--ob-text-muted);padding:6px 10px;font-size:var(--ob-size-caption,12px)}
    .menu-item{display:flex;align-items:center;margin:2px 0;border-radius:8px}
    .menu-item:not(.hot):hover{background:var(--ob-chat-hover,var(--ob-hover))}
    .menu-item button:first-child{flex:1;min-width:0;background:none}
    .menu-item.hot small{color:var(--ob-text-subtle)}
    .menu-item .content{display:grid;gap:1px;flex:1;min-width:0}.content span.label{font-weight:var(--ob-weight-title,600);white-space:normal;overflow-wrap:anywhere}
    .menu-item .action{width:34px;flex:none;margin-right:5px;justify-content:center;color:var(--ob-text-subtle)}
    .menu-item .action:hover{color:var(--ob-text);background:var(--ob-border)}
    hr{border:0;border-top:1px solid var(--ob-border);margin:6px 2px}
    .hint{display:block;padding:4px 9px;color:var(--ob-text-muted)}
    button{display:flex;align-items:center;gap:8px;border:0;border-radius:8px;position:relative;min-height:34px;background:none;color:inherit;cursor:pointer;font:inherit;text-align:left;padding:4px 9px;box-sizing:border-box;width:100%;-webkit-app-region:no-drag}
    button:hover{background:var(--ob-chat-hover,var(--ob-hover))}button:focus-visible{outline:2px solid var(--ob-blue);outline-offset:-2px}
    svg{flex:none;width:16px;height:16px;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;fill:none;stroke-width:1.7}
    .hot{background:var(--ob-border);font-weight:var(--ob-weight-medium,500)}
    .mute{color:var(--ob-text-subtle)}.label{white-space:nowrap;text-overflow:ellipsis;overflow:hidden;min-width:0}
    .head{display:flex;justify-content:space-between;align-items:center;padding-left:9px;color:var(--ob-text-muted);font-size:var(--ob-size-caption,12px)}
    .head div{display:flex}.head button,.bell{width:32px;padding:0;justify-content:center}.bell{height:36px}
    .name{font-size:var(--ob-size-section,16px);font-weight:var(--ob-weight-title,600);gap:5px;padding-inline:9px}
    .list{display:grid;grid-template-columns:minmax(0,1fr);gap:2px}.list button .label{flex:1}.list button[aria-current] .label{white-space:normal;overflow-wrap:anywhere}
    .mark{border-radius:6px;display:grid;place-items:center;width:22px;height:22px;background:var(--ob-blue-soft);color:var(--ob-blue)}
    .home{background:var(--ob-success-soft);color:var(--ob-success)}.flask{background:var(--ob-warning-soft);color:var(--ob-warning)}
    .dot{width:7px;height:7px;border-radius:50%;background:var(--ob-success)}
    small{color:var(--ob-text-muted);font:var(--ob-size-caption,12px)/18px var(--ob-font-ui,sans-serif);white-space:nowrap}
    .badge{background:var(--ob-chat-button-bg,var(--ob-text));color:var(--ob-chat-button-text,var(--ob-bg));font-size:var(--ob-size-caption,12px);border-radius:10px;min-width:18px;line-height:18px;text-align:center}
    .bell .badge{position:absolute;right:-6px;top:-2px;background:var(--ob-danger);color:var(--ob-text-inverse)}
    @media(max-width:760px){button{min-height:40px}.menu-item .action{width:40px}:host(.obd-spaces){max-height:clamp(132px,32vh,220px);margin-right:0}}
    @media(max-width:360px){.name{padding-inline:6px 3px;gap:3px}}`);
  const svg=key=>`<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[key]||paths.server}"/></svg>`;
  const section=className=>{
    const el=document.createElement('div');el.className=className;
    const root=el.attachShadow({mode:'closed'});root.adoptedStyleSheets=[style];
    return {el,root};
  };
  const heading=section('obd-label'),pane=section('obd-spaces'),rail=section('obd-center');
  function button(key,label,action,cls='',id){
    const b=document.createElement('button');b.type='button';b.title=label;b.className=cls;b.setAttribute('aria-label',label);
    if(key)b.innerHTML=svg(key);
    b.addEventListener('click',e=>{
      if(!e.isTrusted)return;
      if(action==='switch')return toggle(b);
      if(menu.el.matches(':popover-open'))menu.el.hidePopover();
      frame.workspace(action,id);
    });
    return b;
  }
  const text=(value,cls='label',tag='span')=>{
    const span=document.createElement(tag);span.className=cls;span.textContent=value;return span;
  };
  const menu=section('obd-workspace-menu');
  menu.el.popover='manual';menu.el.setAttribute('role','group');menu.el.setAttribute('aria-label','切换主控');
  document.body.append(menu.el);
  let state,previous,anchor,brand;
  function position(){
    const rect=anchor.getBoundingClientRect();
    const top=Math.min(rect.bottom+6,Math.max(8,innerHeight-220));
    menu.el.style.top=top+'px';menu.el.style.maxHeight=(innerHeight-top-8)+'px';
    menu.el.style.left=Math.min(Math.max(8,rect.left-4),Math.max(8,innerWidth-menu.el.offsetWidth-8))+'px';
  }
  function toggle(target){
    if(menu.el.matches(':popover-open'))return menu.el.hidePopover();
    anchor=target;
    menu.el.showPopover({source:target});position();
    menu.root.querySelector('button[aria-current]')?.focus({preventScroll:true});
  }
  menu.el.addEventListener('toggle',()=>{
    const visible=menu.el.matches(':popover-open');
    heading.root.querySelector('button')?.setAttribute('aria-expanded',String(visible));
    brand?.setAttribute('aria-expanded',String(visible));
  });
  document.addEventListener('pointerdown',e=>{
    if(!e.isTrusted||!menu.el.matches(':popover-open'))return;
    const path=e.composedPath();
    if(!path.includes(menu.el)&&!path.includes(heading.el)&&!path.includes(brand))menu.el.hidePopover();
  },true);
  document.addEventListener('focusin',e=>{
    if(menu.el.matches(':popover-open')&&![menu.el,heading.el,brand].includes(e.target))menu.el.hidePopover();
  });
  menu.root.addEventListener('keydown',e=>{
    if(!e.isTrusted||e.isComposing)return;
    if(e.key==='Escape'){
      e.preventDefault();e.stopPropagation();menu.el.hidePopover();anchor.focus();return;
    }
    if(!['ArrowUp','ArrowDown','Home','End'].includes(e.key))return;
    e.preventDefault();
    const buttons=[...menu.root.querySelectorAll('button')];
    const next=buttons.indexOf(menu.root.activeElement)+(e.key==='ArrowDown'?1:-1);
    buttons[e.key==='Home'?0:e.key==='End'?buttons.length-1:(next+buttons.length)%buttons.length].focus();
  });
  window.addEventListener('resize',()=>{if(menu.el.matches(':popover-open'))position()});
  window.addEventListener('blur',()=>{if(menu.el.matches(':popover-open'))menu.el.hidePopover()});
  function mark(row){
    const icon=text('','mark '+row.icon);icon.innerHTML=svg(row.icon);return icon;
  }
  function renderMenu(data){
    const multiple=data.items.length>1;
    const title=text(multiple?'切换主控':'当前主控','menu-title','div');
    if(multiple)title.append(text('Alt + 数字','','small'));
    const rows=data.items.map(row=>{
      const line=text('',row.current?'menu-item hot':'menu-item','div');
      const b=button('',row.name,'activate','',row.id);
      const info=text('','content');
      const status=[multiple&&row.detached?'独立窗口':'',row.online?'在线':'未连接',row.version?'v'+row.version:''];
      info.append(text(row.name),text(status.filter(Boolean).join(' · '),'label','small'));
      b.append(mark(row),info);
      if(row.unread)b.append(text(row.unread>99?'99+':row.unread,'badge'));
      if(row.current){b.setAttribute('aria-current','true');b.insertAdjacentHTML('beforeend',svg('check'))}
      line.append(b);
      if(multiple&&row.online&&(row.current||Object.hasOwn(row,'version'))){
        const action=row.detached?'merge':'split';
        line.append(button(action,row.detached?'合并 '+row.name+' 到主窗口':'分离 '+row.name+' 的主窗口',action,'action',row.id));
      }
      return line;
    });
    const add=button('plus','添加主控','add'),manage=button('manage','管理主控','manage');
    add.append('添加主控');manage.append('管理主控');
    const visible=menu.el.matches(':popover-open'),focused=menu.root.activeElement?.title;
    menu.root.replaceChildren(title,...rows,document.createElement('hr'),add,manage);
    if(data.legacy)menu.root.append(text('兼容模式 · 仅会话提醒','hint','small'));
    if(visible){position();[...menu.root.querySelectorAll('button')].find(b=>b.title===focused)?.focus({preventScroll:true})}
  }
  function place(){
    if(!state)return;
    const head=document.querySelector('.app-sidebar .sidebar-heading'),controls=document.querySelector('.app-sidebar .rail-controls');
    if(head&&heading.el.parentNode!==head){
      head.prepend(heading.el);
      for(const el of head.querySelectorAll(':scope > strong'))el.style.display='none';
    }
    if(head&&state.items.length>1&&pane.el.previousElementSibling!==head)head.after(pane.el);
    if(controls&&rail.el.parentNode!==controls)controls.prepend(rail.el);
    const logo=document.querySelector('.app-sidebar .sidebar-brand-logo');
    if(logo&&brand!==logo){
      brand=logo;logo.style.webkitAppRegion='no-drag';logo.style.cursor='pointer';logo.tabIndex=0;
      logo.setAttribute('role','button');logo.setAttribute('aria-label','切换主控');logo.title='切换主控';
      logo.addEventListener('click',e=>{if(e.isTrusted)toggle(logo)});
      logo.addEventListener('keydown',e=>{if(e.isTrusted&&['Enter',' '].includes(e.key)){e.preventDefault();toggle(logo)}});
    }
  }
  function render(data){
    const key=JSON.stringify(data);if(key===previous)return;
    previous=key;state=data;
    const title=button('',data.name+' · 切换主控'+(data.legacy?' · 兼容模式，仅会话提醒':''),'switch','name');
    const prefix=location.hostname.split('.')[0];
    const short=data.name===location.hostname&&prefix.length>=2&&!/^\d+$/.test(prefix)&&!data.items.some(x=>!x.current&&x.name.split('.')[0]===prefix);
    title.append(text(short?prefix:data.name));title.insertAdjacentHTML('beforeend',svg('expand'));
    if(anchor===heading.root.firstChild)anchor=title;
    title.setAttribute('aria-expanded',String(menu.el.matches(':popover-open')));
    heading.root.replaceChildren(title);
    const bell=button('bell','通知中心'+(data.unread?' · '+data.unread+' 条未读':''),'center','bell');
    if(data.unread)bell.append(text(data.unread>99?'99+':data.unread,'badge'));
    rail.root.replaceChildren(bell);
    renderMenu(data);
    if(data.items.length>1)renderList(data);else pane.el.remove();
    place();
  }
  function renderList(data){
    const head=document.createElement('div');head.className='head';head.append('主控');
    const actions=document.createElement('div');
    actions.append(data.detached?button('merge','合并回主窗口','merge'):button('split','在独立窗口打开','split'),button('manage','管理主控','manage'));
    head.append(actions);
    const list=document.createElement('div');list.className='list';
    for(const row of data.items){
      const b=button('',row.name+(row.id<9?' · Alt+'+(row.id+1):''),'activate',row.current?'hot':'',row.id);
      b.append(mark(row),text(row.name));
      if(row.current)b.setAttribute('aria-current','true');
      if(row.detached)b.insertAdjacentHTML('beforeend',svg('split'));
      b.append(row.unread?text(row.unread>99?'99+':row.unread,'badge'):row.online?text('','dot'):text('离线','','small'));
      list.append(b);
    }
    const add=button('plus','添加主控','add','mute');add.append('添加主控');list.append(add);
    pane.root.replaceChildren(head,list);
  }
  const observer=new MutationObserver(place);
  observer.observe(document.getElementById('app')||document.body,{childList:true,subtree:true});
  frame.onWorkspaces(render);
})();
