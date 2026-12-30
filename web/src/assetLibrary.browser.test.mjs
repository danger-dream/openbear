import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowserTestServer } from './browserTestServer.mjs';
import playwright from './testing/playwright.cjs';

const { chromium } = playwright;
const entry = `import '/src/monaco-worker.js'; import {createApp} from 'vue'; import ElementPlus from 'element-plus';
import 'element-plus/dist/index.css'; import 'element-plus/theme-chalk/dark/css-vars.css'; import '/src/style.css'; import '/src/dark-theme.css';
import '/src/admin-mobile.css'; import '/src/mobile-overlays.css'; import '/src/mobile-inputs.css';
import MemoryView from '/src/views/MemoryView.vue'; import SecretsView from '/src/views/SecretsView.vue'; import DocsView from '/src/views/DocsView.vue';
import {trackSelection} from '/src/assistant/pageContext.js'; trackSelection();
import {runPageRequest} from '/src/assistant/pageActions.js'; window.inspectFields=()=>runPageRequest({action:'read',params:{}});
const page = {entries:MemoryView, secrets:SecretsView, docs:DocsView}[location.search.slice(1)];
createApp(page).use(ElementPlus).mount('#app');`;
const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#app{height:100%;margin:0}</style></head><body><main id="app"></main><script type="module" src="/@id/__x00__virtual:asset-library"></script></body></html>';

function sample() {
  const base = {enabled:1,archived:0,grp:'',updated_at:1796000000};
  const archived = {...base, id:3, archived:1, enabled:0, name:'历史备份', title:'历史备份', updated_at:1796100000};
  return {
    entries: [{...base,id:1,title:'项目协作约定',body:'## 交付标准\n\n实际检查桌面和手机。',grp:'项目',sort:20,ref:'team',expanded:1},
      {...base,id:2,title:'使用偏好',body:'默认中文',sort:10,ref:'style',expanded:0,updatedAt:1796100000}, {...archived,ref:'old',grp:'旧资料',expanded:1},
      {...base,id:4,title:'常用约定',body:'同组可排序',sort:30,ref:'common',expanded:1,updatedAt:1796050000},
      {...base,id:5,title:'项目说明',body:'按需使用',grp:'项目',sort:40,ref:'project',expanded:0}],
    docs: [{...base,id:1,title:'备份说明',name:'backup',content:'## 选择快照\n\n'+'一段正文。\n\n'.repeat(42)+'## 检查\n\n核对结果',summary:'使用方法',tags:'备份',project:'运维'},
      {...base,id:2,title:'开发环境',name:'dev',grp:'工程',content:'只在正文里出现的关键词'}, {...archived,content:'归档正文独有的词'}],
    secrets: [{...base,id:1,name:'控制台',tags:'开发,测试',kv:[{key:'账号',value:'sample-user'}, {key:'密码',value:'first-example'}]},
      {...base,id:2,name:'云服务',grp:'云平台',last_used_at:1796100000,kv:[{key:'账号',value:'another-user'}, {key:'密码',value:'second-example'}]}, {...archived,kv:[{key:'密码',value:'archive-secret'}]}],
  };
}

test('library pages: content first, per-field reveal, scoped search, ordering and safe edits', {skip: !chromium, timeout:180000}, async t => {
  const fixture = await startBrowserTestServer(t, {name:'asset-library', entries:['virtual:asset-library'], plugins:[{
    name:'asset-library', resolveId:id => id==='virtual:asset-library' ? '\0'+id : undefined,
    load:id => id==='\0virtual:asset-library' ? entry : undefined,
    configureServer(server) {server.middlewares.use((req,res,next) => {
      if (!req.url.startsWith('/fixture?')) return next();
      res.setHeader('content-type','text/html');res.end(html);
    });},
  }]});
  let browser;
  t.after(async()=>{try {await browser?.close();} finally {await fixture.close();}});
  browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome',headless:true,args:['--no-sandbox']});
  for (const width of [1200,390]) await t.test(`${width}px`,async t=>{
    const phone=width===390, data=sample(), calls=[],errors=[];
    const page=await browser.newPage({viewport:{width,height:844},isMobile:phone,hasTouch:phone,permissions:['clipboard-read','clipboard-write']});
    t.after(()=>page.close());page.setDefaultTimeout(8500);
    page.on('pageerror', e=>errors.push(e.message));
    await page.route('**/api/**', async route=>{
      const req=route.request(),url=new URL(req.url()), [, , , kind, id]=url.pathname.split('/');
      const body=req.postDataJSON(), method=req.method();calls.push({url,kind,id,body,method});
      const list=data[kind] || [], row=list.find(r=>r.id===Number(id));
      if (method==='PUT' && row) Object.assign(row,body);
      const items=list.filter(r=>!r.archived || url.searchParams.has('archived') || url.searchParams.has('includeArchived')).map(({kv,content,...meta})=>meta);
      await route.fulfill({json:{ok:true,items,item:row}});
    });
    async function shot(name) {
      const dir=process.env.OPENBEAR_ASSET_SHOTS;
      if (dir) await page.screenshot({path:`${dir}/${name}-${width}.png`, animations:'disabled'});
    }
    const byName=name=>page.getByRole('button',{name,exact:true}).filter({visible:true}).last();
    const click=name=>byName(name).click();
    const rows=page.locator('.al-row-main');
    const search=page.locator('.al-search input');
    const headings=()=>page.locator('.al-group-heading .al-cut').allTextContents();
    const titles=()=>page.locator('.al-row-title').allTextContents();
    const ready=()=>page.locator('.al-title').waitFor();
    async function open(kind) {
      await page.goto(`${fixture.base}/fixture?${kind}`);
      await rows.first().waitFor({timeout:25000});
      if(phone){await shot(kind+'-list');await rows.first().click();}await ready();await shot(kind);
    }
    const close=async()=>{if(phone){await click('关闭详情');await page.locator('.mobile-asset-sheet').waitFor({state:'hidden'});}};
    const fit=async()=>assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('.asset-library,.al-library,.al-row,.al-toolbar,.al-paper,.al-controls,.al-attrs,.al-field-row')].filter(el=>el.clientWidth>0&&el.scrollWidth>el.clientWidth+2).map(el=>el.className)),[]);
    async function checkArchive(phrase) {
      await search.fill(phrase);
      await click('在归档中搜索');
      await rows.filter({hasText:'历史备份'}).waitFor();
      assert.equal(await page.locator('.al-group-heading.is-pinned').count(),0);
      await fit();
      assert.equal(await search.inputValue(),phrase);
      assert.equal(await rows.count(),1);
      await click('清空搜索');await click('返回列表');
      await page.locator('.al-archive[aria-pressed=false]:enabled').waitFor();
      assert.equal(await search.inputValue(),phrase);
      await search.fill('');await rows.filter({visible:true}).first().waitFor();
    }
    await open('secrets');
    assert.ok(calls.some(r=>r.kind==='secrets'&&!r.id&&!r.url.searchParams.has('full')));
    assert.equal(await page.locator('textarea.al-value').count(),0);
    await click('显示密码');assert.equal(await page.locator('textarea.al-value').inputValue(),'first-example');
    assert.equal(await page.locator('span.al-value').count(),1);
    await page.locator('textarea.al-value').selectText();
    assert.doesNotMatch(JSON.stringify(await page.evaluate(()=>{document.dispatchEvent(new Event('selectionchange'));return window.inspectFields()})), /first-example/);
    await close();await rows.nth(1).click();await ready();
    assert.equal(await page.locator('textarea.al-value').count(),0);
    await click('复制密码');assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'second-example');
    await click('编辑');await click('显示密码');await fit();await shot('edit-secret');assert.doesNotMatch(JSON.stringify(await page.evaluate(()=>window.inspectFields())), /second-example/);await click('取消');await ready();
    assert.equal(await page.locator('textarea.al-value').count(),0);
    await click('提示词索引');await page.locator('.al-choice').filter({hasText:'已停用',visible:true}).last().click();
    await page.locator('.al-status.off').waitFor();
    assert.deepEqual(calls.find(r=>r.method==='PUT').body,{enabled:0});
    await close();
    const titleColor=i=>rows.nth(i).locator('.al-row-title').evaluate(el=>getComputedStyle(el).color);
    assert.notEqual(await titleColor(0),await titleColor(1));
    await click('排序');await click('手动调整顺序');
    const paused=page.locator('.al-row-meta.off');
    await paused.waitFor();assert.equal(await paused.innerText(),'已停用');await fit();await click('完成');
    await click('筛选条件');
    const state=page.getByLabel('启用状态',{exact:true});
    await state.selectOption('off');
    if (!phone) await state.evaluate(el=>Promise.all(el.closest('.el-popover').getAnimations().map(animation=>animation.finished)));
    assert.equal(await state.inputValue(),'off');await click('应用筛选');
    assert.deepEqual(await titles(),['云服务']);
    await click('已归档');await rows.filter({hasText:'历史备份'}).waitFor();
    assert.equal(await paused.count(),0);await click('返回列表');await paused.waitFor();
    assert.deepEqual(await titles(),['云服务']);
    await page.locator('.al-chips button').click();await rows.nth(1).waitFor();
    await search.fill('first-example');assert.equal(await rows.count(),0);await search.fill('控制台');assert.equal(await rows.count(),1);
    await checkArchive('历史');
    await click('已归档');await rows.filter({hasText:'历史备份'}).waitFor();
    await search.fill('archive-secret');assert.equal(await rows.count(),0);
    await click('返回列表');await rows.nth(1).waitFor();
    await click('排序');await click('上次使用');
    assert.deepEqual(await headings(),['未分组','云平台']);
    await open('entries');await fit();
    await click('使用方式');await page.locator('.al-choice').filter({hasText:'已停用',visible:true}).last().click();
    await page.locator('.al-status.off').waitFor();
    assert.equal(await page.locator('.al-title').innerText(),'项目协作约定');
    await click('使用方式');await page.locator('.al-choice').filter({hasText:'始终携带',visible:true}).last().click();
    await page.locator('.al-status.always').waitFor();await close();
    const manual=['项目协作约定','常用约定','使用偏好','项目说明'];
    assert.deepEqual(await titles(),manual);
    assert.deepEqual(await headings(),['始终携带','未分组','项目']);
    const pinHeading=page.locator('.al-group-heading.is-pinned button');
    assert.equal(await page.locator('.is-pinned .group-handle').count(),0);
    await pinHeading.click();assert.equal(await rows.filter({visible:true}).count(),2);
    await search.fill('协作');await rows.first().waitFor();assert.equal(await rows.first().isVisible(),true);
    await search.fill('');await checkArchive('历史');
    assert.equal(await pinHeading.getAttribute('aria-expanded'),'false');
    await pinHeading.click();assert.equal(await rows.filter({visible:true}).count(),4);
    await rows.first().click();await ready();
    await click('使用方式');await page.locator('.al-choice').filter({hasText:'按需读取',visible:true}).last().click();
    await page.locator('.al-status.index').waitFor();
    assert.deepEqual(await page.locator('.al-group').last().locator('.al-row-title').allTextContents(),['项目协作约定','项目说明']);
    await click('使用方式');await page.locator('.al-choice').filter({hasText:'始终携带',visible:true}).last().click();
    await page.locator('.al-status.always').waitFor();await close();
    assert.deepEqual(await titles(),manual);
    const panel=page.locator('.al-list');
    await panel.evaluate(el=>{el.style.maxHeight='90px';el.scrollTop=30;});
    await click('已归档');await rows.filter({hasText:'历史备份'}).waitFor();
    await click('返回列表');await rows.nth(1).waitFor({state:'attached'});
    assert.equal(await panel.evaluate(el=>el.scrollTop),30);
    await panel.evaluate(el=>{el.style.maxHeight='';});
    await click('排序');await click('最近修改');await shot('grouped-time');
    assert.deepEqual(await titles(),['常用约定','项目协作约定','使用偏好','项目说明']);
    assert.deepEqual(await headings(),['始终携带','未分组','项目']);
    if (!phone) {await search.press('Enter');await page.locator('.al-title').filter({hasText:'常用约定'}).waitFor();}
    assert.equal(await page.locator('.drag-handle').count(),0);
    await click('排序');await click('自定义顺序');
    assert.deepEqual(await titles(),manual);
    assert.equal(calls.filter(r=>r.kind==='reorder').length,0);
    await click('列表管理');await click('批量选择');assert.equal(await byName('删除').isDisabled(),true);
    await rows.first().click();assert.ok(await byName('删除').isEnabled());await click('完成');
    if (phone) {await click('排序');await click('手动调整顺序');}
    else await rows.first().hover();
    const reordered=page.waitForResponse(r=>r.url().includes('/memory/reorder'), {timeout:4000});
    if (phone) await page.getByLabel('向下移').first().click();
    else {
      const grip=await page.locator('.al-row .drag-handle').first().boundingBox();
      const target=await rows.nth(1).boundingBox();
      await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2);
      await page.mouse.down();
      await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2+12,{steps:4});
      await page.mouse.move(target.x+30,target.y+target.height*.75,{steps:18});
      await page.locator('.al-row.sortable-ghost').waitFor();
      await page.mouse.up();
    }
    await reordered;
    assert.deepEqual(calls.find(r=>r.body?.kind==='entries')?.body.items,[{id:4,grp:'',sort:10,expanded:1},{id:1,grp:'项目',sort:20,expanded:1},
      {id:2,grp:'',sort:30,expanded:0},{id:5,grp:'项目',sort:40,expanded:0}]);
    await open('docs');await page.evaluate(()=>document.documentElement.classList.add('dark'));
    await shot('doc-dark');await click('文章目录');await click('检查');await page.waitForFunction(()=>document.querySelector('.al-pane .al-scroll')?.scrollTop>10);
    await close();await click('排序');await click('名称降序');
    assert.deepEqual(await headings(),['未分组','工程']);
    await checkArchive('归档正文独有');await search.fill('关键词');await page.locator('.al-row-main').filter({hasText:'开发环境'}).waitFor();assert.equal(await rows.count(),1);
    await rows.first().click();await ready();await click('编辑');
    await page.locator(phone?'.phone-native-editor':'.monaco-editor').first().waitFor();await fit();await shot('doc-edit');
    await page.locator('.al-name-input').fill('新标题');await click('保存');await page.locator('.al-title').filter({hasText:'新标题'}).waitFor();
    assert.equal(data.docs[1].content,'只在正文里出现的关键词');assert.deepEqual(errors,[]);
  });
});
