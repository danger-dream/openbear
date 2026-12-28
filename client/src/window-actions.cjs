const {Menu,app}=require('electron');
const surface=require('./surface.cjs');
const {accelerator,windowBindings}=require('./shortcuts.cjs');
const {editMenu,applicationMenu}=require('./menus.cjs');

function bindInput(win,wc,settings){
  wc.on('context-menu',(_event,params)=>{
    const items=editMenu(params);
    if(items.length)Menu.buildFromTemplate(items).popup({window:win});
  });
  const actions={settings:()=>settings.open(),about:()=>settings.open(surface.rules('settings').updateSection),
    downloads:()=>settings.openDownloads(),close:()=>win.close(),quit:()=>app.quit()};
  wc.on('before-input-event',(event,key)=>{
    if(key.type!=='keyDown'||key.isComposing||settings.recording(win))return;
    const value=accelerator(key);
    if(!value)return;
    const bindings=windowBindings({settingsShortcut:settings.shortcut(),downloadsShortcut:settings.downloadsShortcut?.()});
    const binding=bindings.find(item=>item.value===value);
    if(!binding||!Object.hasOwn(actions,binding.command))return;
    event.preventDefault();
    if(!key.isAutoRepeat)actions[binding.command]();
  });
}
module.exports={bindInput,applicationMenu};
