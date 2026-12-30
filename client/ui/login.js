'use strict';
const $=id=>document.getElementById(id);
const submit=document.querySelector('.main'),form=document.querySelector('form'),dialog=document.querySelector('dialog');
const scheme=matchMedia('(prefers-color-scheme: dark)');
let generation=0,suggestion,edited;
function colors(){document.documentElement.classList.toggle('dark',scheme.matches)}
colors();scheme.onchange=colors;
if(desktop.platform==='darwin')document.documentElement.classList.add('obd-mac');
document.querySelectorAll('[data-action]').forEach(b=>b.onclick=()=>desktop.action(b.dataset.action));
function suggest(){
  if(edited||$('name').value!==suggestion)return;
  const address=$('origin').value.trim();
  suggestion='';
  try{
    const host=new URL(address.includes('://')?address:'https://'+address).hostname;
    const prefix=host.split('.')[0];
    suggestion=(prefix.length<2||/^\d+$/.test(prefix)?host:prefix).slice(0,16);
    if(suggestion.length<2)suggestion='主控';
  }catch{}
  $('name').value=suggestion;
}
function clearError(){
  $('status').textContent='';
  for(const id of ['origin','name'])$(id).removeAttribute('aria-invalid');
}
function reset(message='') {
  generation++;
  $('setup').hidden=false;
  $('pending').hidden=true;
  $('profile').disabled=submit.disabled=$('cancel').disabled=false;
  submit.querySelector('span').textContent='通过 Telegram 登录';
  clearError();
  $('status').textContent=message;
  if(message.includes('更新来源'))return $('source').focus();
  const field=message.includes('名称')?$('name'):$('origin');
  if(message)field.setAttribute('aria-invalid','true');
  field.focus();
}
function target(){return `「${$('name').value.trim()}」 · ${$('origin').value.trim()}`}
async function login(method){
  const serial=++generation;
  $('profile').disabled=submit.disabled=true;
  clearError();
  submit.querySelector('span').textContent='正在连接主控…';
  try {
    // The main process validates the address, graphemes and uniqueness against all saved profiles.
    const result=await desktop.login(method,$('origin').value,{
      name:$('name').value.trim(),icon:form.elements.icon.value,autoConnect:$('autoConnect').checked,
      keepAlive:$('keepAlive').checked,source:method==='start'&&$('source').checked&&!$('source').disabled,
    });
    if(serial!==generation)return;
    if(result.error||result.login)return reset(result.error);
    if(result.connected){
      $('cancel').disabled=true;
      ($('pending').hidden?submit.querySelector('span'):$('pending').querySelector('h2')).textContent='正在打开工作区…';
      return;
    }
    if(result.code){
      $('setup').hidden=true;
      $('pending').hidden=false;
      $('pending').querySelector('h2').textContent='请在 Telegram 核对确认码';
      $('target').textContent=target();
      $('code').textContent=result.code;
      $('cancel').focus();
    }
    setTimeout(()=>{if(serial===generation)login('poll')},1800);
  } catch {if(serial===generation)reset('连接已中断，请重新连接。')}
}
$('origin').oninput=()=>{clearError();suggest()};
$('name').oninput=()=>{clearError();edited=true};
form.onsubmit=e=>{
  e.preventDefault();
  if(submit.disabled||dialog.open)return;
  suggest();
  if($('source').checked&&!$('source').disabled){
    $('destination').textContent=target();dialog.showModal();
  }else login('start');
};
$('back').onclick=()=>dialog.close();
$('confirm').onclick=()=>{dialog.close();login('start')};
$('cancel').onclick=()=>{desktop.login('cancel');reset()};
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!event.isComposing&&!$('pending').hidden)$('cancel').click();
});
desktop.render(data=>{
  dialog.close();
  const {profile,first,source,canChangeSource}=data;
  document.querySelector('.controls [data-action=min]').hidden=!first&&!profile;
  document.querySelector('h1').textContent=profile?'重新登录':first?'登录 OpenBear':'添加主控';
  $('origin').value=data.origin||'';
  $('origin').readOnly=!!profile;
  $('name').value=profile?.name||'';
  suggestion='';edited=!!profile;suggest();
  form.elements.icon.value=profile?.icon||'briefcase';
  $('autoConnect').checked=profile?.autoConnect!==false;
  $('keepAlive').checked=profile?.keepAlive!==false;
  $('source').checked=first||source;
  $('source').disabled=first||source||!canChangeSource;
  $('hint').textContent=first?'首台主控将提供客户端更新。':source?'可在「关于与更新」中更换更新来源。':
    !canChangeSource?'正在更新客户端，暂时不能更换来源。':'关闭后台在线后，切离主控可能暂停桌面通知。';
  reset(data.message);
  desktop.ready();
  if(data.resume)login('resume');
});
