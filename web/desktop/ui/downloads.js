'use strict';
const $=id=>document.getElementById(id);
const root=document.documentElement;
const mac=downloads.platform==='darwin',windows=downloads.platform==='win32';
const scheme=matchMedia('(prefers-color-scheme: dark)');
const messages={
  read:'无法读取本机下载记录。',save:'未能保存记录变更，请检查本机存储权限。',
  inaccessible:'无法访问文件，请检查磁盘和访问权限。',missing:'文件已移动或删除，请检查保存位置。',
  blocked:'为安全起见，请在文件夹中查看此文件。',open:'无法直接打开，请在文件夹中查看此文件。',
  failed:'操作失败，请重试。',
};
let dark,feedbackTimer;
function colors(){root.classList.toggle('dark',dark??scheme.matches)}
function icon(d,viewBox='0 0 24 24'){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  const path=document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',d);svg.append(path);
  svg.setAttribute('aria-hidden','true');svg.setAttribute('viewBox',viewBox);
  return svg;
}
function button(action,title,text,graphic){
  const el=document.createElement('button');
  el.dataset.action=action;el.title=title;el.setAttribute('aria-label',title);
  if(graphic)el.append(graphic);
  if(text){const label=document.createElement('span');label.textContent=text;el.append(label)}
  return el;
}
function frame(){
  root.classList.add(mac?'obd-mac':windows?'obd-win':'obd-linux');
  if(mac||windows)root.classList.add('obd-native');
  const square=windows?'M3.5 3.5h9v9h-9Z':'M5 4h10q1 0 1 1v10q0 1-1 1H5q-1 0-1-1V5q0-1 1-1Z';
  const restore=windows?'M5.5 5V3.5H12.5V10.5H11M3.5 5.5h7v7h-7Z':'M7 7V4H16V13H13M4 7H13V16H4Z';
  downloads.onSize((expanded,maximized)=>{
    root.classList.toggle('obd-max',expanded);
    const button=document.querySelector('[data-action=max]');
    if(!button)return;
    button.title=maximized?'还原':'最大化';button.setAttribute('aria-label',button.title);
    button.querySelector('path').setAttribute('d',maximized?restore:square);
  });
  if(!mac)for(const [action,title,d] of [
    ['min','最小化',windows?'M3 8.5h10':'M4 10h12'],['max','最大化',square],
    ['close','关闭下载窗口',windows?'m3.5 3.5 9 9m0-9-9 9':'M4.5 4.5l11 11m0-11-11 11'],
  ])$('obd-controls').append(button(action,title,'',icon(d,windows?'0 0 16 16':'0 0 20 20')));
}
const file='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6';
const folder='M3 18V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v2H8a2 2 0 0 0-2 1.4L3 19h15a2 2 0 0 0 2-1.4L22 11h-1';
function mark(row,kind,path){
  const el=row.querySelector('.mark');el.classList.add(kind);el.append(icon(path));
}
function fileType(row,name){
  const ext=name.split('.').pop().toLowerCase();
  if(/^(png|jpg|jpeg|gif|webp|bmp|heic|avif|tiff?)$/.test(ext))return mark(row,'image','M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 18l5-5 3 3 5-6 5 6M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0');
  if(/^(mp3|wav|flac|ogg|m4a|aac|mp4|mov|webm|mkv|avi)$/.test(ext))return mark(row,'media','M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM10 8l6 4-6 4Z');
  if(/^(zip|7z|rar|tar|gz)$/.test(ext))return mark(row,'archive','M4 4h16a1 1 0 0 1 1 1v3H3V5a1 1 0 0 1 1-1ZM5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4');
  if(/^(csv|xlsx|ods)$/.test(ext))return mark(row,'table',file+'M8 12h8v6H8ZM8 15h8m-5-3v6');
  if(/^(pdf|txt|md|log|json|docx|pptx|odt|odp)$/.test(ext))return mark(row,ext==='pdf'?'pdf':'doc',file+'M8 12h8m-8 4h6');
  mark(row,'file',file);
}
function bytes(n){
  const units=['B','KB','MB','GB','TB'];
  let i=0;
  while(n>=1024&&i<units.length-1){n/=1024;i++}
  return `${Number(n.toFixed(n<100?1:0))} ${units[i]}`;
}
function timestamp(time){
  const date=new Date(time),now=new Date();
  const clock=date.toTimeString().slice(0,5);
  if(date.toDateString()===now.toDateString())return clock;
  const year=date.getFullYear()===now.getFullYear()?'':date.getFullYear()+'/';
  return `${year}${date.getMonth()+1}/${date.getDate()} ${clock}`;
}
// Fit whole graphemes to the available space. Keep the omitted text in the DOM
// so selection, copy and assistive technology still get the actual file name.
const metrics=document.createElement('canvas').getContext('2d');
const graphemes=new Intl.Segmenter();
const fitNames=new ResizeObserver(entries=>{
  const style=getComputedStyle(entries[0].target);
  metrics.font=`${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const width=text=>metrics.measureText(text).width;
  for(const {target,contentRect} of entries){
    const name=target.textContent,space=contentRect.width;
    if(!space)continue;
    if(width(name)<=space){target.textContent=name;continue}
    const parts=Array.from(graphemes.segment(name),part=>part.segment);
    let head='',tail='';
    while(parts.length>1&&tail.length<14&&width(parts.at(-1)+tail)<=space/2)tail=parts.pop()+tail;
    while(parts.length>1&&width(head+parts[0]+'…'+tail)<=space)head+=parts.shift();
    head=head.trimEnd();tail=tail.trimStart();
    const middle=document.createElement('span');
    middle.textContent=name.slice(head.length,name.length-tail.length);
    target.replaceChildren(head,middle,tail);
  }
});
function rowFor({id,name,file}){
  const row=$('row').content.firstElementChild.cloneNode(true);
  row.dataset.id=id;
  const title=row.querySelector('.filename');
  title.textContent=name;title.title=file||name;fitNames.observe(title);
  return row;
}
function progress(active,count){
  const list=$('active');
  for(const row of [...list.children])if(!active.some(item=>item.id===row.dataset.id))row.remove();
  for(const item of active){
    let row=list.querySelector(`[data-id="${item.id}"]`);
    if(!row){
      row=rowFor(item);
      mark(row,'download','M12 3v12M7 10l5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4');
      row.querySelector('.actions').append(button('cancel','取消下载：'+item.name,'取消'));
      list.prepend(row);document.querySelector('main').scrollTop=0;
    }
    const bar=row.querySelector('progress');
    const percent=item.size?Math.min(100,Math.floor(100*item.bytes/item.size)):null;
    bar.hidden=false;bar.setAttribute('aria-label',item.name+' 下载进度');
    if(percent===null)bar.removeAttribute('value');else bar.value=percent;
    row.querySelector('.status').textContent=percent===null?'已下载':percent+'%';
    row.querySelector('.detail').textContent=bytes(item.bytes)+(item.size?' / '+bytes(item.size):'');
    row.querySelector('.speed').textContent=item.speed>0?bytes(item.speed)+'/s':'';
  }
  const label=count?`${count} 项进行中`:'';
  if($('summary').textContent!==label)$('summary').textContent=label;
}
function record(entry){
  const row=rowFor(entry);
  const {state,name,time,file,openable,missing}=entry;
  const actions=row.querySelector('.actions');
  const status=row.querySelector('.status');
  let detail=timestamp(time);
  if(state==='completed'){
    fileType(row,name);
    status.textContent=missing?'文件已移动或删除':!file?'请前往保存位置查看':openable?'已完成':'仅可定位';
    if(openable&&!missing)actions.append(button('open','打开文件：'+name,'打开'));
    if(missing)actions.append(button('reveal','重新查找文件：'+name,'',icon('M21 5v6h-6m6 0a9 9 0 1 0-1 6')));
    else if(file)actions.append(button('reveal','在文件夹中显示：'+name,'定位',icon(folder)));
    if(file&&!missing)detail=bytes(entry.size)+' · '+detail;
  }else if(state==='cancelled'){
    mark(row,'file','M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM6 6l12 12');
    status.textContent='已取消';
  }else{
    mark(row,'warn','M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v6m0 3.5v.1');
    status.textContent='下载中断';
  }
  row.dataset.state=missing?'missing':state;
  const info=row.querySelector('.detail');info.textContent=detail;
  row.querySelector('.meta').title=status.textContent+' · '+(state==='completed'?bytes(entry.size)+' · ':'')+new Date(time).toLocaleString();
  actions.append(button('remove','移除记录，保留文件：'+name,'',icon('M6 6l12 12M18 6 6 18')));
  return row;
}
function render(data){
  if(data.workspace){
    const title=data.workspace+' · 下载';
    document.querySelector('h1').textContent=title;
    document.title=title;
  }
  dark=data.dark;colors();progress(data.active,data.count);
  if(data.records){
    const records=$('records');
    const previous=records.firstChild?.dataset.id;
    records.replaceChildren(...data.records.map(record));
    if(previous!==records.firstChild?.dataset.id&&!data.active.length)document.querySelector('main').scrollTop=0;
    $('count').textContent=data.cleared&&!data.records.length?'已清空，文件保留':'本机记录 · '+data.records.length;
    $('undo').hidden=!data.cleared;
    $('undo').title=data.cleared?`恢复 ${data.cleared} 条记录，关闭下载窗口前有效`:'';
    $('clear').dataset.action=data.cleared===undefined?'clear':'clearUndoable';
    $('clear').disabled=!data.records.length;
    $('warning').textContent=messages[data.warning]||'';$('warning').hidden=!data.warning;
  }
  $('empty').hidden=!!data.active.length||!!$('records').children.length;
}
frame();colors();scheme.onchange=colors;
window.addEventListener('focus',()=>root.classList.remove('obd-inactive'));
window.addEventListener('blur',()=>root.classList.add('obd-inactive'));
downloads.onActivate(button=>({action:button.dataset.action,id:button.closest('[data-id]')?.dataset.id}));
downloads.onState(render);
downloads.onError(code=>{
  clearTimeout(feedbackTimer);$('feedback').textContent=messages[code]||messages.failed;$('feedback').hidden=false;
  feedbackTimer=setTimeout(()=>{$('feedback').hidden=true},3800);
});
