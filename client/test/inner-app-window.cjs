// Run with OBD_TEST_INNER=1 and the workspace.cjs fixture.
const {BrowserWindow}=require('electron');
const assert=require('node:assert/strict');
module.exports=async({win,js,until,pause,log,capture,visit})=>{
  const all=()=>BrowserWindow.getAllWindows().filter(w=>w.webContents.getURL().includes('page=inner-app'));
  const child=id=>all().find(w=>w.isVisible()&&w.webContents.getURL().includes('appId='+id));
  const run=(w,code)=>w.webContents.executeJavaScript(code);
  const focus=async w=>{w.focus();await until(()=>w.isFocused());};
  async function click(w,selector){
    await focus(w);
    const point=await until(()=>run(w,`(()=>{const el=document.querySelector(${JSON.stringify(selector)});
      if(!el?.checkVisibility())return;el.scrollIntoView({block:'center',behavior:'instant'});
      const r=el.getBoundingClientRect(),x=Math.floor(r.x+r.width/2),y=Math.floor(r.y+r.height/2);
      if(el.contains(document.elementFromPoint(x,y)))return {x,y};})()`));
    for(const type of ['mouseMove','mouseDown','mouseUp'])w.webContents.sendInputEvent({type,...point,button:'left',clickCount:1});
  }
  async function inspect(w,name){
    await until(()=>run(w,`!!document.querySelector('.ia-frame.window .ia-stage:not(.preparing) iframe')`));
    await pause(200);await capture(w,name);
    const result=await run(w,`(()=>{const bar=document.querySelector('.ia-bar'),buttons=document.querySelector('#obd-controls').getBoundingClientRect();
      return {grip:getComputedStyle(bar,'::before').content,drag:getComputedStyle(bar).webkitAppRegion,blocked:[...bar.querySelectorAll('button')].some(el=>el.getBoundingClientRect().right>buttons.left&&buttons.width>0||getComputedStyle(el).webkitAppRegion==='drag'),
        extra:!!document.querySelector('.sidebar-rail,.ia-close,.console-page,[data-maximize]'),visible:document.querySelector('iframe').getBoundingClientRect().height};})()`);
    log(name+' '+JSON.stringify(result)+' '+JSON.stringify(w.getBounds()));
    assert.equal(result.extra,false);assert.equal(result.grip,'none');assert.equal(result.drag,'drag');assert.equal(result.blocked,false);assert.ok(result.visible>150);
    assert.equal(await js(`!!document.querySelector('.ia-pane .ia-frame')`),false);
  }
  const close=async w=>{w.close();await until(()=>w.isDestroyed());await focus(win)};
  await until(()=>js(`!!document.querySelector('.ia-frame.inline [data-maximize]')`));
  assert.equal(all().length,0);
  await click(win,'.ia-frame.inline [data-maximize]');
  const first=await until(()=>child('disk'));
  await inspect(first,'app-first');
  assert.equal(await run(first,'document.title'),'备份中心 · 工作区布局验证');
  await click(first,'.ia-bar [title="在聊天里告诉 AI 要改什么"]');
  await until(()=>win.isFocused()&&js(`document.querySelector('.reference-editor-content')?.innerText.includes('请在这个应用上修改')`));
  log('edit back to originating composer PASS');
  if(process.platform==='linux'&&process.env.OBD_TEST_POINTER){
    await focus(first);
    const mouse=(...args)=>require('node:child_process').execFileSync('xdotool',args.map(String));
    const start=first.getBounds();
    mouse('mousemove',start.x+Math.round(start.width/2),start.y+21);await pause(90);
    mouse('mousedown',1);
    for(let i=1;i<=8;i++){mouse('mousemove_relative','--',-10,5);await pause(30)}
    mouse('mouseup',1);await pause(200);
    const end=first.getBounds();log('title drag '+JSON.stringify(end));
    assert.ok(start.x-end.x>30 && end.y>start.y);
  }
  first.setBounds({x:67,y:95,width:744,height:527});await pause(250);
  const moved=first.getBounds();await inspect(first,'app-narrow');
  await click(win,'#conversation-apps-tab');await click(win,'.app-sidebar-list .open-app[aria-label^="备份中心"]');
  await until(()=>first.isFocused());assert.equal(all().length,1);assert.deepEqual(first.getBounds(),moved);
  await focus(win);
  await win.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('openbear:app-open',{detail:{appId:'disk',version:7,snapshot:'disk7'}}))`,true);
  await until(()=>run(first,`!!document.querySelector('.ia-status')?.textContent.includes('只读')`));
  assert.equal(all().length,1);log('reuse + history PASS');
  await close(first);await visit('?page=apps');
  await click(win,'.ia-entry-open[aria-label^="备份中心"]');
  const again=await until(()=>child('disk'));await inspect(again,'app-reopened');assert.deepEqual(again.getBounds(),moved);
  await click(win,'.ia-entry-open[aria-label="月费试算"]');
  const other=await until(()=>child('budget'));assert.equal(all().length,2);await inspect(other,'app-other');
  other.setBounds({x:340,y:145,width:515,height:435});await pause(300);
  const second=other.getBounds();assert.notDeepEqual(second,moved);
  await run(other,"document.documentElement.classList.add('dark')");await inspect(other,'app-dark');
  await close(other);await close(again);
  await click(win,'.ia-entry-open[aria-label="月费试算"]');
  const reopened=await until(()=>child('budget'));await inspect(reopened,'app-budget');assert.deepEqual(reopened.getBounds(),second);
  await close(reopened);log('independent app bounds PASS');
  await click(win,'.sidebar-footer-settings');
  const settings=await until(()=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes('settings.html')));
  await click(settings,'[data-section="general"]');
  await until(()=>run(settings,`!!document.querySelector('#rememberAux')?.checked`));
  await pause(240);await capture(settings,'app-window-preference');await close(settings);
};
