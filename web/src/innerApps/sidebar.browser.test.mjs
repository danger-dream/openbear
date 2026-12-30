import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from '../browserTestServer.mjs';
import {createSelectionBackend} from '../conversationSelectionFixture.mjs';
const {chromium} = createRequire(import.meta.url)('../testing/playwright.cjs');
const shots = process.env.OPENBEAR_SCREENSHOT_DIR;

async function moveRailIcon(page, phone, from, to, cancel = false) {
  const center = async key => {
    const box = await page.locator(`.sidebar-desktop-nav [data-page="${key}"]`).boundingBox();
    return {x:box.x + box.width / 2, y:box.y + box.height / 2};
  };
  const {x,y} = await center(from), target = await center(to);
  const cdp = phone && await page.context().newCDPSession(page);
  const touch = (type, y) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints:y == null ? [] : [{x,y}]});
  if (phone) {
    await touch('touchStart', y);
    await page.waitForTimeout(360);
    for (let step=1; step<=10; step++) await touch('touchMove', y + (target.y-y)*step/10);
  } else {
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x,target.y,{steps:12});
  }
  await page.locator('.rail-placeholder').waitFor();
  await page.waitForFunction(({from,to}) => {
    const keys = [...document.querySelectorAll('.sidebar-desktop-nav [data-page]')].map(el=>el.dataset.page);
    return keys.indexOf(from) < keys.indexOf(to);
  }, {from,to});
  if (phone) {
    await touch(cancel ? 'touchCancel' : 'touchEnd');
    await cdp.detach();
  } else {
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
  }
  await page.locator('.rail-dragging').waitFor({state:'detached'});
  // The ghost disappears before Sortable finishes moving the other tiles back.
  if (cancel) await page.waitForFunction(() => [...document.querySelectorAll('.sidebar-desktop-nav [data-page]')]
    .every(tile => !tile.style.transform && !tile.animated));
}

async function drag(page, phone) {
  const box = await page.locator('.app-row .grip').first().boundingBox();
  const x = box.x + box.width/2, y = box.y + box.height/2;
  if (phone) {
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, dy) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints:type==='touchEnd'?[]:[{x,y:y+dy}]});
    await touch('touchStart',0);
    for (const step of [.25,.5,1,1.2]) await touch('touchMove', box.height*step);
    await page.waitForTimeout(120);
    await touch('touchEnd');
  } else {
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x,y+box.height*1.25,{steps:8});
    await page.waitForTimeout(120);
    await page.mouse.up();
  }
}

test('sidebar opens apps from their summaries and locates chats from menus; stars and touch reorder', {skip:!chromium,timeout:150000}, async t => {
  const fixture = await startBrowserTestServer(t,{name:'app-sidebar',entries:['/src/main.js','/src/App.vue'],plugins:[]});
  let browser;
  t.after(async()=>{try {await browser?.close();} finally {await fixture.close();}});
  browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome',args:['--no-sandbox']});
  for (const width of [1440,390,320]) await t.test(`${width}px`, async t => {
    const phone = width < 761, backend = createSelectionBackend(), calls = [], errors = [];
    const docs = ['磁盘空间分布','团队预算试算','线路延迟','各平台问题清单','项目与部门本季度及年度运营成本结构对比表'].map((title,i) => ({title,
      appId:'app_'+i, version:1, latest:1, snapshot:'s_'+i, summary:i===2?'东京和新加坡':'摘要', starred:i<2, favoriteOrder:i,
      lastOpenedAt:i===3?null:100-i, trusted:true, fields:{label:'目录',value:'用量',unit:'GiB'}, view:'breakdown', data:[{目录:'应用',用量:150},{目录:'日志',用量:80}]}));
    const origin = {conversationUuid:'original', title:'原始测试会话 · 监控服务器资源并设计月度维护和容量规划'};
    docs[0].originConversation = origin;
    docs[1].originConversation = {conversationUuid:'manual', title:'控制 Discord 网页版'};
    docs[3].originConversation = {conversationUuid:'manual', title:'控制 Discord 网页版'};
    docs[0].summary = '查看磁盘使用趋势和大目录，按日期对比存储用量';
    docs[1].summary = '对比不同方案的每月支出';
    docs[2].summary = '东京和新加坡七日往返延迟';
    docs[3].summary = '按平台查看待解决的问题';
    docs[4].summary = '按项目核对实际支出和预算';
    const created = [];
    let removed = false;
    const page = await browser.newPage({viewport:{width,height:844},isMobile:phone,hasTouch:phone});
    page.setDefaultTimeout(9000);
    page.on('pageerror',e=>errors.push(e.message));
    t.after(async()=>{if(shots && !t.passed) await page.screenshot({path:`${shots}/${width}-failed.png`}); await page.close();});
    await page.addInitScript(dark=>{
      localStorage.setItem('openbear.notifications.prompt.v1','dismissed');
      localStorage.setItem('openbear.theme.v1',dark?'dark':'light');
      localStorage.setItem('openbear.sidebar.pinned',JSON.stringify(['memory','docs','innerApps']));
      window.addEventListener('openbear:apps-center', e=>window.centerRequest=e.detail);
    },width===320);
    await page.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname, body = req.postDataJSON();
      let {json} = backend.handle({path,body,query:Object.fromEntries(url.searchParams)});
      if (path === '/api/conversations' && req.method()==='POST') created.push(body);
      if (path === '/api/conversation-tree/locate/original' && removed) return route.fulfill({status:404,json:{ok:false,error:'conversation_not_found'}});
      if (path === '/api/conversation-tree/locate/original') json.item = {...json.item,...origin,id:origin.conversationUuid};
      if (path === '/api/conversations/original/state') {
        json = {...json,conversationUuid:'original',conversation:origin,operations:[{opId:'original-op',turnId:'original-turn',
          opType:'user_message',status:'completed',displaySeq:1,payload:{text:'这条消息只在创建应用的原会话中出现', complete:true}}]};
      }
      if (path === '/api/inner-apps') {
        calls.push(body);
        const doc = docs.find(item=>item.appId===body.appId);
        if (body.action==='mark') Object.assign(doc,body,body.starred?{favoriteOrder:-1}:{});
        if (body.action==='reorder') body.appIds.forEach((id,i)=>{docs.find(d=>d.appId===id).favoriteOrder=i;});
        if (body.action==='rename') doc.title=body.title;
        if (body.action==='opened') doc.lastOpenedAt=Date.now();
        json = {ok:true,apps:docs.filter(d=>!d.deleted),doc,lastOpenedAt:doc?.lastOpenedAt,shares:[],columns:['目录','用量'],operations:[]};
      }
      await route.fulfill({json});
    });
    await page.routeWebSocket('**/api/**',backend.socket);
    const button = name=>page.getByRole('button',{name,exact:true}).filter({visible:true}).first();
    const sidebar = page.locator('.app-sidebar-list');
    const labels = () => sidebar.locator('.app-label').allTextContents();
    const show = async () => { if(phone) await button('打开导航').tap(); };
    const opened = () => calls.filter(c=>c.action==='opened').map(c=>c.appId);
    const route = fixture.base+'/chat?id=manual';
    await page.goto(route);
    await show();
    if (phone) {
      await button('资源与设置').click();
      const popup=page.locator('.sidebar-resources-grid');
      await popup.waitFor();
      assert.ok(!(await popup.innerText()).includes('内应用'));
      await button('资源与设置').click();
      await popup.waitFor({state:'hidden'});
    } else {
      await button('内应用').waitFor();
      assert.equal(await button('更多入口').count(),0);
      await button('内应用').click({button:'right'});
      assert.equal(await page.locator('.rail-pin-action').count(),0);
    }
    const rail = page.locator('.sidebar-desktop-nav [data-page]');
    const keys = () => rail.evaluateAll(items => items.map(el => el.dataset.page));
    const initial = await keys();
    assert.deepEqual(initial.slice(0,4), ['console','memory','docs','innerApps']);
    await moveRailIcon(page,phone,'cron','console',true);
    assert.deepEqual(await keys(),initial);
    await moveRailIcon(page,phone,'innerApps','console');
    const sorted = ['innerApps',...initial.filter(key=>key!=='innerApps')];
    assert.equal(page.url(),route,'dragging does not open the app library');
    assert.deepEqual(await keys(),sorted);
    await page.reload();
    await show();
    await rail.first().waitFor();
    assert.deepEqual(await keys(),sorted);
    await page.getByRole('tab',{name:'目录'}).click();
    await button('搜索会话').click();
    await page.getByLabel('搜索目录或会话').fill('Discord');
    await page.getByRole('tab',{name:'目录'}).press('ArrowRight');
    await sidebar.locator('.open-app').first().waitFor();
    assert.deepEqual(await labels(), [0,1,2,4,3].map(i=>docs[i].title));
    assert.ok(await sidebar.locator('.app-scroll').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    assert.ok(calls.some(c=>c.action==='list' && c.includeOrigins===true));
    assert.equal(await sidebar.locator('.more').count(), phone?docs.length:0);
    assert.deepEqual(await sidebar.locator('.open-app small').allTextContents(),[0,1,2,4,3].map(i=>docs[i].summary));
    assert.equal(await sidebar.getByText(`来自 ${origin.title}`,{exact:true}).count(),0);
    const menuItem = name => page.getByRole(phone?'button':'menuitem',{name,exact:true});
    async function menuFor(title) {
      if (phone) await button(`${title}：更多操作`).tap();
      else await sidebar.getByText(title,{exact:true}).click({button:'right'});
      await menuItem('打开').waitFor();
    }
    assert.ok(await sidebar.locator('.app-row').first().evaluate((row,phone)=>{
      const star = row.querySelector('.star').getBoundingClientRect();
      const title = row.querySelector('.open-app').getBoundingClientRect();
      const summary = row.querySelector('.open-app small').getBoundingClientRect();
      return (phone || star.right >= row.getBoundingClientRect().right-1) && title.bottom >= summary.bottom && summary.right <= star.left;
    }, phone));
    if(shots) await page.screenshot({path:`${shots}/${width}-sidebar.png`});
    if (!phone) {
      const row = sidebar.locator('.app-row').first();
      const menu = page.locator('.tree-context-menu');
      for (const offset of [47,185]) {
        const rect = await row.boundingBox();
        const x = Math.round(rect.x+offset), y = Math.round(rect.y+rect.height/2);
        await page.mouse.click(x,y,{button:'right'});
        await menu.waitFor();
        const box = await menu.boundingBox();
        assert.deepEqual([box.x,box.y],[x,y], 'same row, different pointer positions');
        await page.keyboard.press('Escape');
        await menu.waitFor({state:'hidden'});
      }
      assert.equal(await sidebar.locator('footer .pin').count(),0);
    }
    const reordered = page.waitForRequest(req => req.url().endsWith('/api/inner-apps') && req.postDataJSON()?.action==='reorder');
    await drag(page,phone);
    await page.waitForFunction(()=>document.querySelector('.app-label')?.innerText==='团队预算试算');
    assert.deepEqual((await reordered).postDataJSON().appIds,['app_1','app_0']);
    await button('收藏 线路延迟').click();
    await page.waitForFunction(()=>document.querySelector('.app-label')?.innerText==='线路延迟');
    assert.equal((await labels()).length,5);
    await button('取消收藏 线路延迟').click();
    const search = sidebar.getByRole('textbox');
    await search.fill('原始测试会话');
    assert.deepEqual(await labels(),[docs[0].title]);
    await search.fill('东京');
    assert.deepEqual(await labels(),['线路延迟']);
    await search.fill('');
    assert.deepEqual(opened(),[]);
    const editor = page.locator('.reference-editor-content').first();
    if (!phone) await editor.fill('保留这条草稿');
    await sidebar.getByText(docs[3].summary,{exact:true}).click();
    await page.locator('.ia-pane .part[data-key]').first().waitFor();
    if (phone) await page.locator('.ia-pane .ia-close').click();
    else {
      await menuFor(docs[3].title);
      await menuItem('跳转到原会话').click();
    }
    await page.locator('.ia-pane').waitFor({state:'hidden'});
    assert.equal(page.url(),route);
    if (!phone) assert.match(await editor.innerText(),/保留这条草稿/);
    await show();
    await sidebar.locator('section[aria-label="最近使用"] .open-app').first().getByText('各平台问题清单').waitFor();
    assert.deepEqual(opened(),['app_3']);
    await menuFor(docs[3].title);
    if (shots) await page.screenshot({path:`${shots}/${width}-app-menu.png`});
    await menuItem('打开').click();
    await page.locator('.ia-pane .part[data-key]').first().waitFor();
    await page.locator('.ia-pane .ia-close').click();
    await show();
    assert.equal(page.url(),route);
    assert.deepEqual(opened(),['app_3','app_3']);
    await menuFor(docs[2].title);
    assert.equal(await menuItem('跳转到原会话').count(),0);
    await menuItem('重命名').click();
    await page.getByLabel('内应用名称').fill('线路测速');
    if(shots) await page.screenshot({path:`${shots}/${width}-rename.png`});
    await page.locator('.ia-sheet .primary').click();
    if (phone) await button('线路测速：更多操作').tap();
    else {
      const trigger = sidebar.getByRole('button',{name:'线路测速',exact:true});
      await trigger.press('Shift+F10');
      await menuItem('删除').waitFor();
      assert.equal(await menuItem('打开').evaluate(el=>el===document.activeElement),true);
      const bounds = await trigger.evaluate(el=>el.closest('.app-row').getBoundingClientRect().toJSON());
      const menu = await page.getByRole('menu',{name:'线路测速菜单'}).boundingBox();
      assert.ok(Math.abs(menu.x-(bounds.x+bounds.width-8))<=1);
      assert.ok(Math.abs(menu.y-(bounds.y+8))<=1);
    }
    await menuItem('删除').click();
    await button('移到回收站').click();
    await sidebar.getByText('线路测速').waitFor({state:'hidden'});
    await page.getByRole('tab',{name:'目录'}).click();
    assert.equal(await page.getByLabel('搜索目录或会话').inputValue(),'Discord');
    assert.equal(await page.evaluate(()=>localStorage.getItem('openbear:conversation-sidebar-view')),'folders');
    await page.getByRole('tab',{name:'内应用'}).click();
    await menuFor(docs[0].title);
    const back = menuItem('跳转到原会话');
    await back.click();
    await page.waitForURL(fixture.base+'/chat?id=original');
    await page.getByText('这条消息只在创建应用的原会话中出现',{exact:true}).first().waitFor();
    await page.locator('.console-page .animated-title-visible').filter({hasText:origin.title}).first().waitFor();
    assert.deepEqual(created,[]);
    if (shots) await page.screenshot({path:`${shots}/${width}-origin.png`});
    await page.goBack();
    await page.waitForURL(route);
    await show();
    removed = true;
    await menuFor(docs[0].title);
    await back.click();
    await sidebar.getByRole('alert').waitFor();
    await menuFor(docs[0].title);
    assert.equal(await back.count(),0);
    await page.keyboard.press('Escape');
    await menuItem('打开').waitFor({state:'hidden'});
    assert.equal(page.url(),route);
    assert.deepEqual(created,[]);
    if (phone) await button('团队预算试算：更多操作').tap();
    else await sidebar.getByText('团队预算试算',{exact:true}).click({button:'right'});
    await menuItem('分享').click();
    await page.locator('.ia-center').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.centerRequest), {appId:'app_1',section:'share'});
    assert.deepEqual(opened(),['app_3','app_3']);
    assert.deepEqual(errors,[]);
  });
});
