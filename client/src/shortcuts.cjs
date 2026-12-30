const surface=require('./surface.cjs');
const policy=()=>surface.rules('commands').shortcuts;
const mac=process.platform==='darwin';
const special={Comma:',',Period:'.',Slash:'/',Space:'Space'};
const windowCommands=new Set(['settings','downloads','about','close','quit']);
// Never shadow native editing/system keys, even with a new binding table.
const system=new Set(['CommandOrControl+A','CommandOrControl+C','CommandOrControl+V','CommandOrControl+X',
  'CommandOrControl+Y','CommandOrControl+Z','CommandOrControl+Shift+Z','CommandOrControl+Shift+V','Alt+F4']);
const cocoa=new Set(['CommandOrControl+H','CommandOrControl+M','CommandOrControl+Space','CommandOrControl+Alt+H']);

// Keep the same physical key across different input languages. No system/meta combinations on PC.
function accelerator({code,meta,control,shift,alt},isMac=mac){
  if(typeof code!=='string'||!isMac&&meta||!meta&&!control&&!alt)return;
  const key=Object.hasOwn(special,code)?special[code]:/^(Key[A-Z]|Digit\d|F([1-9]|1[012]))$/.test(code)?code.replace(/^(Key|Digit)/,''):null;
  if(key)return [(isMac?meta:control)&&'CommandOrControl',isMac&&control&&'Control',alt&&'Alt',shift&&'Shift',key].filter(Boolean).join('+');
}
function descriptor(value,isMac=mac){
  const parts=value.split('+'),key=parts.pop();
  const code=Object.keys(special).find(name=>special[name]===key)||(/^[A-Z]$/.test(key)?'Key'+key:/^\d$/.test(key)?'Digit'+key:key);
  const primary=parts.includes('CommandOrControl');
  const names=isMac?{CommandOrControl:'⌘',Control:'⌃',Alt:'⌥',Shift:'⇧'}:{CommandOrControl:'Ctrl'};
  if(isMac&&parts[0]==='CommandOrControl')parts.push(parts.shift());
  const label=[...parts.map(part=>names[part]||part),key].join(isMac?'':'+');
  return {code,control:isMac?parts.includes('Control'):primary,meta:isMac&&primary,alt:parts.includes('Alt'),shift:parts.includes('Shift'),label};
}
function chord({code,primary,control,alt,shift}={},isMac=mac){
  return accelerator({code,meta:isMac&&primary,control:isMac?control:primary,alt,shift},isMac);
}
// Keep the persisted keys and the legacy destructured `defaults` API, not a snapshot of the surface.
const defaults={
  get toggle(){return chord(policy().defaults.toggle)},
  get newChat(){return chord(policy().defaults.newChat)},
  get settings(){return chord(policy().defaults.settings)},
};
function usable(key,isMac=mac){
  return typeof key==='string'&&key.length<=50&&!system.has(key)&&!(isMac&&cocoa.has(key))&&
    accelerator(descriptor(key,isMac),isMac)===key;
}
function reserved(key){
  const {fixed,reserved}=policy();
  return system.has(key)||mac&&cocoa.has(key)||reserved.some(name=>key===chord(fixed[name]));
}
function validKeys(keys){
  const values=Object.keys(defaults).map(name=>keys?.[name]);
  return new Set(values).size===values.length&&values.every(key=>usable(key)&&!reserved(key));
}
function downloadsShortcut(keys){
  const key=chord(policy().fixed.downloads);
  return usable(key)&&!Object.values(keys).includes(key)?key:'';
}
// Mac menu accelerators and before-input-event must resolve the very same commands.
function windowBindings({settingsShortcut,downloadsShortcut},platform=process.platform){
  const {fixed,window}=policy(),isMac=platform==='darwin';
  const custom={settings:settingsShortcut,downloads:downloadsShortcut};
  const bindings=[];
  for(const {command,key,macMenu,platform:only} of window){
    if(!windowCommands.has(command)||typeof key!=='string'||only&&only!==platform)continue;
    const value=Object.hasOwn(custom,key)?custom[key]:chord(fixed[key],isMac);
    if(usable(value,isMac))bindings.push({command,value,macMenu});
  }
  return bindings;
}
function shortcuts(globalShortcut,prefs,actions,notify){
  if(typeof actions==='function')actions={toggle:actions};
  const suspended=new Map();
  let bound,warning='',closed=false;
  function handler(){
    const {command}=policy().global;
    if(['toggle','settings','downloads','about'].includes(command)&&typeof actions[command]==='function')return actions[command];
  }
  function register(key){
    try{return usable(key)&&!!handler()&&globalShortcut.register(key,()=>handler()?.())}catch{return false}
  }
  function paused(){
    const {pauseDuring}=policy().global;
    return closed||[...suspended.values()].some(reason=>pauseDuring.includes(reason));
  }
  function sync(){
    const target=paused()||!handler()?null:prefs.state.keys.toggle;
    if(bound&&bound!==target){globalShortcut.unregister(bound);bound=null}
    if(target&&!bound){
      if(register(target))bound=target;
      const next=bound?'':policy().messages.occupied;
      if(warning!==next){warning=next;notify()}
    }
  }
  function suspend(win,active,reason='recording'){
    if(active===suspended.has(win))return;
    if(active)suspended.set(win,reason);else suspended.delete(win);
    sync();
  }
  function change(input){
    const {messages,defaults:labels}=policy();
    const next={...defaults};
    if(input){
      if(typeof input.key!=='string'||!Object.hasOwn(defaults,input.key))return messages.unknown;
      const value=accelerator(input);
      if(!value)return messages.combination.replace('{modifiers}',mac?messages.macModifiers:messages.modifiers);
      if(reserved(value))return messages.reserved;
      const conflict=Object.keys(defaults).find(key=>key!==input.key&&prefs.state.keys[key]===value);
      if(conflict)return messages.conflict.replace('{label}',()=>labels[conflict].label);
      Object.assign(next,prefs.state.keys,{[input.key]:value});
    }
    return replaceKeys(next,!input||input.key==='toggle');
  }
  function replaceKeys(next,acquire=true){
    const {messages}=policy();
    if(!validKeys(next))return messages.invalid;
    // Acquire the replacement before releasing the old key; a conflict must not disable the old one.
    const replace=bound!==next.toggle&&acquire;
    if(replace&&(paused()||!register(next.toggle)))return messages.occupied;
    try{prefs.save({keys:next})}catch(e){if(replace)globalShortcut.unregister(next.toggle);throw e}
    if(replace){
      if(bound)globalShortcut.unregister(bound);
      bound=next.toggle;warning='';
    }
    notify();
  }
  return {sync,change,replace:next=>replaceKeys(next),suspend,get warning(){return warning},close(){closed=true;sync()}};
}
module.exports={defaults,validKeys,accelerator,descriptor,shortcuts,downloadsShortcut,windowBindings};
