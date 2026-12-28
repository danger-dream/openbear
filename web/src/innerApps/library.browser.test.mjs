import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from '../browserTestServer.mjs';
import {createSelectionBackend} from '../conversationSelectionFixture.mjs';
const {chromium} = createRequire(import.meta.url)('../testing/playwright.cjs');
const shots = process.env.OPENBEAR_SCREENSHOT_DIR;
const entry = `import '/src/monaco-worker.js'; import '/src/theme.js'; import {createApp} from 'vue';
import ElementPlus from 'element-plus'; import * as Icons from '@element-plus/icons-vue';
import 'element-plus/dist/index.css'; import 'element-plus/theme-chalk/dark/css-vars.css';
import '/src/style.css'; import '/src/dark-theme.css'; import '/src/admin-mobile.css'; import '/src/mobile-overlays.css'; import '/src/mobile-inputs.css';
import App from '/src/App.vue'; const app=createApp(App); app.use(ElementPlus);
for(const [name,component] of Object.entries(Icons)) app.component(name, component); app.mount('#app');`;
const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><script>window.__OPENBEAR_AUTH_MODE__='controller'</script></head><body><div id="app"></div><script type="module" src="/@id/__x00__virtual:library"></script></body></html>`;

function data() {
  const titles = ['磁盘空间分布','各平台问题清单','线路延迟','团队预算试算'];
  const summaries = ['系统盘剩余 70 GiB，应用占用最多。','共 8 个问题，3 项已复现。','东京和新加坡近七天延迟对比。','调整人数查看预算。'];
  return titles.map((title,i) => ({title, appId:'app_'+i, version:1, latest:1, snapshot:'s_'+i, updatedAt:Date.now()-i*6000000,
    summary:summaries[i],starred:!i,trusted:true,fields:{label:'目录',value:'用量',unit:'GiB'},view:['breakdown','compare','trend','html'][i],
    data:[{目录:'应用',用量:150},{目录:'日志',用量:80}]}));
}

test('app library uses normal navigation and opens a report without visiting management', {skip:!chromium,timeout:120000}, async t => {
  const fixture = await startBrowserTestServer(t,{name:'app-library',entries:['virtual:library'],plugins:[{
    name:'app-library',resolveId(id){if(id==='virtual:library')return '\0virtual:library';},load(id){if(id==='\0virtual:library')return entry;},
    configureServer(server){server.middlewares.use((req,res,next)=>{
      if(!['/chat','/'].includes(req.url.split('?')[0])) return next();
      res.setHeader('content-type','text/html');res.end(html);
    });},
  }]});
  let browser;
  t.after(async()=>{try {await browser?.close();} finally {await fixture.close();}});
  browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome',args:['--no-sandbox']});
  for (const width of [1440,390]) await t.test(`${width}px`, async t => {
    const phone = width < 761, backend = createSelectionBackend(), docs = data(), calls = [], errors = [];
    const task = {runId:'run_1', appId:docs[3].appId, version:1, operation:'calculate', state:'paused'};
    docs[3].manifest = {actions:[{name:'calculate',input:{type:'object',properties:{people:{type:'integer',title:'人数'}},required:['people'],additionalProperties:false}}]};
    let resumed;
    const page = await browser.newPage({viewport:{width,height:866},isMobile:phone,hasTouch:phone});
    page.setDefaultTimeout(8000);
    page.on('pageerror',e=>errors.push(e.message));
    t.after(async()=>{if (shots && !t.passed) await page.screenshot({path:`${shots}/${width}-last.png`}); await page.close();});
    await page.addInitScript(dark=>{localStorage.setItem('openbear.notifications.prompt.v1','dismissed');localStorage.setItem('openbear.theme.v1',dark?'dark':'light');},phone);
    await page.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname, body = req.postDataJSON();
      let {json} = backend.handle({path,body,query:Object.fromEntries(url.searchParams)});
      if (path === '/api/inner-apps') {
        calls.push(body.action);
        const doc = docs.find(item=>item.appId===body.appId);
        if (body.action==='mark') doc.starred=body.starred;
        json = {ok:true,apps:body.deleted?[]:docs,doc,runs:[],shares:[],columns:['目录','用量'],operations:[]};
        if (body.action==='runs') json.runs = [task];
        if (body.action==='task') json = {...task,ok:true};
        if (body.action==='resume') {
          resumed = body.args;
          json = {...task,ok:true,state:'completed'};
        }
        if (body.action==='share_preview') json = {ok:true,previewId:'preview',doc:{title:body.title,view:doc.view,data:doc.data,fields:doc.fields,operations:[]}};
        if (body.action==='selection') Object.assign(json,{kind:'app_selection',id:doc.appId,itemId:`sel_${'a'.repeat(32)}`,version:doc.version,snapshot:doc.snapshot,indices:body.indices,values:body.values,label:'磁盘 · 日志'});
      }
      await route.fulfill({json});
    });
    await page.routeWebSocket('**/api/**',backend.socket);
    const button = name=>page.getByRole('button',{name,exact:true}).filter({visible:true}).first();
    async function shot(name) {
      if (!shots) return;
      await page.waitForTimeout(360);
      await page.screenshot({path:`${shots}/${width}-${name}.png`});
    }
    await page.goto(fixture.base+'/chat?id=manual');
    if(phone) await button('打开导航').click();
    await page.getByRole('tab',{name:'内应用'}).click();
    await button('管理全部内应用').waitFor();
    await shot('nav');
    await button('管理全部内应用').click();
    const row = button(docs[0].title);
    await row.waitFor();
    assert.equal(new URL(page.url()).search,'?page=apps');
    await page.goBack();
    await page.locator('.console-page').waitFor();
    await page.goForward();
    await row.waitFor();
    await page.reload();
    await row.waitFor();
    assert.equal(await page.locator('.sidebar-apps').count(),0);
    await shot('list');
    await button('运行记录').click();
    await button('查看进度').click();
    await page.getByLabel('人数').fill('4');
    await button('继续运行').click();
    await page.locator('.ia-center').getByText('已完成',{exact:true}).waitFor();
    assert.deepEqual(resumed,{people:4});
    await page.locator('.ia-center .el-drawer__close-btn').click();
    await page.locator('.ia-center').waitFor({state:'hidden'});
    await page.locator('.ia-library-tabs').getByText('收藏').click();
    assert.equal(await page.locator('.ia-entry').count(),1);
    await button('全部').click();
    const search = page.getByLabel('搜索内应用');
    await search.fill('磁盘');
    await row.click();
    const rank = page.locator('.ia-pane .ia-stage:not(.preparing) .part[data-key]').nth(1);
    await rank.click();
    await shot('viewer');
    await button('关闭全屏').click();
    await page.locator('.ia-pane').waitFor({state:'hidden'});
    assert.equal(await search.inputValue(),'磁盘');
    await button('管理 磁盘空间分布').click();
    await button('分享').waitFor();
    assert.equal(await page.getByText('资源与信任',{exact:true}).count(),0);
    assert.equal(await page.getByText('供模型使用',{exact:true}).count(),0);
    await shot('manage');
    await button('分享').click();
    await page.getByLabel('访客标题').fill('空间分析');
    for (const box of await page.locator('.ia-center input[type=checkbox]').all()) await box.check();
    await button('生成访客预览').click();
    await page.getByText('访客预览 · 第 1 版').waitFor();
    await shot('preview');
    assert.ok(!calls.includes('share_create'));
    await page.locator('.ia-center .el-drawer__close-btn').click();
    await page.locator('.ia-center').waitFor({state:'hidden'});
    await row.click();
    await rank.waitFor();
    if (await rank.getAttribute('aria-pressed') !== 'true') await rank.click();
    await button('带入聊天').waitFor();
    if (!phone) {
      await page.locator('.ia-pane').getByRole('button',{name:'修改', exact:true}).click();
    } else await button('带入聊天').click();
    await page.locator('.reference-editor .app-selection-node').first().waitFor();
    assert.ok(calls.includes('selection'));
    if (!phone) assert.match(await page.locator('.reference-editor').first().innerText(), /请在这个应用上修改/);
    await shot('draft');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.deepEqual(errors,[]);
  });
});
