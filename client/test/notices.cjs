const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const surface = require('../src/surface.cjs');
const {Notices,normalize} = require('../src/notices.cjs');
const {updateLabel} = require('../src/menus.cjs');
class TestWindow extends EventEmitter {
  constructor(options) {
    super();
    this.webContents = new EventEmitter();
    this.webContents.setWindowOpenHandler = () => {};
    this.webContents.send = (channel, data) => { this.payload = data; };
    assert.equal(options.focusable, false);
    assert.equal(options.frame, false);
    assert.equal(options.skipTaskbar, true);
    assert.equal(options.alwaysOnTop, true);
    assert.equal(options.webPreferences.sandbox, true);
    assert.equal(options.webPreferences.contextIsolation, true);
    assert.equal(options.webPreferences.nodeIntegration, false);
  }
  async loadFile(file) { this.file=file; this.webContents.emit('did-finish-load'); }
  showInactive() { this.visible = true; }
  isDestroyed() { return !!this.closed; }
  setBounds(bounds) { this.bounds = bounds; }
  destroy() { this.closed = true; this.emit('closed'); }
}
const screen = new EventEmitter();
let area = {x:-1920, y:-10, width:1920, height:1050};
screen.getCursorScreenPoint = () => ({x:area.x+100, y:area.y+100});
screen.getDisplayNearestPoint = cursor => {
  assert.equal(cursor.x, area.x+100);
  return {workArea:area};
};
const opened = [];
const queue = new Notices({BrowserWindow:TestWindow,screen}, data => opened.push(data));
const app = {isFocused:()=>true, isVisible:()=>true};
const event = {conversationUuid:'demo',kind:'completed',version:1,selected:true};
queue.push(event,true,app);
queue.push({...event,selected:false},true,app);
queue.push({...event,version:2,kind:'failed'},false,app);
assert.equal(queue.queue.length,0);
app.isVisible = () => false;
for (const version of [3,4,4,5,6]) queue.push({...event, version}, true, app);
assert.equal(queue.queue.length,3);
const first = queue.queue[0].win;
assert.equal(first.file,surface.file('notice.html'));
assert.equal(first.payload.duration,8500);
assert.equal(first.payload.body,'任务已完成');
assert.equal(first.visible,true);
assert.ok(first.bounds.x + first.bounds.width < 0);
assert.equal(first.bounds.y + 172, queue.queue[2].win.bounds.y);
area = {x:0, y:0, width:1280, height:720};
screen.emit('display-removed');
assert.ok(first.bounds.x>0 && first.bounds.y>0);
const last=queue.queue[2].win;
queue.action(last.webContents,'open');
assert.equal(opened[0].conversationUuid,'demo');
assert.equal(first.bounds.y + 86, queue.queue[1].win.bounds.y);
queue.clear();
assert.equal(queue.queue.length,0);
const update={state:'available',target:'0.1.1',auto:true};
const about=()=>opened.push('about');
queue.update(update,about);queue.update({...update,skipped:true,auto:false},about);
assert.equal(queue.queue.length,0);
queue.update({...update,auto:false},about);queue.update({...update,auto:false},about);
assert.equal(queue.queue.length,1);assert.match(queue.queue[0].win.payload.body,/0\.1\.1/);
const staged={...update,state:'pending',pending:'0.1.1'};
queue.update(staged,about);queue.update(staged,about);assert.equal(queue.queue.length,1);
assert.match(queue.queue[0].win.payload.body,/重启客户端/);
queue.action(queue.queue[0].win.webContents,'open');assert.equal(opened.at(-1),'about');
queue.update(staged,about);assert.equal(queue.queue.length,0);
queue.settings.notices=false;queue.update({...staged,pending:'0.1.2'},about);assert.equal(queue.queue.length,0);

// Only the original receipt can activate its callback, even after a page reload.
const ask={...event,kind:'waiting',interactionId:'need-1',title:'x'.repeat(100)};
assert.equal(normalize(ask).title.length,80);
assert.equal(normalize({...ask,interactionId:'../bad'}),undefined);
assert.equal(normalize({...ask,kind:'constructor'}),undefined);
assert.equal(normalize({...event,version:{toString:1}}),undefined);
assert.equal(normalize({...ask,title:{toString:1}}),undefined);
Object.assign(queue.settings,{notices:true,duration:3000});
queue.push(ask,true,app);
const question=queue.queue[0].win;
assert.equal(question.payload.duration,3000);
assert.equal(question.payload.body,'需要你的确认');
queue.action(last.webContents,'open');
queue.action(question.webContents,'about');
assert.equal(question.isDestroyed(),false);
queue.action(question.webContents,'open');
queue.action(question.webContents,'open');
assert.equal(opened.length,3);
assert.equal(opened.at(-1).key,'demo:ask:need-1');
assert.equal(opened.at(-1).interactionId,'need-1');
assert.deepEqual(opened.at(-1),normalize(ask));
queue.push({...ask,version:9},true,app);
assert.equal(queue.queue.length,0);

const runtime={...update,state:'runtime',target:'0.1.3',canInstall:true};
queue.update(runtime,about);assert.equal(queue.queue.length,0);
queue.update({...runtime,canInstall:false},about);
assert.equal(queue.queue[0].win.payload.title,'客户端需要新安装包');
queue.update({...runtime,skipped:true,pending:'0.1.3'},about);
assert.equal(queue.queue.length,1);
assert.equal(queue.queue[0].win.payload.title,'客户端更新已就绪');
queue.action(queue.queue[0].win.webContents,'dismiss');assert.equal(opened.length,3);
assert.equal(updateLabel(runtime),'有可用更新…');
assert.equal(updateLabel({...runtime,skipped:true}),'版本与更新…');
assert.equal(updateLabel({...runtime,skipped:true,pending:'0.1.3'}),'重启客户端以更新 · 0.1.3');

// Replace only the active front-end rules. Existing windows and deduplication receipts survive.
queue.push({...event,version:7},true,app);
const previous=queue.queue[0].win;
const read=surface.rules, next=structuredClone(read('notices'));
next.activity.types.completed.body='新版正文 · {title}';
next.activity.groups.result.open='dismiss';
next.layout.limit=2;next.layout.insetX=20;next.layout.position='top-left';
next.timing.duration=5000;next.timing.pauseOnHover=false;
surface.rules=key=>key==='notices'?next:read(key);
try {
  queue.push({...event,version:7},true,app);
  queue.push({...event,version:8,title:'例子'},true,app);
  assert.equal(queue.queue.length,2);
  assert.equal(previous.payload.body,'任务已完成');
  const changed=queue.queue[1].win;
  assert.equal(changed.payload.body,'新版正文 · 例子');
  assert.equal(changed.payload.duration,5000);
  assert.equal(changed.payload.pauseOnHover,false);
  assert.equal(changed.bounds.x,area.x+20);
  queue.test();assert.equal(previous.isDestroyed(),true);
  queue.action(changed.webContents,'open');assert.equal(opened.length,3);
  queue.clear();
} finally { surface.rules=read; }
console.log('浮窗去重、焦点、托盘、跨显示器重排、更新提醒、点击归属及前端规则切换测试通过');

// Moving the workspace must not move an automatic notification inside it.
const monitor={id:1,workArea:{x:0,y:0,width:1920,height:1080}};
screen.getDisplayMatching=()=>monitor;
const main={getBounds:()=>({x:150,y:80,width:800,height:600}),isVisible:()=>true,isDestroyed:()=>false};
const automatic=new Notices({BrowserWindow:TestWindow,screen},()=>{},{},()=>main);
automatic.test();
assert.deepEqual(automatic.queue[0].win.bounds,{x:924,y:620,width:342,height:82});
automatic.settings.display='window';automatic.arrange();
assert.deepEqual(automatic.queue[0].win.bounds,{x:1564,y:980,width:342,height:82});
automatic.clear();
