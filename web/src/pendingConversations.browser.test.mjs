import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from './browserTestServer.mjs';
import {createPendingBackend} from './pendingConversationsFixture.mjs';
const require=createRequire(import.meta.url);
let chromium;
try {({chromium}=require('./testing/playwright.cjs'));} catch {}
const entry=`import '/src/monaco-worker.js'; import '/src/theme.js'; import {createApp} from 'vue'; import ElementPlus from 'element-plus'; import * as Icons from '@element-plus/icons-vue'; import 'element-plus/dist/index.css'; import 'element-plus/theme-chalk/dark/css-vars.css'; import '/src/style.css'; import '/src/dark-theme.css'; import '/src/admin-mobile.css'; import '/src/mobile-overlays.css'; import '/src/mobile-inputs.css'; import App from '/src/App.vue'; const app=createApp(App); app.use(ElementPlus); for(const [name,component] of Object.entries(Icons))app.component(name,component);app.mount('#app');`;
const html='<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><script>window.__OPENBEAR_AUTH_MODE__="controller"</script></head><body><div id="app"></div><script type="module" src="/@id/__x00__virtual:pending-test"></script></body></html>';

// Layout smoke of the pending-work entry and panel on the real App in Chromium: the phone strip
// leaves the composer on screen, the desktop hides the phone entry, the panel does not overflow
// in light and dark, the phone panel's header drag is captured, and the "new conversation" toast
// does not take taps. Counts, texts, navigation to the exact form, the kept draft and the
// real-time clearing: pendingConversations.dom.test.mjs.
test('pending work entry and panel layout on desktop and phone', {skip:!chromium,timeout:180000},async t=>{
  const fixture=await startBrowserTestServer(t,{name:'pending-conversations',entries:['virtual:pending-test'],plugins:[{
    name:'pending-test',resolveId(id){if(id==='virtual:pending-test')return '\0virtual:pending-test';},load(id){if(id==='\0virtual:pending-test')return entry;},
    configureServer(server){server.middlewares.use((req,res,next)=>{if(req.url?.startsWith('/chat')){res.setHeader('content-type','text/html');res.end(html);}else next();});},
  }]});
  let browser;
  t.after(async()=>{try{await browser?.close();}finally{await fixture.close();}});
  browser=await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome',headless:true,args:['--no-sandbox']});
  // Desktop and the narrowest phone; 390px followed the same phone branches.
  for(const width of [1440,320]) await t.test(`${width}px`,{timeout:60000},async t=>{
    const context=await browser.newContext({viewport:{width,height:844},hasTouch:width<761,isMobile:width<761});
    t.after(()=>context.close());
    const page=await context.newPage(),errors=[],backend=createPendingBackend();
    page.setDefaultTimeout(10000);page.setDefaultNavigationTimeout(30000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(()=>{localStorage.setItem('openbear:conversation-sidebar-view','folders');localStorage.setItem('openbear.notifications.prompt.v1','dismissed');});
    await page.route('**/api/**',async route=>{
      const request=route.request(),url=new URL(request.url());
      const {status,json}=backend.handle({path:url.pathname,method:request.method(),query:Object.fromEntries(url.searchParams)});
      if(url.pathname==='/api/settings')json.values['assistant.enabled']=true;
      await route.fulfill({status,contentType:'application/json',body:JSON.stringify(json)});
    });
    await page.routeWebSocket('**/api/**',backend.socket);
    await page.goto(fixture.base+'/chat?id=current');
    await page.waitForFunction(()=>document.querySelector('.recent-waiting-count')?.textContent.includes('待处理 1'),{timeout:30000});
    const phone=width<761;
    if(phone){
      assert.ok(await page.locator('.composer-shell').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight+1),'pending strip must not push the composer below the viewport');
      const headerGap = await page.evaluate(()=>{
        const strip=document.querySelector('.mobile-pending-entry')?.getBoundingClientRect();
        const header=document.querySelector('.console-header');
        const rect=header?.getBoundingClientRect();
        return {
          gap: strip && rect ? Math.abs(rect.top - strip.bottom) : -1,
          headerPadTop: header ? parseFloat(getComputedStyle(header).paddingTop) : -1,
        };
      });
      assert.ok(headerGap.gap >= 0 && headerGap.gap <= 1, 'console header sits flush below the mobile pending strip without duplicate safe-area offset');
      assert.equal(headerGap.headerPadTop, 0, 'console header must not add a second top safe-area padding below the pending strip');
      await page.locator('.mobile-pending-entry').click();
    }else{
      assert.equal(await page.locator('.mobile-pending-entry').isVisible(),false);
      const frame = () => page.evaluate(() => {
        const rail = document.querySelector('.sidebar-rail'), main = document.querySelector('.app-main');
        const bounds = rail.getBoundingClientRect(), room = main.getBoundingClientRect();
        return [bounds.top, innerHeight - bounds.bottom, getComputedStyle(rail).borderRadius,
          getComputedStyle(main).borderRadius, room.left, room.top, innerWidth - room.right, innerHeight - room.bottom];
      });
      assert.deepEqual(await frame(), [0, 0, '0px', '16px', 316, 8, 8, 8]);
      assert.equal(await page.locator('.sidebar-desktop-footer,.sidebar-count').count(),0);
      assert.equal(await page.locator('.sidebar-rail .sidebar-version:visible').count(),1);
      assert.equal(await page.locator('.tree-tools [aria-label*=新建]').count(),0);
      await page.locator('.sidebar-create-options').click();
      await page.getByRole('menuitem',{name:/新建目录/}).click();
      await page.locator('.el-message-box input').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.el-message-box').waitFor({state:'hidden'});
      await page.getByRole('button', {name: '收起会话列表', exact: true}).click();
      await page.locator('.sidebar-pane').waitFor({state: 'hidden'});
      await page.waitForFunction(() => document.querySelector('.app-main').getBoundingClientRect().left === 68);
      assert.deepEqual(await frame(), [0, 0, '0px', '16px', 68, 8, 8, 8]);
      await page.getByRole('button', {name: '版本与更新', exact: true}).waitFor();
      await page.locator('.rail-pending').click();
      await page.locator('.pending-conversations [data-interaction-id="choose-two"]').waitFor();
      await page.getByRole('button',{name:'关闭待处理列表'}).click();
      await page.locator('.pending-conversations').waitFor({state:'hidden'});
      await page.getByRole('button', {name: '展开会话列表', exact: true}).click();
      await page.waitForFunction(() => document.querySelector('.app-main').getBoundingClientRect().left === 316);
      assert.deepEqual(await frame(), [0, 0, '0px', '16px', 316, 8, 8, 8]);
      await page.locator('.recent-waiting-count').click();
    }
    const panel=page.locator('.pending-conversations');
    await panel.waitFor({state:'visible'});
    await panel.locator('[data-interaction-id="choose-two"]').waitFor();
    await page.locator('.assistant-ball').waitFor({state:phone?'hidden':'visible'});
    for(const dark of [false,true]){
      await page.evaluate(dark=>document.documentElement.classList.toggle('dark',dark),dark);
      assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    }
    await page.evaluate(()=>document.documentElement.classList.remove('dark'));
    if(phone){
      await panel.locator('.pending-header').click({position:{x:40,y:20}});
      const box=await panel.locator('.pending-header').boundingBox();
      const cdp=await context.newCDPSession(page);
      const touch=(y)=>[{x:box.x+40,y:box.y+y,id:1}];
      await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:touch(20)});
      await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:touch(75)});
      await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:touch(135)});
      assert.ok(await panel.evaluate(el=>el.classList.contains('is-dragging')),'header drag is captured after the enter animation');
      await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await cdp.detach();
    }else await page.keyboard.press('Escape');
    await panel.waitFor({state:'hidden'});
    if(phone){
      const trigger=page.locator('.mobile-sidebar-toggle:visible');
      await trigger.click();
      await page.keyboard.press('Tab');
      assert.ok(await page.evaluate(()=>document.activeElement.closest('#openbear-sidebar')!==null),'Tab must stay inside the navigation overlay');
      await page.keyboard.press('Escape');
      await page.locator('.sidebar-pane').waitFor({state:'hidden'});
      assert.ok(await trigger.evaluate(button=>button===document.activeElement),'dismissing navigation restores its opener');
      // The "new conversation" toast covers the phone title bar; it must not take the tap.
      await page.getByRole('button',{name:'打开导航',exact:true}).filter({visible:true}).click();
      await page.locator('.sidebar-new-session').click();
      await page.waitForURL(url=>url.searchParams.get('id')==='local:new');
      assert.equal(await page.locator('.el-message').first().evaluate(el=>getComputedStyle(el).pointerEvents),'none');
    }
    const ball=page.locator('.assistant-ball');
    const position=()=>ball.evaluate(el=>[el.offsetLeft,el.offsetTop]);
    const initial=await position();
    const edge = phone ? width : (await page.locator('.session-overview').boundingBox()).x;
    assert.deepEqual(initial,[edge-56,844-140]);
    // Neither a lazy action nor scrolling it under the ball should move the target.
    await ball.evaluate(el=>{
      const action=document.createElement('button');
      action.id='late-action';
      action.style.cssText=`position:fixed;z-index:20000;top:${el.offsetTop}px;left:${el.offsetLeft}px;width:40px;height:40px`;
      document.body.append(action);
      document.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(250);
    assert.deepEqual(await position(),initial);
    await page.locator('#late-action').evaluate(button=>button.remove());
    assert.deepEqual(await position(),initial);
    await ball.press(phone?'Space':'Enter');
    await page.locator('.assistant-panel').waitFor();
    await page.getByRole('button',{name:'收起页面助手'}).click();
    await ball.waitFor();
    const start=await ball.boundingBox(), x=start.x+start.width/2, y=start.y+start.height/2;
    const dest={x:Math.round(width*.4),y:325};
    if(phone){
      const cdp=await context.newCDPSession(page);
      const send=(type,touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
      await send('touchStart',[{x,y,id:1}]);
      await send('touchMove',[{...dest,id:1}]);
      await send('touchEnd',[]);await cdp.detach();
    }else{
      await page.mouse.move(x,y);await page.mouse.down();
      await page.mouse.move(dest.x,dest.y,{steps:6});await page.mouse.up();
    }
    const checkDrop=async()=>{
      const box=await ball.boundingBox();
      assert.ok(box && Math.abs(box.x+box.width/2-dest.x)<2 && Math.abs(box.y+box.height/2-dest.y)<2,JSON.stringify({dest,box}));
    };
    await checkDrop();
    await page.reload();await ball.waitFor();await checkDrop();
    await page.setViewportSize({width:Math.min(width,480),height:280});
    await page.waitForFunction(()=>{
      const ball=document.querySelector('.assistant-ball');
      return ball && ball.offsetTop+ball.offsetHeight<=innerHeight && ball.offsetLeft+ball.offsetWidth<=innerWidth;
    });
    await page.setViewportSize({width,height:844});
    await page.waitForFunction(({x,y})=>{
      const ball=document.querySelector('.assistant-ball');
      return ball && Math.abs(ball.offsetLeft+22-x)<2 && Math.abs(ball.offsetTop+22-y)<2;
    },dest);
    await checkDrop();
    assert.deepEqual(errors,[]);
  });
  for (const width of [1440, 390]) await t.test(`${width}px: a long question keeps its reply visible and separate from overall feedback`, async t => {
    const phone = width === 390;
    const context = await browser.newContext({viewport: {width, height: 844}, hasTouch: phone, isMobile: phone});
    t.after(() => context.close());
    const page = await context.newPage(), backend = createPendingBackend();
    await page.addInitScript(() => localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed'));
    const question = {id: 'route', type: 'choice', required: true, question: '连接方式',
      options: Array.from({length: 14}, (_, i) => ({label: `线路 ${i+1}`, value: String(i)}))};
    const form = {action: 'questionnaire', title: '远程连接偏好', confirmationId: 'route-choice', questions: [question], expiresAtMs: Date.now()+600000};
    await page.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url());
      await route.fulfill(backend.handle({path: url.pathname, method: request.method(), query: Object.fromEntries(url.searchParams)}));
    });
    await page.routeWebSocket('**/api/**', ws => {
      if (!ws.url().includes('/conversations/current/ws')) return backend.socket(ws);
      ws.send(JSON.stringify({type: 'bootstrap', pendingConfirmations: [form]}));
      ws.onMessage(m => { if (m === 'ping') ws.send('pong'); });
    });
    await page.goto(fixture.base+'/chat?id=current');
    const sheet = page.locator('.pi-sheet'), reply = sheet.locator('[data-q-note-input]');
    await reply.waitFor();
    const reachable = el => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.x + 5, r.y + 8) === el;
    };
    assert.ok(await reply.evaluate(reachable));
    const last = sheet.locator('.pi-opt').last();
    if (phone) await last.tap(); else await last.click();
    assert.ok(await reply.evaluate(reachable));
    if (phone) {
      assert.ok(await reply.evaluate(el => document.activeElement !== el));
      await reply.tap();
    }
    await page.keyboard.insertText('补充条件');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('第二行');
    assert.equal(await reply.inputValue(), '补充条件\n第二行');
    assert.equal(await sheet.locator('.pi-overall-box').count(), 0);
    await sheet.locator('.pi-overall-toggle').click();
    assert.equal(await sheet.locator('[data-overall-reply-input]').inputValue(), '');
    assert.ok(await sheet.locator('.pi-overall-box .pi-feedback').isDisabled());
    assert.ok(!backend.writes.some(path => path.endsWith('/answer')));
  });
});
