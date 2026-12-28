const $=id=>document.getElementById(id);
const submit=document.querySelector('.main');
const scheme=matchMedia('(prefers-color-scheme: dark)');
let generation=0;
function colors(){document.documentElement.classList.toggle('dark',scheme.matches)}
colors();scheme.onchange=colors;
if(desktop.platform==='darwin')document.documentElement.classList.add('obd-mac');
document.querySelectorAll('[data-action]').forEach(b=>b.onclick=()=>desktop.action(b.dataset.action));
function reset(message='') {
  generation++;
  $('setup').hidden=false;
  $('pending').hidden=true;
  $('origin').disabled=submit.disabled=$('cancel').disabled=false;
  submit.querySelector('span').textContent='通过 Telegram 登录';
  $('status').textContent=message;
  $('origin').setAttribute('aria-invalid',String(!!message));
  $('origin').focus();
}
async function login(method){
  const serial=++generation;
  $('origin').disabled=submit.disabled=true;
  $('status').textContent='';
  submit.querySelector('span').textContent='正在连接主控…';
  try {
    const result=await desktop.login(method,$('origin').value);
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
      $('code').textContent=result.code;
    }
    setTimeout(()=>{if(serial===generation)login('poll')},1800);
  } catch {if(serial===generation)reset('连接已中断，请重新连接。')}
}
$('origin').oninput=()=>{$('origin').removeAttribute('aria-invalid');$('status').textContent=''};
document.querySelector('form').onsubmit=e=>{e.preventDefault();if(!$('origin').disabled)login('start')};
$('cancel').onclick=()=>{desktop.login('cancel');reset()};
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!event.isComposing&&!$('pending').hidden)$('cancel').click();
});
desktop.render(data=>{
  $('origin').value=data.origin||'';
  reset(data.message);
  if(data.resume)login('resume');
});
