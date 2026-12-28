// Uses the real controller UI and native Electron windows with a synthetic BearDesk host.
const {app,BrowserWindow,dialog,screen}=require('electron');
const {makeSyntheticEnvScript}=require('../../web/src/servers/testing/desktopStream.mjs');
const {createFeatureState,featureApi}=require('../../web/src/featureTogglesFixture.mjs');
const {createServersBackend}=require('../../web/src/servers/testing/serversBackend.mjs');
const path=require('node:path');
const fs=require('node:fs');
const assert=require('node:assert/strict');
const http=require('node:http');
const root=process.env.OBD_FIXTURE_DIR,base=path.resolve(__dirname,'../../web/dist');
if(!root||!path.isAbsolute(root))throw Error('OBD_FIXTURE_DIR required');
fs.mkdirSync(root,{recursive:true});fs.mkdirSync(path.join(root,'profile'));app.setPath('userData',path.join(root,'profile'));
const log=row=>fs.appendFileSync(path.join(root,'sizes.log'),row+'\n');
const finish=error=>{log(error?String(error.stack||error):'PASS');app.exit(error?1:0)};
process.on('uncaughtException',finish);process.on('unhandledRejection',finish);
setTimeout(()=>finish(Error('desktop window timeout')),60000);
const features=createFeatureState();features.values={'features.servers':true};
const sources={'srv-papa':[1280,720],'srv-delta':[3840,2160]};
const backend=createServersBackend({tweak(items){
  for(const item of items.filter(i=>i.id in sources)){
    item.node.info.platform='windows';
    Object.assign(item.live,{desktopReady:true,features:['desktop.builtin'],desktopStatus:{installed:true,state:'ready'}});
  }
}});
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost'),p=url.pathname;
  if(p.startsWith('/api/')){
    const params={url,path:p,query:Object.fromEntries(url.searchParams),method:req.method,body:{}};
    let result;
    if(p==='/api/auth/mode')result={json:{ok:true,mode:'controller'}};
    else if(p==='/api/auth/session')result={json:{ok:true,authenticated:true,mode:'controller',chatId:123}};
    else if(p==='/api/system/version')result={json:{ok:true,frontend:JSON.parse(fs.readFileSync(path.join(base,'build-info.json')))}};
    else result=p.startsWith('/api/servers')?await backend.handle(params):await featureApi(features,params);
    res.writeHead(result.status||200,{'content-type':'application/json'});res.end(JSON.stringify(result.json));return;
  }
  const file=path.resolve(base,path.extname(p)?'.'+p:'index.html');
  if(!file.startsWith(base+path.sep)||!fs.existsSync(file)){res.writeHead(404);res.end();return}
  const type={'.js':'text/javascript','.html':'text/html','.css':'text/css','.png':'image/png','.svg':'image/svg+xml','.json':'application/json'};
  res.writeHead(200,{'content-type':type[path.extname(file)]||'application/octet-stream'});
  if(p==='/servers'&&url.searchParams.has('desktop')){
    const [monitorWidth,monitorHeight]=sources[url.searchParams.get('desktop')];
    const script=makeSyntheticEnvScript({viewport:true,monitorWidth,monitorHeight,frameWidth:1920,frameHeight:1080});
    res.end(fs.readFileSync(file,'utf8').replace('<head>',()=>`<head><script>${script}</script>`));return;
  }
  fs.createReadStream(file).pipe(res);
});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test){for(let i=0;i<140;i++){const value=await test();if(value)return value;await sleep(65)}throw Error('missing '+test)}
const find=text=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes(text));
dialog.showMessageBox=async()=>({response:0});
require('../src/main.cjs');
server.listen(0,'127.0.0.1',async()=>{
  const origin='http://127.0.0.1:'+server.address().port;
  const login=await until(()=>find('login.html'));
  await login.webContents.executeJavaScript(`document.querySelector('#origin').value=${JSON.stringify(origin)};document.querySelector('.main').click()`);
  const main=await until(()=>find(origin));
  await until(()=>main.webContents.executeJavaScript(`!!document.querySelector('.console-header')`));
  await main.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('openbear:open-page',{detail:{path:'/servers'}}))`);
  async function visit(id,name,manual,following=false){
    const selector=`a[href*="desktop=${id}"]`;
    await until(()=>main.webContents.executeJavaScript(`!!document.querySelector('${selector}')`));
    const created=[];
    function start(_,win){created.push(win.getSize())}
    app.on('browser-window-created',start);
    await main.webContents.executeJavaScript(`document.querySelector('${selector}').click()`);
    const win=await until(()=>find('desktop='+id));app.off('browser-window-created',start);
    const js=s=>win.webContents.executeJavaScript(s);
    await until(()=>js(`!!document.querySelector('.bd-surface:not([hidden])')`));
    await sleep(900);
    const info=await js(`(()=>{
      const stage=document.querySelector('.bd-stage'),surface=document.querySelector('.bd-surface');
      const configs=window.__bdSentHost.filter(m=>m.t==='config');
      return {stage:[stage.clientWidth,stage.clientHeight],picture:[surface.clientWidth,surface.clientHeight],
        count:configs.length,changedHost:configs.some(m=>m.viewportWidth||m.viewportHeight),dpr:devicePixelRatio};
    })()`);
    const {workArea,scaleFactor}=screen.getDisplayMatching(win.getBounds());
    const [w,h]=win.getSize(),[sw,sh]=info.stage,[tw,th]=sources[id];
    log(JSON.stringify({name,created,actual:[w,h],workArea,scaleFactor,...info}));
    fs.writeFileSync(path.join(root,name+'.png'),(await win.webContents.capturePage()).toPNG());
    assert.ok(info.count>0);assert.equal(info.changedHost,following);
    assert.ok(w<=workArea.width&&h<=workArea.height);
    assert.ok(info.picture[0]<=sw&&info.picture[1]<=sh);
    if(manual){
      assert.deepEqual([w,h],manual);
      if(Number.isInteger(scaleFactor))assert.deepEqual(created[0],manual);
    }
    else {
      const factor=Math.min(1/scaleFactor,(workArea.width-w+sw)/tw,(workArea.height-h+sh)/th);
      assert.ok(Math.abs(sw-tw*factor)<=1&&Math.abs(sh-th*factor)<=1,'target pixels must fit the usable stage');
    }
    return win;
  }
  const close=async win=>{win.close();await until(()=>win.isDestroyed())};
  const a=await visit('srv-papa','native');
  const area=screen.getDisplayMatching(a.getBounds()).workArea;
  const manual=[Math.min(880,area.width-60),Math.min(596,area.height-60)];
  a.emit('will-resize');a.setSize(...manual);await sleep(260);a.emit('resized');
  a.setPosition(area.x+38,area.y+42);await sleep(130);
  const accepted=a.getSize();await close(a);
  await close(await visit('srv-delta','shrink'));
  const restored=await visit('srv-papa','restored',accepted);
  const parent=main.getBounds();
  assert.deepEqual(restored.getPosition(),[parent.x+Math.floor((parent.width-accepted[0])/2),parent.y+Math.floor((parent.height-accepted[1])/2)]);
  await close(restored);
  const follow=value=>main.webContents.executeJavaScript(`localStorage.setItem('openbear.obd.display.native.srv-papa',JSON.stringify({followWindow:${value}}))`);
  await follow(true);
  const following=await visit('srv-papa','follow',accepted,true);
  following.emit('will-resize');following.setSize(accepted[0]-50,accepted[1]-30);following.emit('resized');
  await sleep(360);const adjusted=following.getSize();await close(following);
  await close(await visit('srv-papa','follow-restored',adjusted,true));
  await follow(false);
  sources['srv-papa']=[1600,900];await close(await visit('srv-papa','changed'));
  finish();
});
