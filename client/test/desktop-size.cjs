const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createHash}=require('node:crypto');
const {desktopWindow,fitDesktop}=require('../src/desktop-window.cjs');
const {windowOptions,workspaceOptions,desktopOutline}=require('../src/frame.cjs');
const surface=require('../src/surface.cjs');

// dev.25 used different centering rules, including on displays left of the primary.
const area={x:-1777,y:21,width:1777,height:1015};
const workspace={width:1240,height:820,minWidth:460,minHeight:360};
const viewer={...workspace,width:960,height:720};
const login={width:430,height:454,resizable:false,maximizable:false,fullscreenable:false};
for(const platform of ['linux','win32','darwin']){
  const buttons=(x,y)=>({frame:true,titleBarStyle:'hidden',trafficLightPosition:{x,y}});
  const overlay=platform==='linux'?{}:{transparent:false,backgroundColor:'#f8f8f7',roundedCorners:true,
    ...(platform==='darwin'?buttons(12,13):{thickFrame:true})};
  const expected={
    main:{...overlay,...workspace,x:-1508,y:119},page:{...overlay,...workspace},
    desktop:{...overlay,...workspace,x:-1509,y:118},guest:{...overlay,...viewer},file:{...overlay,...viewer},
    downloads:{...overlay,width:488,height:432,minWidth:340,minHeight:192,x:-508,y:85,title:'下载 · OpenBear Desktop',
      ...(platform==='darwin'?buttons(14,17):{})},
    settings:{...overlay,width:1260,height:840,minWidth:390,minHeight:360,x:-1519,y:108,title:'OpenBear 设置'},
    html:{frame:true,width:1160,height:820,x:-1468,y:119},notice:{width:342,height:82},
    login:{...login,...(platform==='darwin'?{...buttons(14,14),transparent:false,backgroundColor:'#fff7e8'}:{})},
  };
  for(const [id,options] of Object.entries(expected))assert.deepEqual(windowOptions(id,area,platform),options,`${platform}: ${id}`);
}
assert.deepEqual(workspaceOptions(area),windowOptions('page',area));
const narrow={x:-309,y:43,width:307,height:233};
assert.deepEqual(windowOptions('downloads',narrow,'linux'),{title:'下载 · OpenBear Desktop',width:307,height:233,minWidth:307,minHeight:192,x:-309,y:43});
assert.deepEqual(windowOptions('settings',narrow,'linux'),{title:'OpenBear 设置',width:390,height:360,minWidth:390,minHeight:360,x:-351,y:-21});
assert.deepEqual(windowOptions('html',narrow,'linux'),{frame:true,width:320,height:260,x:-315,y:30});
assert.deepEqual(windowOptions('file',narrow,'linux'),{...workspace,width:275,height:201});
const screen=(width,height,scaleFactor=1,x=0,y=0)=>({id:x<0?2:1,workArea:{x,y,width,height},scaleFactor});
const min={width:460,height:360},bars={width:0,height:122};
const pixels=(width,height)=>({width,height});
const large=screen(2560,1400),small=screen(1280,842),native=pixels(1920,1080);
assert.deepEqual(fitDesktop(large,native,bars,min),{width:1920,height:1202,x:320,y:99});
assert.deepEqual(fitDesktop(small,native,bars,min),{width:1280,height:842,x:0,y:0});
assert.deepEqual(fitDesktop(screen(1600,1000,2,-1600,30),native,bars,min),{width:960,height:662,x:-1280,y:199});
assert.deepEqual(fitDesktop(screen(1920,1080,1.25),native,bars,min),{width:1536,height:986,x:192,y:47});
assert.deepEqual(fitDesktop(screen(1000,1300),pixels(1200,2400),bars,min),{width:589,height:1300,x:205,y:0});
const odd=screen(1777,1015,1,-1777,21),source=pixels(1040,800);
assert.deepEqual(fitDesktop(odd,source,bars,min),{width:1040,height:922,x:-1409,y:67});
assert.deepEqual(fitDesktop(odd,source,bars,min,null,{}),{width:1040,height:922,x:-1408,y:68});
const prefs={state:{},save(values){Object.assign(this.state,values)}};
function open(id,display=large,origin='https://ob.test',protocol='native',monitors=[display]){
  const win=new EventEmitter();
  const options=windowOptions('desktop',display.workArea);
  const screens={getAllDisplays:()=>monitors,getDisplayMatching:b=>monitors.find(d=>d.id===(b.x<0?2:1))||display};
  const bind=desktopWindow(`${origin}/servers?desktop=${id}&protocol=${protocol}`,options,display,prefs,screens);
  let bounds={x:options.x,y:options.y,width:options.width,height:options.height};
  Object.assign(win,{isDestroyed:()=>false,isVisible:()=>false,isKiosk:()=>false,isMaximized:()=>false,isMinimized:()=>false,isFullScreen:()=>false,
    webContents:{getZoomFactor:()=>1},getBounds:()=>bounds,getContentBounds:()=>bounds,
    setBounds:rect=>{bounds=rect;win.emit('resize')}});
  const report=bind(win,screens);
  win.move=(x,y)=>{bounds={...bounds,x,y};win.emit('moved')};
  win.report=(source,follow=false)=>report({...source,protocol,padX:0,padY:122,follow});
  return win;
}
const a=open('a');a.report(native);assert.equal(a.getBounds().width,1920);
a.emit('will-resize');a.setBounds(pixels(1160,780));a.emit('resized');a.report(native);a.emit('close');
const key=createHash('sha256').update(JSON.stringify(['https://ob.test',null,'a','native'])).digest('hex');
assert.deepEqual(Object.keys(prefs.state.desktopSizes),[key]);
assert.deepEqual(prefs.state.desktopSizes[key].manual,pixels(1160,780));
assert.equal(open('a').getBounds().width,1160);
assert.equal(open('a&_ob_instance=other').getBounds().width,1240);
assert.equal(open('b').getBounds().width,1240);
assert.equal(open('a',large,'https://other.test').getBounds().width,1240);
assert.equal(open('a',large,'https://ob.test','vnc').getBounds().width,1240);
const again=open('a',screen(900,600));assert.deepEqual([again.getBounds().width,again.getBounds().height],[900,600]);
again.report(native);again.emit('close');assert.equal(open('a').getBounds().width,1160);
const b=open('b',small);b.report(native);b.emit('close');assert.equal(open('b').getBounds().width,1920);
const changed=open('a');changed.report(pixels(1280,720));assert.equal(changed.getBounds().width,1280);
changed.report(native,true);assert.equal(changed.getBounds().width,1280);
changed.snapped=true;changed.report(native);assert.equal(changed.getBounds().width,1280);
changed.emit('closed');
const left=screen(1600,980,1.25,-1600,20),local=pixels(1024,600);
const moved=open('moved',left);moved.report(local);moved.move(-1550,86);moved.emit('close');
const remembered=open('moved',large,undefined,'native',[left,large]);
assert.equal(remembered.getBounds().x,-1550,'restore remote on the saved monitor before the first frame');
remembered.report(local);assert.equal(remembered.getBounds().y,86);
assert.notEqual(open('moved',large,undefined,'rdp',[left,large]).getBounds().x,-1550);
assert.ok(open('moved',small).getBounds().x>=0);
const pending=open('connecting');pending.move(94,75);pending.emit('close');
assert.equal(open('connecting').getBounds().x,94,'moving before a video frame still counts');
const follow=open('follow');follow.report(native,true);follow.move(80,90);follow.emit('close');
assert.equal(open('follow').getBounds().y,90);
const sizeFirst=open('follow-size');
sizeFirst.report(native);sizeFirst.emit('will-resize');sizeFirst.setBounds({...sizeFirst.getBounds(),...pixels(1100,720)});
sizeFirst.emit('resized');sizeFirst.report(native,true);sizeFirst.emit('close');
const sizeNext=open('follow-size');sizeNext.report(native,true);
sizeNext.emit('will-resize');sizeNext.setBounds({...sizeNext.getBounds(),...pixels(870,610)});sizeNext.emit('resized');
sizeNext.report(pixels(870,488),true);sizeNext.emit('close');
const restored=open('follow-size').getBounds();assert.deepEqual([restored.width,restored.height],[870,610]);

// A refreshed surface must affect the next event, even for an already open window.
const live=open('live');live.report(local,true);assert.equal(live.getBounds().width,1240);
const original=surface.rules,changedRules=structuredClone(original('windows'));
const policy=changedRules.windows.desktop.remote;
try{
  surface.rules=name=>name==='windows'?changedRules:original(name);
  policy.fitWhileFollowing=true;
  live.report(local,true);assert.equal(live.getBounds().width,1024);
  live.emit('will-resize');live.setBounds({...live.getBounds(),...pixels(900,550)});live.emit('resized');
  policy.resetManualOnSourceChange=false;
  live.report(native);assert.equal(live.getBounds().width,900);
  policy.manualPriority=false;
  live.report(native);assert.equal(live.getBounds().width,1920);
  live.emit('close');
  assert.equal(open('live').getBounds().width,1920);
  policy.identity.push('query:profile');
  assert.equal(open('live').getBounds().width,1240);
}finally{surface.rules=original}
console.log('PASS: window rules, native pixels, available area, DPI, restore, position, isolation, source changes, follow and snap');
const mask=desktopOutline(900,580);
const inside=(x,y)=>mask.some(r=>r.x<=x && x<r.x+r.width && r.y<=y && y<r.y+r.height);
for(const pt of [[8,0],[907,0],[8,579],[907,579]])assert.ok(!inside(...pt));
for(const pt of [[8,290],[907,290],[2,290],[912,290],[450,582],[913,585]])assert.ok(inside(...pt));
