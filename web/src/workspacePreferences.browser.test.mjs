import test from 'node:test';
import assert from 'node:assert/strict';
import playwright from './testing/playwright.cjs';
import {startBrowserTestServer} from './browserTestServer.mjs';
import {createToolFileBackend, uuid} from './toolFileOpenFixture.mjs';

const {chromium} = playwright;
const local = {key:'site-00000000-1234-4567-b123-111111111111', label:'本地书签', url:'https://work.example/', icon:'globe', external:false, keep:true};
const shared = {...local, key:'site-00000000-1234-4567-b123-222222222222', label:'共用书签'};
const second = {...local, key:'site-00000000-1234-4567-b123-333333333333', label:'另一入口', url:'https://docs.example/'};

// Mount the actual controller workspace, including its real global event client.
// Only the preload and controller endpoints are fixtures; never use an account.
test('OBd preferences: live partial groups, local-only actions, global wake and old hosts', {skip:!chromium,timeout:180000}, async t => {
  const fixture = await startBrowserTestServer(t, {name:'workspace-preferences', entries:['/src/main.js','/src/App.vue'], plugins:[]});
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await fixture.close(); } });
  browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args:['--no-sandbox']});
  async function workspace(t, mode, width, dark = false) {
    const page = await browser.newPage({viewport:{width, height:900}, reducedMotion:'reduce', isMobile:width < 760, hasTouch:width < 760});
    const api = createToolFileBackend(), errors = [], sockets = [];
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    page.setDefaultTimeout(12000);
    page.on('pageerror', error => errors.push(error.stack || error.message));
    await page.addInitScript(({mode, local, dark}) => {
      if (window !== top) return;
      localStorage.setItem('openbear.notifications.prompt.v1','dismissed');
      localStorage.setItem('openbear.theme.v1', dark ? 'dark' : 'light');
      if (!localStorage.getItem('openbear.sidebar.shortcuts.v1')) {
        localStorage.setItem('openbear.sidebar.shortcuts.v1',JSON.stringify({sites:[local],more:[local.key,'skills']}));
        localStorage.setItem('openbear.sidebar.order',JSON.stringify(['docs',local.key,'console','skills']));
        localStorage.setItem('openbear:conversation-sidebar-view','folders');
        localStorage.setItem('openbear.console.overview.v1',JSON.stringify({collapsed:true,folded:['memory','files']}));
      }
      window.packets = []; window.forgotten = []; window.opened = [];
      if (mode !== 'web') window.obd = {
        activity(){}, settingsStatus(state){ window.connection = state.state; },
        onSettingsEvent(fn){ window.receive = fn; },
        async openSite(spec){ window.opened.push(spec.id); return true; },
        async forgetSite(key){ window.forgotten.push(key); },
        ...(mode === 'main' && {syncPreferences(packet){ window.packets.push(structuredClone(packet)); }}),
      };
    }, {mode,local,dark});
    await page.route('https://*.example/**', route => route.abort());
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/client/preferences') errors.push('renderer used a sync HTTP endpoint');
      if (url.pathname === '/api/inner-apps') return route.fulfill({json:{ok:true, apps:[], pinned:[]}});
      return route.fulfill(api.handle({path:url.pathname, query:Object.fromEntries(url.searchParams)}));
    });
    await page.routeWebSocket('**/api/**', ws => {
      if (new URL(ws.url()).pathname === '/api/events/ws') sockets.push(ws);
      api.socket(ws);
    });
    const apply = data => page.evaluate(data => window.receive('preferences', {data}), data);
    const drain = () => page.evaluate(() => window.packets.splice(0));
    const stored = () => page.evaluate(() => ({
      ...JSON.parse(localStorage.getItem('openbear.sidebar.shortcuts.v1')),
      order:JSON.parse(localStorage.getItem('openbear.sidebar.order')),
      layout:{sidebar:localStorage.getItem('openbear:conversation-sidebar-view'), ...JSON.parse(localStorage.getItem('openbear.console.overview.v1'))},
    }));
    return {page, sockets, apply, drain, stored};
  }

  await t.test('workspace is ready on a non-chat route, then follows live changes without echo', async t => {
    const {page,sockets,apply,drain,stored} = await workspace(t,'main',1440);
    const rail = page.locator('.sidebar-rail');
    const panel = page.locator('.session-overview');
    const button = (name, area = page) => area.getByRole('button', {name,exact:true}).filter({visible:true}).first();
    await page.goto(`${fixture.base}/memory`,{timeout:30000});
    await page.waitForFunction(() => window.connection === 'online');
    assert.equal(await panel.count(), 0);
    const [initial, ...extra] = await drain();
    assert.deepEqual(extra, []);
    assert.equal(initial.type, 'snapshot');
    assert.deepEqual(initial.data.sites,[local]);
    assert.deepEqual(initial.data.layout, {sidebar:'folders',collapsed:true,folded:['memory','files']});
    assert.deepEqual(initial.data.navigation.more, [local.key,'skills']);
    assert.deepEqual(initial.data.navigation.order.slice(0,4), ['docs',local.key,'console','skills']);
    assert.ok(initial.data.navigation.order.includes('instances'));
    const layout = {sidebar:'recent',collapsed:false,folded:['tasks']};
    await apply({layout});
    await apply({sites:[shared,second]});
    const data = await stored();
    assert.deepEqual(data.layout,layout);
    assert.deepEqual(data.sites,[shared,second]);
    assert.deepEqual(data.more,[shared.key,'skills']);
    assert.deepEqual(data.order,[...initial.data.navigation.order.map(key => key === local.key ? shared.key : key),second.key]);
    await button('更多',rail).click();
    await button(shared.label,page.locator('.shortcut-menu')).click();
    assert.deepEqual(await page.evaluate(() => window.opened),[shared.key]);
    const order = data.order.filter(key => key !== second.key).reverse();
    await apply({navigation:{order,more:['docs',shared.key]}});
    await rail.locator(`[data-page="${second.key}"]`).waitFor();
    assert.deepEqual((await stored()).sites,[shared,second]);
    await page.evaluate(() => window.receive('preferences-request'));
    assert.deepEqual(await drain(),[{type:'snapshot',data:{sites:[shared,second],layout,navigation:{order:[...order,second.key],more:['docs',shared.key]}}}]);
    await apply({sites:[second]});
    assert.deepEqual(await page.evaluate(() => window.forgotten),[local.key,shared.key]);
    await page.evaluate(conversationUuid => window.dispatchEvent(new CustomEvent('openbear:open-conversation',{detail:{conversationUuid}})),uuid);
    const task = panel.locator('[data-section=tasks] .ov-fold');
    await task.waitFor();
    assert.equal(await task.getAttribute('aria-expanded'),'false');
    await page.locator('[data-sidebar-view=recent][aria-selected=true]').waitFor();
    await task.click();
    await button('收起会话概览',panel).click();
    await page.locator('[data-sidebar-view=folders]').click();
    assert.deepEqual(await drain(),[
      {type:'changed',data:{layout:{sidebar:'recent',collapsed:false,folded:[]}}},
      {type:'changed',data:{layout:{sidebar:'recent',collapsed:true,folded:[]}}},
      {type:'changed',data:{layout:{sidebar:'folders',collapsed:true,folded:[]}}},
    ]);
    await apply({layout});
    await task.waitFor();
    assert.equal(await task.getAttribute('aria-expanded'),'false');
    await page.locator('[data-sidebar-view=recent][aria-selected=true]').waitFor();
    await page.locator('[data-sidebar-view=apps]').click();
    await apply({layout:{...layout,sidebar:'folders'}});
    await page.locator('[data-sidebar-view=apps][aria-selected=true]').waitFor();
    assert.deepEqual(await drain(),[]);
    await page.locator('[data-sidebar-view=folders]').click();
    const tile = rail.locator(`[data-page="${second.key}"]`);
    await tile.press('Alt+ArrowUp');
    const reordered = await stored();
    assert.deepEqual(await drain(),[{type:'changed',data:{navigation:{order:reordered.order,more:reordered.more}}}]);
    await tile.click({button:'right'});
    await button('编辑站点',page.locator('.shortcut-menu')).click();
    const sheet = page.locator('.shortcut-sheet:visible');
    await sheet.getByPlaceholder('docs.example',{exact:true}).fill('已改名');
    await button('保存',sheet).click();
    await sheet.waitFor({state:'hidden'});
    assert.deepEqual(await drain(),[{type:'changed',data:{sites:[{...second,label:'已改名'}]}}]);
    // Navigation can also precede its sites. Remember a slot, not a launcher.
    const nav = {order:[local.key,...reordered.order],more:[local.key,...reordered.more]};
    await apply({navigation:nav});
    const before = await stored();
    assert.deepEqual(before.order,nav.order);
    assert.deepEqual(before.more,nav.more);
    assert.deepEqual(before.sites,[{...second,label:'已改名'}]);
    sockets.at(-1).send(JSON.stringify({type:'preference-sync',revision:7}));
    sockets.at(-1).send(JSON.stringify({type:'preference-sync',revision:7}));
    await page.waitForFunction(() => window.packets.length >= 2);
    assert.deepEqual(await drain(),[{type:'wake'},{type:'wake'}]);
    sockets.at(-1).send(JSON.stringify({type:'reconnect'}));
    await page.waitForFunction(() => window.packets.length > 0);
    assert.equal(sockets.length,2);
    assert.deepEqual(await drain(),[{type:'wake'}]);
    await page.reload({timeout:30000});
    await page.waitForFunction(() => window.connection === 'online');
    assert.deepEqual(await drain(),[{type:'snapshot',data:{sites:before.sites,layout:before.layout,navigation:nav}}]);
    await apply({sites:[...before.sites,local]});
    await button('更多',rail).click();
    const menu = page.locator('.shortcut-menu');
    await button(local.label,menu).waitFor();
    await button('添加站点',menu).click();
    await sheet.locator('[inputmode=url]').fill('new.example');
    await button('地球',sheet).click();
    await button('添加',sheet).click();
    await sheet.waitFor({state:'hidden'});
    const added = await stored();
    assert.equal(added.sites.at(-1).url,'https://new.example/');
    assert.deepEqual(await drain(),[{type:'changed',data:{sites:added.sites,navigation:{order:added.order,more:added.more}}}]);
    await rail.locator(`[data-page="${added.sites.at(-1).key}"]`).click({button:'right'});
    await button('编辑站点',menu).click();
    await button('移除',sheet).click();
    await button('确认移除',sheet).click();
    assert.deepEqual(await drain(),[{type:'changed',data:{sites:[...before.sites,local],navigation:nav}}]);
  });

  for (const [mode,width,dark] of [['old',1440,true],['web',390,true],['web',320,false]]) await t.test(`${mode} ${width}px retains local behavior`, async t => {
    const {page,apply,stored,drain} = await workspace(t,mode,width,dark);
    await page.goto(`${fixture.base}/chat?id=${uuid}`,{timeout:30000});
    if (mode === 'old') {
      await page.waitForFunction(() => window.connection === 'online');
      await apply({sites:[],layout:{sidebar:'recent',collapsed:false,folded:[]}});
      await page.evaluate(() => window.receive('preferences-request'));
      await page.getByRole('button',{name:'展开会话概览'}).click();
    } else {
      await page.getByRole('button',{name:'打开导航',exact:true}).filter({visible:true}).first().tap();
      assert.equal(await page.locator('.session-overview').count(),0);
    }
    await page.locator('[data-sidebar-view=folders][aria-selected=true]').waitFor();
    await page.locator('[data-sidebar-view=recent]').click();
    const data = await stored();
    assert.deepEqual(data.layout,{sidebar:'recent',collapsed:mode === 'web',folded:['memory','files']});
    assert.deepEqual(data.sites,[local]);
    assert.deepEqual(await drain(),[]);
  });
});
