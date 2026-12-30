'use strict';
const get=id=>document.getElementById(id);
const mac=desktop.platform==='darwin';
document.documentElement.classList.add(mac?'mac':'win');
if(mac)get('force').title='强制刷新 · ⌘⇧R';
const image=get('brand').querySelector('img');
image.onerror=()=>{image.hidden=true;get('globe').hidden=false};
function alternate(button,on){
  button.querySelector('i').hidden=!on;
  button.querySelector('svg').toggleAttribute('hidden',on);
}
let timer;
desktop.render(data=>{
  document.documentElement.classList.toggle('dark',data.dark);
  get('brand').title=get('brand').querySelector('b').textContent=data.label;
  image.hidden=!data.png;
  if(data.png&&image.src!==data.png)image.src=data.png;
  for(const item of get('brand').querySelectorAll('span'))item.hidden=!!data.png||item.id!==data.icon;
  const protocol=document.createElement('span');
  protocol.textContent=data.protocol+'//';
  get('origin').replaceChildren(protocol,data.host);
  get('origin').title=protocol.textContent+data.host;
  get('back').disabled=!data.back;
  get('forward').disabled=!data.forward;
  get('copy').disabled=get('external').disabled=!data.share;
  for(const [id,text] of [['copy',data.start?'复制起始页链接':'复制当前链接'],
    ['external',data.start?'用系统浏览器打开起始页':'用系统浏览器打开']]){
    get(id).title=text;get(id).setAttribute('aria-label',text);
  }
  get('failure').hidden=!data.failed;
  alternate(get('reload'),data.busy);
  get('reload').title=data.busy?'停止加载':'刷新 · '+(mac?'⌘R':'F5');
  get('reload').setAttribute('aria-label',data.busy?'停止加载':'刷新');
  if(data.copied){
    clearTimeout(timer);alternate(get('copy'),true);
    timer=setTimeout(()=>alternate(get('copy'),false),1400);
  }
});
