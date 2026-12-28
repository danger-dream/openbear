'use strict';
(()=>{
  const frame=window.nativeFrame;
  const previous=window.disposeFrame;
  const lifetime=new AbortController();
  const {signal}=lifetime;
  const observe=fn=>{
    const observer=new MutationObserver(fn);
    signal.addEventListener('abort',()=>observer.disconnect());
    return observer;
  };
  const {platform,viewer,desktop,child}=frame;
  const windows=platform==='win32';
  const square=windows?'M3.5 3.5h9v9h-9Z':'M5 4h10q1 0 1 1v10q0 1-1 1H5q-1 0-1-1V5q0-1 1-1Z';
  const root=document.documentElement;
  root.classList.add('obd',platform==='darwin'?'obd-mac':'obd-pc');
  if(platform==='win32'||platform==='darwin')root.classList.add('obd-native');
  if(platform==='win32')root.classList.add('obd-win');
  if(platform==='linux')root.classList.add('obd-linux');
  const focus=()=>root.classList.toggle('obd-inactive',!document.hasFocus());
  window.addEventListener('focus',focus,{signal});window.addEventListener('blur',focus,{signal});focus();
  if(desktop)root.classList.add('obd-desktop');
  const bar=document.createElement('div');
  bar.id='obd-controls';
  const buttons=[['min','最小化',windows?'M3 8.5h10':'M4 10h12'],['max','最大化',square],['close',child?'关闭窗口':'关闭到托盘',windows?'m3.5 3.5 9 9m0-9-9 9':'M4.5 4.5l11 11m0-11-11 11']];
  if(platform==='darwin')bar.setAttribute('aria-hidden','true');
  else for(const [action,title,path] of buttons){
    const btn=document.createElement('button');
    btn.dataset.action=action;btn.title=title;btn.setAttribute('aria-label',title);
    btn.innerHTML=`<svg viewBox="${windows?'0 0 16 16':'0 0 20 20'}" aria-hidden="true"><path d="${path}"/></svg>`;
    btn.addEventListener('click',event=>{if(event.isTrusted)frame.control(action)});
    bar.append(btn);
  }
  const handle=document.createElement('div');
  handle.id='obd-drag';
  previous?.();
  document.body.append(handle,bar);
  window.disposeFrame=()=>{lifetime.abort();bar.remove();handle.remove()};
  frame.onSize((expanded,maximized)=>{
    document.documentElement.classList.toggle('obd-max',expanded);
    const button=document.querySelector('#obd-controls [data-action=max]');
    if(!button)return;
    button.title=maximized?'还原':'最大化';button.setAttribute('aria-label',button.title);
    button.querySelector('path').setAttribute('d',maximized?(windows?'M5.5 5V3.5H12.5V10.5H11M3.5 5.5h7v7h-7Z':'M7 7V4H16V13H13M4 7H13V16H4Z'):square);
  });
  frame.onClose(quit=>{
    const close=bar.querySelector('[data-action=close]');
    if(close){close.title=quit?'退出客户端':'关闭到托盘';close.setAttribute('aria-label',close.title)}
  });
  if(viewer||desktop){
    root.classList.add('obd-standalone');
    if(viewer){
      const scheme=matchMedia('(prefers-color-scheme: dark)');
      const colors=()=>root.classList.toggle('dark',scheme.matches);
      colors();scheme.onchange=colors;
      frame.onTitle(title=>{document.title=title;handle.textContent=title});
    }else{
      const title=()=>{handle.textContent=document.title};
      observe(title).observe(document.head,{subtree:true,childList:true,characterData:true});
      title();
    }
    return;
  }
  if(!child&&!window.framePainted){
    const mount=document.getElementById('app');
    const rendered=()=>{
      if(mount&&!mount.querySelector('.app-main,.session-boundary,.console-header'))return;
      observer.disconnect();
      window.framePainted=true;
      requestAnimationFrame(()=>requestAnimationFrame(()=>frame.painted()));
    };
    const observer=observe(rendered);
    if(mount)observer.observe(mount,{childList:true,subtree:true});
    rendered();
  }
  // Pre-SDK workspaces consumed the download indicator with the shortcut label.
  if(!document.querySelector('meta[name="openbear-desktop"]')){
    let timer;
    signal.addEventListener('abort',()=>clearTimeout(timer));
    frame.onTransfer(({completedAt})=>{
      clearTimeout(timer);
      const remaining=completedAt+3000-Date.now();
      frame.indicate(remaining>0);
      if(remaining>0)timer=setTimeout(()=>frame.indicate(false),remaining);
    });
  }
  // The page persists its floating positions. Constrain their painted position only,
  // without writing desktop-only offsets back to the user's shared layout.
  const floats='.assistant-panel,.assistant-ball,.notes-sticky-popover';
  const hosts='#app,.app-shell,[data-assistant-root]';
  const place=el=>{
    const y=parseFloat(el.style.top);
    el.toggleAttribute('data-obd-top',Number.isFinite(y)&&y<parseFloat(getComputedStyle(root).getPropertyValue('--obd-bar')));
  };
  const positions=observe(changes=>{
    for(const {target} of changes)place(target);
  });
  function attach(el){
    if(el.nodeType!==1)return;
    if(el.matches(floats)){
      positions.observe(el,{attributes:true,attributeFilter:['style']});place(el);
    }else if(el===document.body||el.matches(hosts)){
      mounts.observe(el,{childList:true});
      for(const child of el.children)attach(child);
    }
  }
  const mounts=observe(changes=>{
    for(const {addedNodes} of changes)addedNodes.forEach(attach);
  });
  attach(document.body);
  window.addEventListener('resize',()=>document.querySelectorAll(floats).forEach(place),{signal});
  const theme=()=>frame.theme(root.classList.contains('dark'));
  observe(theme).observe(root,{attributes:true,attributeFilter:['class']});
  theme();frame.ready();
})();
