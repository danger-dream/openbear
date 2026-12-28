import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from '../../browserTestServer.mjs';
const {chromium} = createRequire(import.meta.url)('../../testing/playwright.cjs');

const entry = `import {createApp,h} from 'vue';
import Share from '/src/innerApps/share/ShareSettings.vue';
import Guest from '/src/innerApps/share/Guest.vue';
import '/src/theme-tokens.css';
import '/src/innerApps/center.css';
const page = location.pathname==='/visitor' ? Guest : {render:()=>h(Share,{doc:window.sample})};
createApp(page).mount('#app');`;
const html = '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><main id="app" class="ia-manager"></main><script type="module" src="/@id/__x00__virtual:share"></script>';
const sample = {appId:'app_1',version:2,latest:2,title:'费用试算',trusted:true,view:'html',data:{currency:'CNY',fees:[1,2]},fields:{},
  html:`<button id="add">调整</button><button id="sync">同步</button><output>0</output><script>
  let n=ob.state.get()?.n||0; const result=document.querySelector('output');result.textContent=n;
  document.querySelector('#sync').onclick=()=>ob.call('run',{}).then(()=>result.textContent='执行',()=>result.textContent='不可用');
  document.querySelector('#add').onclick=()=>{result.textContent=++n;ob.state.set({n})};</script>`};

test('preview and visitor render separate interactive copies; table sharing stays opt-in', {skip:!chromium,timeout:90000},async t=>{
  const fixture=await startBrowserTestServer(t,{name:'app-share',entries:['virtual:share'],plugins:[{
    name:'sharing',resolveId(id){if(id==='virtual:share')return '\0virtual:share';},load(id){if(id==='\0virtual:share')return entry;},
    configureServer(server){server.middlewares.use((req,res,next)=>{
      if(!['/owner','/visitor'].includes(req.url))return next();
      res.setHeader('content-type','text/html');res.end(html);
    });},
  }]});
  let browser;
  t.after(async()=>{await browser?.close();await fixture.close();});
  browser=await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome',args:['--no-sandbox']});
  const calls=[],errors=[];
  let projection;
  async function pageFor(path,width){
    const page=await browser.newPage({viewport:{width,height:840},hasTouch:width<760,isMobile:width<760});
    page.setDefaultTimeout(6000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(doc=>{window.sample=doc;window.__OPENBEAR_AUTH_MODE__='controller'},sample);
    await page.route('**/api/**',async route=>{
      const body=route.request().postDataJSON();calls.push(body);
      if(body.action==='share_preview') projection=body.interactive
        ? {...sample,operations:[],interactive:true} : {title:body.title,view:'table',data:[{currency:'CNY'}],fields:{},operations:[]};
      await route.fulfill({json:{shares:[],interactive:true,operations:[{name:'run',title:'执行任务',reason:'unsupported'}],columns:['currency'],previewId:'preview',doc:projection,
        session:'demo',now:Date.now(),expiresAt:Date.now()+60000}});
    });
    await page.goto(fixture.base+path);
    return page;
  }
  const owner=await pageFor('/owner',1240);
  const byText=text=>owner.getByText(text,{exact:true});
  await byText('分享结果').waitFor();
  await byText('分享程序').click();
  await owner.getByRole('button',{name:/下载应用包/}).waitFor();
  assert.equal(await owner.getByLabel('访客标题').isVisible(),false);
  await byText('分享结果').click();
  assert.equal(await owner.getByLabel('访客标题').inputValue(),sample.title);
  assert.equal(await owner.locator('input[type=checkbox]').count(),0);
  await owner.getByLabel('展示内容').selectOption('fields');
  await owner.getByLabel(/币种/).check();
  await byText('生成访客预览').click();
  await owner.getByRole('cell',{name:'CNY'}).waitFor();
  assert.equal(calls.at(-1).interactive,false);
  await byText('返回修改').click();
  await owner.getByLabel('展示内容').selectOption('copy');
  await byText('生成访客预览').click();
  const frame=p=>p.frameLocator('iframe');
  await frame(owner).locator('#add').click();
  assert.equal(await frame(owner).locator('output').innerText(),'1');
  assert.equal(calls.at(-1).hours,24);
  assert.equal(calls.at(-1).interactive,true);
  assert.deepEqual(calls.at(-1).columns,[]);
  assert.equal(calls.at(-1).operations,undefined);
  assert.equal(calls.at(-1).maskPaths,true);
  assert.ok(await byText('确认创建链接').isEnabled());
  const a=await pageFor('/visitor#'+'a'.repeat(43),390);
  const b=await pageFor('/visitor#'+'b'.repeat(43),320);
  await frame(a).locator('#add').tap();
  assert.equal(await frame(a).locator('output').innerText(),'1');
  assert.equal(await frame(b).locator('output').innerText(),'0');
  await a.getByText(/后台操作不可用/).waitFor();
  await frame(a).locator('#sync').tap();
  await frame(a).getByText('不可用',{exact:true}).waitFor();
  assert.equal(await b.locator('iframe').getAttribute('sandbox'),'allow-scripts');
  assert.ok(await b.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);
  assert.ok(calls.every(c=>['share_list','share_preview','open','alive'].includes(c.action)));
});
