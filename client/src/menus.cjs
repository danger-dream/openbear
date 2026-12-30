const surface=require('./surface.cjs');
const {downloadsShortcut,windowBindings}=require('./shortcuts.cjs');
const commands=new Set(['show','downloads','settings','about','pair','notices','start','extension','logout','forget','quit']);
const roles={hide:'hide',hideOthers:'hideOthers',unhide:'unhide',quit:'quit',edit:'editMenu',resetZoom:'resetZoom',
  zoomIn:'zoomIn',zoomOut:'zoomOut',fullscreen:'togglefullscreen',window:'windowMenu',minimize:'minimize',
  zoom:'zoom',close:'close',front:'front'};
const editFlags={undo:'canUndo',redo:'canRedo',copy:'canCopy',cut:'canCut',paste:'canPaste',selectAll:'canSelectAll'};

// Declarative variants for menus and notices. No expressions, nested property lookup or code from the surface.
function matches(state,when){
  if(when===undefined)return true;
  if(typeof when==='boolean')return when;
  if(Array.isArray(when))return when.some(option=>matches(state,option));
  return Object.entries(when).every(([key,test])=>{
    const value=Object.hasOwn(state,key)?state[key]:undefined;
    return Array.isArray(test)?test.includes(value):Boolean(value)===test;
  });
}
function format(text,values){
  return typeof text==='string'?text.replace(/\{(\w+)\}/g,(_,key)=>Object.hasOwn(values,key)?values[key]??'':''):'';
}
function label(source,state,values){
  const text=Array.isArray(source)?source.find(row=>matches(state,row.when))?.text:source;
  return format(text,values);
}
function updateLabel(snapshot){
  return label(surface.rules('commands').update,snapshot,{pending:snapshot.pending});
}
function editMenu({isEditable,selectionText,editFlags:flags}){
  if(!isEditable&&!selectionText)return [];
  const {labels,editor,selection}=surface.rules('commands').edit;
  return (isEditable?editor:selection).flatMap(role=>{
    if(role==='separator')return {type:'separator'};
    if(typeof role!=='string'||!Object.hasOwn(editFlags,role))return [];
    return {role,label:labels[role],enabled:!!flags[editFlags[role]]};
  });
}
function template(rows,{state,actions,values,keys},common=[]){
  return rows.flatMap(row=>{
    if(row==='separator')return {type:'separator'};
    if(row==='common')return common;
    const item={label:label(row.label,state,values)};
    if(row.enabled!==undefined)item.enabled=matches(state,row.enabled);
    if(row.system!==undefined){
      if(typeof row.system!=='string'||!Object.hasOwn(roles,row.system))return [];
      item.role=roles[row.system];
    }else if(row.command!==undefined){
      const name=row.command;
      if(!commands.has(name)||typeof actions[name]!=='function')return [];
      if(name==='pair'&&state.canPair===false){item.enabled=false;item.label='电脑已关联其他主控'}
      if(name==='logout'&&state.workspace)item.label+=' · '+state.workspace;
      const handler=actions[name];
      if(name==='notices'||name==='start'){
        item.type='checkbox';item.checked=!!state[name];item.click=entry=>handler(entry.checked===true);
      }else item.click=()=>handler();
      const binding=keys.find(key=>key.macMenu&&key.command===name);
      if(binding)item.accelerator=binding.value;
    }
    if(Array.isArray(row.items))item.submenu=template(row.items,{state,actions,values,keys},common);
    return item;
  });
}
function nativeMenu(items){return require('electron').Menu.buildFromTemplate(items)}
function buildMenus({state,actions,workspaces=[]}){
  const rules=surface.rules('commands');
  const values={downloads:state.downloads,version:state.version,deviceName:state.device?.name,update:updateLabel(state.update)};
  const context={state,actions,values,keys:state.mac?windowBindings(state,'darwin'):[]};
  const common=template(rules.common,context);
  common.splice(1,0,...workspaces);
  return {menu:nativeMenu(template(rules.tray,context,common)),
    application:state.mac?nativeMenu(template(rules.application,context,common)):null};
}
function applicationMenu(items,settings){
  if(process.platform!=='darwin')return null;
  const context={state:{mac:true},actions:{about:()=>settings.open(surface.rules('settings').updateSection)},keys:[],values:{}};
  return nativeMenu(template(surface.rules('commands').application,context,items));
}
module.exports={buildMenus,updateLabel,downloadsShortcut,applicationMenu,editMenu,matches,format};
