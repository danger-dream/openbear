import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from './browserTestServer.mjs';
import {createPendingBackend} from './pendingConversationsFixture.mjs';
const {chromium} = createRequire(import.meta.url)('./testing/playwright.cjs');

// Exercise the actual sidebar's delegated tooltip: replacing an SVG or changing a byte count
// under a stationary pointer must not reopen the popper or bring back the browser title.
test('update and download cards survive pointer travel and open the right window directly', {skip:!chromium,timeout:150000}, async t => {
  const fixture = await startBrowserTestServer(t,{name:'desktop-updates',entries:['/src/main.js','/src/App.vue'],plugins:[]});
  let browser;
  t.after(async()=>{try {await browser?.close();} finally {await fixture.close();}});
  browser = await chromium.launch({executablePath:process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome',args:['--no-sandbox']});
  const errors = [], backend = createPendingBackend();
  const page = await browser.newPage({viewport:{width:1280,height:840}});
  let controllerUpdate = false;
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    localStorage.setItem('openbear.notifications.prompt.v1','dismissed');
    window.actions=[];
    if (sessionStorage.newTransfers) window.files={count:0,completedAt:0,completed:true};
    window.obd={version:'0.1.0-dev.16',activity(){},openDownloads(){actions.push('downloads')},openClientUpdate(){actions.push('about')},
      clientUpdate:()=>window.update, downloadState:()=>window.files};
  });
  await page.route('**/api/**', async route=>{
    const req=route.request(), url=new URL(req.url());
    const {json}=backend.handle({path:url.pathname,method:req.method(),query:Object.fromEntries(url.searchParams)});
    if (url.pathname==='/api/system/version') Object.assign(json,{version:'0.19.1',updateAvailable:controllerUpdate,
      latest:controllerUpdate?{version:'0.20.0'}:null});
    await route.fulfill({json});
  });
  await page.routeWebSocket('**/api/**',backend.socket);
  await page.goto(fixture.base+'/chat?id=current');
  const version=page.locator('.sidebar-version'), downloads=page.locator('.rail-downloads');
  const tip=page.locator('.rail-status-hint'), dialog=page.locator('.version-client');
  const update=state=>page.evaluate(state=>{
    window.update={target:'0.1.0-dev.17',packageUpdate:true,...state};
    window.dispatchEvent(new Event('obd:client-update'));
  },state);
  const files=state=>page.evaluate(state=>{
    window.files={shortcut:true,...state};window.dispatchEvent(new Event('obd:shortcuts'));
  },state);
  const transfer={state:'downloading',received:2621440,total:10485760};
  const checkTrack=async (button,ratio)=>{
    await button.locator('.transfer-track').waitFor();
    const bounds=await button.evaluate(el=>{
      const track=el.querySelector('.transfer-track');
      const box=track.getBoundingClientRect();
      return {width:box.width, height:box.height, bottom:box.bottom-el.getBoundingClientRect().bottom,
        offset:box.top-el.getBoundingClientRect().top, fill:track.firstElementChild.style.width};
    });
    assert.ok(bounds.width>17 && bounds.height>=3 && bounds.offset>17 && bounds.bottom<=0);
    assert.equal(bounds.fill,`${ratio}%`);
  };
  await version.waitFor();
  await update({state:'runtime'});
  assert.equal(await version.innerText(),'');
  await version.hover();
  await tip.waitFor();
  const versions=tip.locator('.rail-status-version');
  assert.match(await versions.textContent(),/v0\.1\.0-dev\.16.*v0\.1\.0-dev\.17/);
  assert.ok(await versions.evaluate(node=>node.offsetHeight===parseFloat(getComputedStyle(node).lineHeight)));
  // Pause in the physical gap for longer than the leave grace period, then move to the text.
  const button=await version.boundingBox();
  await page.mouse.move(button.x+button.width+4,button.y+button.height/2,{steps:6});
  await page.waitForTimeout(320);
  assert.ok(await tip.isVisible(),'the pointer can stop between the icon and the card');
  const view=tip.getByRole('button',{name:'查看更新',exact:true});
  await view.hover();
  await view.click();
  await tip.waitFor({state:'hidden'});
  assert.equal(await dialog.isVisible(),false);
  assert.deepEqual(await page.evaluate(()=>window.actions),['about']);
  await update({state:'runtime',canInstall:true});
  await version.hover();
  await tip.waitFor();
  const first=await tip.elementHandle();
  await update({state:'mismatch',target:'0.1.0-dev.16'});
  assert.equal(await versions.innerText(),'v0.1.0-dev.16');
  const anchor=await version.boundingBox();
  for (const percent of [25,40,55]) {
    await update({...transfer,received:percent*transfer.total/100});
    assert.equal(await version.getAttribute('title'),null);
    assert.ok(await first.evaluate((node,p)=>node.isConnected && node.innerText.includes(p+'%'),percent));
    assert.equal(await tip.count(),1);
    assert.deepEqual(await version.boundingBox(),anchor);
  }
  await checkTrack(version,55);
  await version.click();
  await tip.waitFor({state:'hidden'});
  assert.equal(await dialog.isVisible(),false);
  assert.deepEqual(await page.evaluate(()=>window.actions),['about','about']);
  await page.mouse.move(700,400);
  await version.hover();
  await tip.getByRole('button',{name:'主控版本'}).click();
  await dialog.waitFor();
  const bar=dialog.getByRole('progressbar');
  assert.equal(await bar.getAttribute('aria-valuenow'),'55');
  await update({...transfer,verifying:true,received:transfer.total});
  assert.equal(await bar.getAttribute('aria-valuenow'),null);
  assert.match(await dialog.innerText(),/校验/);assert.doesNotMatch(await dialog.innerText(),/完成|100%/);
  await update({state:'pending'});
  assert.equal(await bar.count(),0);
  await dialog.getByRole('button').click();
  await files({...transfer,count:3});
  await downloads.hover();
  await tip.waitFor();
  assert.equal(await downloads.innerText(),'3');
  await checkTrack(downloads,25);
  assert.match(await tip.innerText(),/2\.5 MB.*10 MB/);
  const active=await tip.elementHandle();
  await tip.getByRole('button',{name:'打开下载记录'}).hover();
  await files({count:1,received:3145728,total:0});
  assert.ok(await active.evaluate(node=>node.isConnected && node.innerText.includes('3 MB') && !node.innerText.includes('%')));
  assert.equal(await downloads.getAttribute('title'),null);
  assert.equal(await downloads.locator('.transfer-flow').count(),1);
  const downloadBox=await downloads.boundingBox();
  await files({count:0,completed:true});
  assert.ok(await active.evaluate(node=>node.isConnected && node.innerText.includes('下载完成')));
  assert.match(await downloads.getAttribute('aria-description'),/下载完成/);
  assert.equal(await downloads.locator('.rail-download-done').count(),1);
  assert.equal(await downloads.locator('.transfer-track,.version-dot,.rail-download-count').count(),0);
  assert.deepEqual(await downloads.boundingBox(),downloadBox);
  await files({...transfer,count:1});
  assert.equal(await downloads.locator('.rail-download-done').count(),0);
  await checkTrack(downloads,25);
  await files({count:0});
  assert.doesNotMatch(await downloads.getAttribute('aria-description'),/完成/);
  await page.waitForFunction(()=>{
    const center=el=>{const b=el.getBoundingClientRect();return b.y+b.height/2;};
    const hint=document.querySelector('.rail-status-hint');
    return hint && Math.abs(center(hint)-center(document.querySelector('.rail-downloads')))<1;
  });
  assert.ok(await active.evaluate(node=>node.isConnected && node.innerText.includes('下载记录')));
  await tip.getByRole('button',{name:/下载记录/}).click();
  await downloads.click();
  assert.deepEqual(await page.evaluate(()=>window.actions),['about','about','about','downloads','downloads']);
  await page.mouse.move(700,400);
  await page.keyboard.press('Tab');
  await tip.waitFor();
  assert.match(await tip.innerText(),/重启/);
  assert.match(await versions.textContent(),/v0\.1\.0-dev\.16.*v0\.1\.0-dev\.17/);
  await page.keyboard.press('Tab');
  assert.equal(await tip.getByRole('button',{name:/重启/}).evaluate(el=>el===document.activeElement),true);
  await page.keyboard.press('Tab');
  assert.equal(await tip.getByRole('button',{name:'主控版本'}).evaluate(el=>el===document.activeElement),true);
  await page.keyboard.press('Escape');
  await tip.waitFor({state:'hidden'});
  assert.ok(await version.evaluate(el=>el===document.activeElement));
  await version.hover();
  await tip.waitFor();
  await page.mouse.move(700,400);
  await tip.waitFor({state:'hidden'});
  // A narrow client window uses the phone layout, but still has mouse and keyboard users.
  await page.setViewportSize({width:600,height:760});
  await page.getByRole('button',{name:'打开导航',exact:true}).filter({visible:true}).first().click();
  await version.hover();
  await tip.waitFor();
  assert.match(await tip.innerText(),/重启/);
  await tip.getByRole('button',{name:/重启/}).click();
  assert.equal(await page.evaluate(()=>window.actions.at(-1)),'about');
  assert.equal(await dialog.isVisible(),false);
  // A controller-only update keeps one-click controller access; when both have an update, prefer this computer.
  controllerUpdate=true;
  await page.evaluate(() => { sessionStorage.newTransfers='1'; });
  await page.setViewportSize({width:1024,height:790});
  await page.reload();
  await page.waitForFunction(()=>document.querySelector('.sidebar-version')?.getAttribute('aria-description')?.includes('0.20.0'));
  const checkmark=downloads.locator('.rail-download-done');
  assert.equal(await checkmark.count(),0);
  await page.evaluate(()=>{
    window.files={count:0,completedAt:Date.now()};
    window.dispatchEvent(new Event('obd:shortcuts'));
  });
  assert.equal(await checkmark.count(),0);
  await page.evaluate(()=>window.dispatchEvent(new Event('obd:transfers')));
  await checkmark.waitFor();
  await checkmark.waitFor({state:'detached',timeout:5000});
  assert.doesNotMatch(await downloads.getAttribute('aria-description'),/完成/);
  await update({state:'available'});
  await version.click();
  assert.deepEqual(await page.evaluate(()=>window.actions),['about']);
  await update({state:'current',target:''});
  await version.click();
  await dialog.waitFor();
  assert.deepEqual(await page.evaluate(()=>window.actions),['about']);
  assert.deepEqual(errors,[]);
});
