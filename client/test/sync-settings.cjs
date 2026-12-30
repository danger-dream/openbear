// Electron: an empty OBD_FIXTURE_DIR, local settings IPC and the normal sync engine.
'use strict';
const {app,BrowserWindow,nativeTheme}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const assert=require('node:assert/strict');
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root)||fs.readdirSync(root).length)throw Error('Need an empty OBD_FIXTURE_DIR');
for(const key of ['userData','appData','sessionData'])app.setPath(key,root);
const {settingsWindow}=require('../src/settings-window.cjs');
const {preferenceSync}=require('../src/preference-sync.cjs');
const {preferences}=require('../src/preferences.cjs');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let win;
const js=code=>win.webContents.executeJavaScript(code);
async function until(check){for(let i=0;i<100;i++){if(await check())return;await pause(40)}throw Error('timeout: '+check)}
async function click(selector){
  const point=await js(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'nearest'});
    const r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,...point,button:'left',clickCount:1});
  await pause(90);
}
async function capture(name){
  await pause(180);
  assert.ok(await js(`document.querySelector('main').scrollWidth<=document.querySelector('main').clientWidth`));
  fs.writeFileSync(path.join(root,name+'.png'),(await win.webContents.capturePage()).toPNG());
}
async function run(){
  const prefs=preferences(app),requests=[],commands=[];
  let api,release;
  const gate=new Promise(resolve=>{release=resolve});
  const data={};
  const room={name:'工作主控',origin:'https://example.invalid',chatId:123,async request(endpoint,{body}){
    assert.equal(endpoint,'/api/client/preferences');
    const request=JSON.parse(body);requests.push(request);
    if(request.action==='join')await gate;
    if(request.action==='patch')Object.assign(data,request.changes);
    return {ok:true,revision:1,devices:[],data};
  }};
  const sync=preferenceSync({prefs,live:()=>true,notify:()=>api.publish(),send(){},apply(){}}).attach(room);
  sync.packet({type:'snapshot',data:{sites:[],navigation:{order:['console'],more:[]},layout:{sidebar:'recent',collapsed:false,folded:[]}}});
  nativeTheme.themeSource='light';
  api=settingsWindow({prefs,hotkeys:{suspend(){}},controller:()=>({theme:'auto'}),sync:sync.snapshot,
    dark:()=>false,updates:{snapshot:()=>({version:'1.0.0',runtime:1,state:'idle'}),subscribe:()=>()=>{}},
    windowFor(options,preload,extra){
      return win=new BrowserWindow({...options,show:false,frame:false,webPreferences:{...extra,contextIsolation:true,sandbox:true,
        nodeIntegration:false,preload:path.resolve(__dirname,'../src',preload)}});
    },
    apply(name,input){assert.equal(name,'sync');commands.push(input);return sync.action(input)}});
  api.open('sync');await until(()=>api.focused());
  win.setContentSize(1040,900);await pause(140);
  await click('[data-sync-group=notifications]');
  assert.equal(await js('syncCount.textContent'),'已选 7 / 7');
  assert.equal(sync.snapshot().enabled,false);assert.equal(requests.length,0);
  await capture('off');
  await click('[data-section=appearance]');
  assert.match(await js('appearanceHint.textContent'),/只影响这台电脑/);
  await click('#appearanceSync');assert.ok(await js('!document.getElementById("sync").hidden'));
  assert.equal(await js('syncNow.disabled'),false,'selected categories need a direct start action');
  assert.equal(await js('syncNow.textContent'),'开启并同步');
  await click('#syncNow');await until(()=>requests.length===1);
  assert.deepEqual(commands.at(-1),{action:'enable',enabled:true});
  assert.ok(await js('syncEnabled.checked && syncNow.disabled'));
  await click('#syncNow');assert.equal(commands.length,2);
  release();await until(()=>js('!syncNow.disabled && syncNow.textContent==="立即同步"'));
  assert.deepEqual(requests.map(r=>r.action),['join','patch']);assert.equal(Object.keys(data).length,7);
  await click('#syncNow');await until(()=>requests.at(-1).action==='read');
  assert.equal(commands.at(-1).action,'now');await capture('on');
  await click('[data-section=appearance]');
  assert.match(await js('appearanceHint.textContent'),/双向同步/);
  await capture('appearance');await click('#appearanceSync');
  await click('#syncEnabled');await click('[data-sync-group=layout]');
  assert.equal(sync.snapshot().enabled,false);assert.equal(sync.snapshot().groups.layout,false);
  nativeTheme.themeSource='dark';win.setMinimumSize(320,360);win.setContentSize(390,700);
  await capture('small');await click('#syncNow');await until(()=>sync.snapshot().status==='ok');
  assert.ok(!requests.filter(r=>r.action==='join').at(-1).groups.includes('layout'));
  assert.equal(await js('syncCount.textContent'),'已选 6 / 7');
  sync.detach();api.destroy();
}
app.whenReady().then(run).then(()=>{console.log('PASS: select before enabling, start once, manual sync and local opt-out');app.exit(0)},e=>{console.error(e);app.exit(1)});
