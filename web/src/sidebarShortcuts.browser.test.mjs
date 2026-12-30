import test from 'node:test';
import assert from 'node:assert/strict';
import playwright from './testing/playwright.cjs';
import {startBrowserTestServer} from './browserTestServer.mjs';
import {createToolFileBackend, uuid} from './toolFileOpenFixture.mjs';

const {chromium} = playwright;
test('sidebar groups, custom sites and conversation memory actions on real pages', {skip: !chromium, timeout:180000}, async t => {
  const fixture = await startBrowserTestServer(t, {name:'sidebar-shortcuts', entries:['/src/main.js','/src/App.vue'], plugins:[]});
  const browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args:['--no-sandbox']});
  t.after(async () => { try { await browser.close(); } finally { await fixture.close(); } });
  for (const width of [1440,390,320]) await t.test(`${width}px`, async t => {
    const phone = width < 760;
    const context = await browser.newContext({viewport:{width,height:850}, isMobile:phone, hasTouch:phone, reducedMotion:'reduce'});
    t.after(() => context.close());
    const page = await context.newPage(), backend = createToolFileBackend(), errors = [], writes = [];
    page.setDefaultTimeout(12000);
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(dark => {
      localStorage.setItem('openbear.notifications.prompt.v1','dismissed');
      localStorage.setItem('openbear.theme.v1',dark ? 'dark' : 'light');
    }, width === 390);
    const memory = {memoryUuid:'memo',scopeType:'conversation',conversationUuid:uuid,revision:5,name:'行程安排',body:'晚上散步。'};
    await page.route('**/api/**', r => {
      const req = r.request(), {pathname:path,searchParams} = new URL(req.url());
      const ok = data => r.fulfill({json:{ok:true,...data}});
      if (path.endsWith('/task-memories')) return ok({items:writes.length?[]:[memory],activeTotal:writes.length?0:1});
      if (path.endsWith('/task-memories/memo')) {
        if (req.method() === 'DELETE') writes.push(req.postDataJSON());
        return ok({memory:{...memory,deletedAt:writes.length?1:null}});
      }
      return r.fulfill(backend.handle({path,query:Object.fromEntries(searchParams)}));
    });
    let visits=0,icons=0;
    await context.route('https://demo.example/**', r => {
      // No CORS access to the entry document: the public PNG still works.
      if (r.request().resourceType() === 'fetch') return r.fulfill({contentType:'text/html',body:'<head></head>'});
      if (r.request().url().endsWith('/favicon.ico')) return r.fulfill({status:404});
      if (r.request().url().endsWith('/favicon.png')) {
        icons++;
        return r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="7" fill="green"/></svg>'});
      }
      visits++;
      return r.fulfill({contentType:'text/html', body:'<input aria-label="draft">'});
    });
    await page.routeWebSocket('**/api/**',backend.socket);
    const button = (name,area=page) => area.getByRole('button',{name,exact:true}).filter({visible:true}).first();
    const rail = page.locator('.sidebar-rail'), menu = page.locator('.shortcut-menu'), sheet = page.locator('.shortcut-sheet:visible');
    const more = () => button('更多',rail).click();
    const open = async () => { if (phone) await button('打开导航').tap(); };
    await page.goto(`${fixture.base}/chat?id=${uuid}`,{timeout:30000});
    if (!phone) {
      const panel=page.locator('.session-overview');
      await panel.locator('[data-memory=memo]').click();
      await button('删除会话记忆',panel).click();
      const confirm=page.locator('.task-memory-confirm:visible');
      await button('取消',confirm).click();
      assert.equal(writes.length,0);
      await button('删除会话记忆',panel).click();
      await button('删除',confirm).click();
      await panel.getByText('暂无会话记忆').waitFor();
      assert.deepEqual(writes,[{scopeType:'conversation',revision:5}]);
    }
    await open(); await more();
    await menu.getByText(/还没有收起/).waitFor();
    await button('整理快捷栏',menu).click();
    for (const key of ['skills','mcp']) await button('收起',sheet.locator(`[data-key=${key}]`)).click();
    await button('上移 MCP 管理',sheet).click();
    await button('完成',sheet).click();
    await sheet.waitFor({state:'hidden'});
    await more();
    assert.deepEqual(await menu.locator('.shortcut-row span').allInnerTexts(), ['MCP 管理','Skills']);
    if (!phone) {
      const grips = menu.locator('.shortcut-grip');
      const source = await grips.first().boundingBox(), dest = await grips.last().boundingBox();
      await page.mouse.move(source.x + 10, source.y + 10);
      await page.mouse.down();
      await page.mouse.move(dest.x + 10, dest.y + dest.height - 2, {steps:12});
      await page.mouse.up();
      await menu.locator('.shortcut-row').first().filter({hasText:'Skills'}).waitFor();
    }
    await button('添加站点',menu).click();
    await sheet.locator('[inputmode=url]').fill('demo.example/board');
    await sheet.getByPlaceholder('demo.example',{exact:true}).fill('示例站点');
    assert.ok(await sheet.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await button('添加',sheet).click();
    await sheet.waitFor({state:'hidden'});
    const site=rail.locator('[data-page^="site-"]');
    await site.locator('img[src$="/favicon.png"]').waitFor();
    await site.locator('img').evaluate(el => el.decode());
    await page.reload({timeout:30000}); await open();
    await more(); assert.deepEqual(await menu.locator('.shortcut-row span').allInnerTexts(), phone ? ['MCP 管理','Skills'] : ['Skills','MCP 管理']);
    await page.keyboard.press('Escape');
    await site.click();
    const input=page.frameLocator('.sidebar-site-view iframe').locator('input');
    await input.fill('untouched');
    await button('返回会话',page.locator('.sidebar-site-view')).click();
    await open(); await site.click();
    assert.equal(await input.inputValue(),'untouched');
    assert.equal(visits,1); assert.ok(icons>0);
    await button('返回会话',page.locator('.sidebar-site-view')).click(); await open();
    await site.click({button:'right'}); await button('编辑站点',menu).click();
    await sheet.locator('input[type=checkbox]').last().uncheck();
    await button('保存',sheet).click(); await sheet.waitFor({state:'hidden'});
    await site.click(); await input.fill('discard');
    await button('返回会话',page.locator('.sidebar-site-view')).click(); await open(); await site.click();
    assert.equal(await input.inputValue(),'');
    await button('返回会话',page.locator('.sidebar-site-view')).click(); await open();
    await site.click({button:'right'}); await button('编辑站点',menu).click();
    await sheet.locator('input[type=checkbox]').first().check();
    await button('保存',sheet).click(); await sheet.waitFor({state:'hidden'});
    const popup = context.waitForEvent('page',{timeout:10000});
    await site.click(); const target = await popup;
    await target.waitForURL('https://demo.example/board'); await target.close();
    await site.click({button:'right'}); await button('编辑站点',menu).click();
    await button('移除',sheet).click(); await button('确认移除',sheet).click();
    await site.waitFor({state:'detached'});
    await more(); await button('MCP 管理',menu).click({button:'right'});
    await button('移回快捷栏',menu).click(); await rail.locator('[data-page=mcp]').waitFor();
    assert.deepEqual(errors,[]);
  });
  await t.test('remote deletion never turns an open editor into a new bookmark', async t => {
    const context=await browser.newContext({viewport:{width:1240,height:840}});
    t.after(()=>context.close());
    const page=await context.newPage(),backend=createToolFileBackend();
    page.setDefaultTimeout(10000);
    await page.addInitScript(()=>{
      window.obd={syncPreferences(){},onSettingsEvent(cb){window.receive=cb}};
      localStorage.setItem('openbear.notifications.prompt.v1','dismissed');
      const site={key:'site-12345678-abcd-4123-b123-123456789abc',label:'站点',url:'https://demo.example/',icon:'compass',keep:true,external:false};
      localStorage.setItem('openbear.sidebar.shortcuts.v1',JSON.stringify({sites:[site]}));
    });
    await page.route('**/api/**', r=>{
      const {pathname:path,searchParams}=new URL(r.request().url());
      return r.fulfill(backend.handle({path,query:Object.fromEntries(searchParams)}));
    });
    await page.routeWebSocket('**/api/**',backend.socket);
    await page.goto(`${fixture.base}/chat?id=${uuid}`,{timeout:30000});
    const site=page.locator('.sidebar-rail [data-page^="site-"]');
    await site.click({button:'right'});
    await page.getByRole('button',{name:'编辑站点',exact:true}).click();
    const sheet=page.locator('.shortcut-sheet:visible');
    const label=sheet.getByPlaceholder('demo.example',{exact:true});
    await label.fill('仍在编辑');
    await page.evaluate(()=>window.receive('preferences',{data:{sites:[]}}));
    await site.waitFor({state:'detached'});
    await sheet.getByRole('button',{name:'保存',exact:true}).click();
    await sheet.getByText(/该站点已被移除/).waitFor();
    assert.equal(await label.inputValue(),'仍在编辑');
    assert.equal(await site.count(),0);
    assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('openbear.sidebar.shortcuts.v1')).sites),[]);
  });
});
