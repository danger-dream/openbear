const assert=require('node:assert/strict');

function inspect(selector){
  const rect=el=>el.getBoundingClientRect();
  const intersects=(a,b)=>a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top;
  const layer=[...document.querySelectorAll(selector)].find(e=>e.checkVisibility({visibilityProperty:true})),bar=rect(document.querySelector('#obd-controls'));
  const ball=document.querySelector('.assistant-ball');
  const controls=[...layer.querySelectorAll('button,input,a,[role=button]')].filter(el=>el.checkVisibility()&&rect(el).top<60);
  const blocked=controls.filter(el=>intersects(rect(el),bar)||getComputedStyle(el).webkitAppRegion==='drag');
  const title=layer.querySelector('.el-drawer__title,.el-dialog__title,.ia-title,h2,.ia-id strong,.assistant-title strong,.dd-drawer-title h2');
  const icon=layer.querySelector('.el-dialog__headerbtn svg,.el-drawer__close-btn svg,.drawer-close svg,.wi-head button svg,.close svg,.ia-close svg,.assistant-tools [aria-label="收起页面助手"] svg,.dd-close svg,.artifact-preview-actions [aria-label="关闭附件预览"] svg');
  const middle=r=>r.y+r.height/2;
  const line=document.createRange();if(title)line.selectNodeContents(title);
  const offset=title&&icon&&line.getClientRects().length?middle(line.getClientRects()[0])-middle(rect(icon)):null;
  return {left:rect(layer).left,right:rect(layer.parentElement).right-rect(layer).right,top:rect(layer).top,bottom:innerHeight-rect(layer).bottom,offset,
    blocked:blocked.map(el=>el.className||el.title),ball:!!(ball?.checkVisibility({visibilityProperty:true})&&intersects(rect(layer),rect(ball)))};
}
module.exports=async({win,js,until,pause,log,capture,visit})=>{
  const wc=win.webContents;
  const visible=s=>js(`[...document.querySelectorAll(${JSON.stringify(s)})].some(e=>e.checkVisibility({visibilityProperty:true}))`);
  const wait=async s=>{try{await until(()=>visible(s))}catch{await capture(win,'missing');throw Error('not visible: '+s)}};
  const click=async s=>{
    await wait(s);await pause(150);
    const [x,y]=await js(`(()=>{const b=[...document.querySelectorAll(${JSON.stringify(s)})].find(e=>e.checkVisibility({visibilityProperty:true})).getBoundingClientRect();return [Math.floor(b.left+b.width/2),Math.floor(b.top+b.height/2)]})()`);
    wc.sendInputEvent({type:'mouseMove',x,y});await pause(45);
    const point=await until(()=>js(`(()=>{const el=[...document.querySelectorAll(${JSON.stringify(s)})].find(e=>e.checkVisibility({visibilityProperty:true})),r=el.getBoundingClientRect();
      const x=Math.floor(r.left+r.width/2),y=Math.floor(r.top+r.height/2),hit=document.elementFromPoint(x,y);
      if(hit?.closest('.el-loading-mask'))return null;
      return {x,y,blocked:el.contains(hit)?'':hit?.outerHTML.slice(0,150)||'outside'};})()`));
    assert.equal(point.blocked,'',s+' '+point.blocked);
    for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,x:point.x,y:point.y,button:'left',clickCount:1});
  };
  const errors=[];
  const press=async label=>{
    const select=`[data-test-action]`;
    await until(()=>js(`(()=>{document.querySelector('[data-test-action]')?.removeAttribute('data-test-action');
      const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}&&b.checkVisibility()&&b.getBoundingClientRect().width);
      if(!b)return false;b.scrollIntoView({block:'nearest'});b.dataset.testAction='';return true})()`));
    await click(select);
  };
  async function drawer(s,close='.el-drawer__close-btn'){
    await measure(s.slice(1),s,true);await click(s+' '+close);await until(async()=>!await visible(s));
  }
  async function admin(page){
    if(page==='settings?section=agents'){await press('新建预设');await drawer('.agent-drawer')}
    if(page==='settings?section=logs'){await press('详情');await drawer('.logs-drawer')}
    if(page==='notes'){
      await click('[aria-label="全屏专注编辑"]');await measure('note-editor','.sy-editor-shell.is-fullscreen');
      await click('[aria-label="退出全屏编辑"]');
    }
    if(page==='skills'){await press('详情');await drawer('.skill-drawer')}
    if(page==='mcp'){await press('查看详情');await drawer('.mcp-drawer')}
    if(page==='servers'){
      await press('设置');await drawer('.dd-drawer','.dd-close');
      await press('添加服务器');await measure('add-dialog','.sv-add-dialog');
      await click('.sv-add-dialog [aria-label="接入说明"]');await drawer('.sv-guide-drawer');
      await click('.sv-add-dialog .el-dialog__headerbtn');await until(async()=>!await visible('.sv-add-dialog'));await pause(320);
      const card='.pb-card[aria-label="Papa-HK.T1 详情"]';
      await js(`document.querySelector('${card}').scrollIntoView({block:'center'})`);await pause(200);
      await click(card);await wait('.dt-tabs');await press('文件');await drawer('.sv-files-drawer');
      await click('.dt-tabs [data-tab="tools"]');await wait('.sv-job-open');
      await js(`document.querySelector('.sv-job-open').scrollIntoView({block:'center'})`);await pause(340);
      await click('.sv-job-open');await drawer('.sv-job-drawer');
      await press('探针');await pause(330);
    }
    if(page==='servers')assert.deepEqual(errors,[]);
  }
  async function measure(name,s,drawer=false){
    await wait(s);
    if(drawer){
      const drift=await js(`(async()=>{
        const next=()=>new Promise(r=>requestAnimationFrame(r));
        await next();await next();
        const d=[...document.querySelectorAll('${s}')].find(el=>el.checkVisibility({visibilityProperty:true}));
        const x=d.getBoundingClientRect().left;
        const slides=d.getAnimations().filter(a=>['opacity','translate','transform','--obd-slide'].includes(a.transitionProperty));
        await Promise.allSettled(slides.map(a=>a.finished));
        await next();await next();return Math.abs(d.getBoundingClientRect().left-x);
      })()`);
      assert.ok(drift<=1, name+' still slides horizontally: '+drift);
    }else await pause(420);
    const state=await js(`(${inspect})(${JSON.stringify(s)})`);
    log(name+' '+JSON.stringify(state));await capture(win,name);
    if((name!=='inline'&&state.bottom < -1)||state.blocked.length||Math.abs(state.offset)>2||drawer&&(state.ball||state.top<56||state.bottom<10||state.left<10||Math.abs(state.left-state.right)>1))errors.push([name,state]);
  }
  const [w,h]=win.getSize();
  const ball=()=>js(`(()=>{const b=document.querySelector('.assistant-ball');return [b.offsetLeft,b.offsetTop]})()`);
  async function checkEdge(previous){
    const [left,right,x,y]=await js(`(async()=>{
      const drawer=document.querySelector('.resources-drawer'),ball=document.querySelector('.assistant-ball');
      await Promise.allSettled(drawer.getAnimations().map(a=>a.finished));
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      return [drawer.getBoundingClientRect().left,drawer.getBoundingClientRect().right,ball.offsetLeft,ball.offsetTop];
    })()`);
    log(`assistant: original=${previous} drawer=${left} position=${x},${y}`);
    assert.ok(x+44<=left||x>=right,'assistant covers the dialog');
    const desired=Math.min(previous[0],win.getContentSize()[0]-44-12);
    if(desired+44<=left||desired>=right)assert.equal(x,desired,'free gutter should keep assistant in place');
    assert.equal(y,previous[1]);
  }
  async function dragBall(dx,dy){
    const [x,y]=await ball();
    const send=(type,i)=>wc.sendInputEvent({type,x:x+22+dx*i,y:y+22+dy*i,button:'left',clickCount:1,modifiers:['leftButtonDown']});
    send('mouseDown',0);send('mouseMove',1);await pause(75);send('mouseUp',1);
    wc.sendInputEvent({type:'mouseMove',x:200,y:300});await pause(230);
    assert.deepEqual(await ball(),[x+dx,y+dy]);
  }
  async function closeImage(name){
    await wait('.image-lightbox-img');await measure(name,'.image-lightbox');
    await click('.image-lightbox [aria-label="关闭图片预览"]');
    await until(async()=>!await visible('.image-lightbox'));
    assert.ok(win.isVisible()&&!win.isMinimized()&&await visible('#obd-controls'));
  }
  await wait('.assistant-ball');
  await wait('.ia-frame.inline');await measure('inline','.ia-frame.inline');
  await js(`dispatchEvent(new CustomEvent('openbear:preview-images',{detail:{urlList:['/api/conversations/manual/resources/photo/content']}}))`);
  await closeImage('chat-image');
  await js(`dispatchEvent(new CustomEvent('openbear:preview-artifact',{detail:{href:'/api/conversations/00000000-0000-4000-8000-000000000001/resources/photo/content',label:'布局验收'}}))`);
  await wait('.artifact-preview-image-stage img');await pause(350);
  await click('[aria-label="最大化预览"]');await measure('attachment','.artifact-preview-dialog.is-fullscreen');
  await click('[aria-label="全屏手势看图"]');await closeImage('attachment-image');
  await click('.artifact-preview-dialog [aria-label="关闭附件预览"]');await until(async()=>!await visible('.el-overlay-dialog.is-closing,.artifact-preview-dialog'));
  for(const [open,layer,close] of [
    ['.resources-entry','.resources-drawer','.close'],['.hidden-content-toggle','.hidden-messages-drawer','.el-drawer__close-btn'],
    ['.task-memory-entry','.task-memory-drawer','.drawer-close'],['.search-content-toggle','.conversation-search-drawer','.el-drawer__close-btn'],
    ['.work-items-entry','.work-items-drawer','.wi-head button']]){
    if(open==='.hidden-content-toggle'||open==='.task-memory-entry')await click('.more-trigger');
    const previous=await ball();
    await click(open);await measure(layer.slice(1),layer,true);
    if(layer==='.resources-drawer'){
      await checkEdge(previous);
      win.setSize(w-80,h);await pause(450);await checkEdge(previous);
      win.setSize(w,h);await pause(450);await checkEdge(previous);
      await click('.resource-open');await closeImage('gallery');assert.ok(await visible(layer));
    }
    if(layer==='.task-memory-drawer'){
      assert.ok(await js(`(()=>{const list=document.querySelector('.task-memory-drawer .memory-list');return !list?.querySelector('.memory-empty')||list.scrollHeight===list.clientHeight})()`),'empty memory list scrolls');
      win.setSize(770,h);await pause(540);
      assert.ok(!await visible('.assistant-ball'),'do not park the assistant on the navigation rail');
      await capture(win,'no-ball-room');
      win.setSize(w,h);await pause(500);await wait('.assistant-ball');
    }
    await click(layer+' '+close);await until(async()=>!await visible(layer));
    await pause(60);assert.deepEqual(await ball(),previous);
  }
  {
    await click('.resources-entry');await pause(400);
    await dragBall(-80,-45);const moved=await ball();
    await click('.resources-drawer .close');await until(async()=>!await visible('.resources-drawer'));
    assert.deepEqual(await ball(),moved);
    await click('.resources-entry');await pause(400);await checkEdge(moved);
    await click('.assistant-ball');await wait('.assistant-panel');
    assert.ok(await visible('.resources-drawer'));
    await click('.assistant-tools [aria-label="收起页面助手"]');await wait('.assistant-ball');
    assert.deepEqual(await ball(),moved);
    await click('.resources-drawer .close');await until(async()=>!await visible('.resources-drawer'));
    await dragBall(w-56-moved[0],h-140-moved[1]);
  }
  win.setSize(w,Math.min(h,640));await pause(250);
  await click('.assistant-ball');await wait('.assistant-panel');
  if(await visible('.assistant-panel.is-float'))await measure('floating','.assistant-panel.is-float');
  win.setSize(w,h);await pause(250);
  if(!await visible('.assistant-panel.is-dock'))await click('.assistant-tools [title="停靠到右侧"]');
  await measure('docked','.assistant-panel.is-dock');
  win.setSize(992,660);await pause(320);await measure('docked-compact','.assistant-panel.is-dock');
  const room=await js(`document.querySelector('.header-title-trigger').getBoundingClientRect().width`);
  log('docked title width '+room);assert.ok(room>50);
  win.setSize(w,h);await pause(280);
  await click('.assistant-tools [aria-label="收起页面助手"]');await wait('.assistant-ball');
  wc.sendInputEvent({type:'mouseMove',x:200,y:320});await pause(480);
  await click('.notes-entry');wc.sendInputEvent({type:'mouseMove',x:200,y:300});await measure('sticky','.notes-sticky-popover');await click('[aria-label="关闭便签"]');
  if(!await visible('#conversation-apps-tab'))await click('.console-header .mobile-sidebar-toggle');
  await pause(300);await click('#conversation-apps-tab');await click('.app-sidebar-list .open-app');
  const independent=await js(`!!document.querySelector('.ia-frame.inline [aria-label="独立打开"]')`);
  async function checkAppWindow(label){
    const tool=await until(()=>require('electron').BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes('page=inner-app')));
    const check=async name=>{
      await until(()=>tool.webContents.executeJavaScript(`!!document.querySelector('.ia-frame.window iframe')`));
      await pause(320);await capture(tool,name);
      const state=await tool.webContents.executeJavaScript(`(${inspect})('.ia-pane.full')`);
      assert.deepEqual(state.blocked,[]);assert.ok(!await visible('.ia-pane'));
    };
    await check(label);tool.setSize(510,640);await check(label+'-narrow');
    tool.close();await until(()=>tool.isDestroyed());win.focus();await until(()=>win.isFocused());
  }
  if(independent)await checkAppWindow('independent');
  else{
    await wait('.ia-pane .ia-frame');await pause(320);
    if(await visible('.ia-pane.split')){
      await measure('split','.ia-pane.split');await click('.ia-pane [data-maximize]');
    }
    await measure('full','.ia-pane.full');
    await click('.ia-pane [aria-label="更多操作"]');await wait('.ia-sheet[open]');
    for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:'Escape'});
    await until(async()=>!await visible('.ia-sheet[open]'));
    win.setSize(510,640);await measure('full-narrow','.ia-pane.full');
    await click('.ia-pane .ia-close');await until(async()=>!await visible('.ia-pane'));
    win.setSize(w,h);await pause(400);
  }
  await visit('?page=apps');await click('.ia-entry-open');
  if(independent)await checkAppWindow('library');
  else{
    await measure('library','.ia-pane.full');
    await click('.ia-pane .ia-close');await until(async()=>!await visible('.ia-pane'));
  }
  await click('.ia-entry [title="管理应用"]');await measure('manager','.ia-center',true);
  await click('.ia-center .el-drawer__close-btn');await until(async()=>!await visible('.ia-center'));
  await visit('chat?id=manual');return {admin};
};
