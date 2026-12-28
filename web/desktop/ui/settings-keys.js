'use strict';
// Shared by the local settings window and the isolated world of the account view.
function settingsToggle(e,platform){
  if(e.defaultPrevented||e.isComposing||e.repeat||e.altKey||e.shiftKey||e.code!=='KeyB')return false;
  if(!platform)return (e.ctrlKey||e.metaKey)&&!e.target.matches('input,select');
  return e.isTrusted&&(platform==='darwin'?e.metaKey:e.ctrlKey)&&
    !e.target.closest?.('input,select,textarea,[contenteditable],.monaco-editor');
}
if(window.nativeSettingsKeys)window.addEventListener('keydown',e=>{
  if(!settingsToggle(e,window.nativeSettingsKeys.platform))return;
  e.preventDefault();window.nativeSettingsKeys.toggle();
});
