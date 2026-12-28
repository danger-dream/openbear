'use strict';
const $=selector=>document.querySelector(selector);
const root=document.documentElement;
root.classList.add(noticeCenter.platform);
const kinds={
  completed:['任务完成','done'],failed:['任务失败或中断','failed'],waiting:['等待确认','waiting'],
  partial:['部分完成','done'],interrupted:['任务中断','failed'],error:['任务失败','failed'],
  cron_completed:['定时任务完成','cron'],cron_failed:['定时任务异常','failed'],
  webhook_completed:['触发器处理完成','hook'],webhook_failed:['触发器异常','failed'],
  server:['服务器提醒','server'],ddns:['动态域名提醒','server'],instance:['实例提醒','server'],
  agent:['Agent 完成','bell'],update:['主控更新','bell'],test:['测试通知','bell'],
};
let scope='all',filter='all',state,feedbackTimer;
const filters={all:()=>true,unread:item=>!item.read,pending:item=>item.pending,read:item=>item.read};
const empty={all:'暂无通知',unread:'没有未读通知',pending:'没有待处理事项',read:'暂无历史通知'};
const times=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
function eventRow({host,item}){
  const row=$('#event').content.firstElementChild.cloneNode(true);
  const [label,icon]=Object.hasOwn(kinds,item.type)?kinds[item.type]:['通知','bell'];
  row.classList.toggle('read',item.read);
  row.classList.toggle('pending',item.pending);
  row.classList.toggle('resolved',item.resolved);
  row.querySelector('.icon').classList.add('c'+state.hosts.indexOf(host)%4);
  row.querySelector('use').setAttribute('href','#'+icon);
  row.querySelector('.host').textContent=host.name;
  row.querySelector('.kind').textContent=label;
  row.querySelector('.state').textContent=item.pending?'待处理':item.resolved?'已处理':'';
  row.querySelector('strong').textContent=item.title;
  row.querySelector('.detail').textContent=item.body;
  const title=`${host.name} · ${label}\n${item.title}\n${item.body}`;
  const open=row.querySelector('[data-action=open]'),mark=row.querySelector('[data-action=read]');
  open.title=title.trim();open.dataset.key=item.key;
  open.setAttribute('aria-label',`${item.read?'已读':'未读'}${item.pending?'，待处理':item.resolved?'，已处理':''}，${title}`);
  mark.hidden=item.read||item.pending;mark.dataset.key=item.key;
  mark.setAttribute('aria-label',`标为已读：${item.title}`);
  const time=row.querySelector('time'),date=new Date(item.createdAt);
  if(item.createdAt&&Number.isFinite(date.getTime())){
    time.dateTime=date.toISOString();time.title=date.toLocaleString('zh-CN');
    time.textContent=date.toDateString()===new Date().toDateString()?times.format(date):`${date.getMonth()+1}月${date.getDate()}日`;
  }
  return row;
}
function render(reset=false){
  if(!state)return;
  const host=state.hosts.find(h=>h.key===state.current),current=$('[data-scope=here]');
  current.disabled=!host;
  current.textContent=current.title=host?'当前 · '+host.name:'当前主控';
  if(!host)scope='all';
  for(const b of document.querySelectorAll('[data-scope]'))b.ariaPressed=String(b.dataset.scope===scope);
  for(const b of document.querySelectorAll('[data-filter]'))b.ariaPressed=String(b.dataset.filter===filter);
  const hosts=scope==='all'?state.hosts:[host];
  const unread=hosts.reduce((count,h)=>count+h.unread,0);
  $('#summary').textContent=unread?`${unread} 条未读`:'';
  const rows=hosts.flatMap(host=>host.items.map(item=>({host,item})));
  const all=$('[data-action=readAll]'),settings=$('[data-action=settings]');
  all.disabled=!rows.some(({item})=>!item.pending&&!item.read);
  all.dataset.key=scope==='all'?'all':host.key;
  settings.disabled=!host;settings.dataset.key=host?.key||'';
  settings.title=host?`通知设置 · ${host.name}`:'通知设置';
  const issues=hosts.flatMap(h=>h.offline?[h.name+' · 连接中断，正在重试']:h.bindingError?[h.name+' · 桌面提醒连接失败，正在重试']:h.mode==='legacy'?[h.name+' · 兼容模式，仅显示本机会话提醒']:[]);
  const status=$('#statusLine');status.hidden=!issues.length;status.textContent=status.title=issues.join('；');
  const shown=rows.filter(({item})=>filters[filter](item)).sort((a,b)=>b.item.createdAt-a.item.createdAt);
  const list=$('#events'),focused=list.contains(document.activeElement)?document.activeElement.dataset:null;
  list.replaceChildren(...shown.map(eventRow));
  $('#empty').hidden=!!shown.length;
  $('#empty h2').textContent=!hosts.length?'暂无已连接的主控':hosts.some(h=>h.mode==='loading'&&!h.offline)?'正在同步通知…':empty[filter];
  if(reset)$('main').scrollTop=0;
  if(focused)list.querySelector(`[data-action="${focused.action}"][data-key="${focused.key}"]:not([hidden])`)?.focus({preventScroll:true});
}
$('nav').addEventListener('click',event=>{
  const target=event.target.closest('button:enabled');
  if(target?.dataset.scope)scope=target.dataset.scope;
  else if(target?.dataset.filter)filter=target.dataset.filter;
  else return;
  render(true);
});
noticeCenter.onSize((expanded,maximized)=>{
  root.classList.toggle('expanded',expanded);root.classList.toggle('maximized',maximized);
  const button=$('[data-action=max]');
  button.title=button.ariaLabel=maximized?'还原':'最大化';
});
noticeCenter.onState((next,reset)=>{
  state=next;root.classList.toggle('dark',next.dark);
  if(reset)scope=filter='all';
  render(reset);
});
noticeCenter.onFeedback(message=>{
  const el=$('#feedback');el.textContent=message;el.hidden=false;
  clearTimeout(feedbackTimer);feedbackTimer=setTimeout(()=>{el.hidden=true},3000);
});
