import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {reactive, watch} from 'vue';

const code = readFileSync(new URL('./ChannelsView.vue', import.meta.url), 'utf8');
const section = (a,b) => code.slice(code.indexOf(a), code.indexOf(b,code.indexOf(a)));
function fixture() {
  const source = section('function applyCatalogMetadataToModelForm(', 'function applyModelMatchSuggestion(')
    + section('function clearModelSelectedSource()', 'function modelFormSource()');
  return new Function(`
    const window={setTimeout(){return 1}, clearTimeout(){}}, okOrThrow=x=>x;
    const modelForm={}, modelDialog={}, modelMode={}, modelSelectedSource={}, modelMatchSuggestion={}, modelMatchLoading={}, modelsDev={value:{available:true}};
    const modelCatalogQuery={}, modelCatalogDropdownOpen={}, cloneCostTable=x=>x, cloneFastRequest=x=>x, syncThinkingLevelsFromText=()=>{};
    let modelIdMatchSeq=0, modelIdMatchTimer=0, resolve;
    const Api={modelsDevMatch:()=>new Promise(done=>{resolve=done})};
    ${source}
    return {openEditModel, openCreateModel, modelForm, payload:()=>modelPayload({}), runModelIdMatch, scheduleModelIdAutoMatch,
      answer:()=>resolve({match:{source:{providerId:'fixture',modelId:'alpha'},metadata:{contextWindow:775000}}})};
  `)();
}

test('renaming a model preserves audio and PDF without inventing vision', () => {
  const ui=fixture();
  const input=['text','audio','pdf'];
  ui.openEditModel({id:'x',input});
  ui.modelForm.name='renamed';
  assert.deepEqual(ui.payload().input, input);
});

test('the previous match cannot land between ID change and debounce', async () => {
  const ui=fixture();
  ui.openCreateModel();
  ui.modelForm.id='alpha';
  const old=ui.runModelIdMatch('alpha',{autoApply:true});
  ui.modelForm.id='beta';
  ui.scheduleModelIdAutoMatch();
  ui.answer();
  await old;
  assert.equal(ui.payload().modelsDev, undefined);
  assert.equal(ui.modelForm.contextWindow,128000);
});

function providerFixture() {
  return new Function('reactive', 'watch', `
    const ref=value=>({value}), selectedName=ref('A'), selectedProvider=ref({name:'A',models:[{id:'A1'}]}),
      providerForm=reactive({}), providerMode=ref('edit'), providerDialog=ref(false), providerModelItems=ref([]),
      providerModelSearch=ref(''), providerTextMode=ref(false), providerFetchHint=ref(''), providerNewPrimary=ref(''),
      fetchingModels=ref(false), providerCheckedItems={get value(){return providerModelItems.value.filter(m=>m.checked)}};
    let respond;
    const Api={fetchChannelModels:()=>new Promise(r=>{respond=r})}, okOrThrow=x=>x, apiError=String,
      ElMessage={success(){},error(e){throw Error(e)}}, isPlaceholderDefaultModel=()=>false, ensureProviderNewPrimary=()=>{};
    ${section('function parseModelsTextLocal(', 'const providerActiveModelsForPrimary')}
    ${section('let providerFetchSeq =', 'async function hydrateProviderItemMatches()')}
    function hydrateProviderItemMatches(){}
    ${section('async function fetchProviderModels()', 'async function saveProvider()')}
    openEditProvider();
    return { providerModelItems, fetchProviderModels, toggleProviderTextMode,
      next(){providerDialog.value=false; selectedName.value='B';selectedProvider.value={name:'B',models:[{id:'B1'}]}; openEditProvider()},
      answer(){respond({models:[{id:'A2'}]})} };
  `)(reactive, watch);
}

test('provider fetch cannot replace a subsequent dialog; absent models stay selected', async () => {
  const ui=providerFixture();
  const old=ui.fetchProviderModels(); ui.next(); ui.answer(); await old;
  assert.deepEqual(ui.providerModelItems.value.map(m=>m.id), ['B1']);
  const next=ui.fetchProviderModels(); ui.answer(); await next;
  assert.equal(ui.providerModelItems.value.find(m=>m.id==='B1').checked,true);
});

test('provider text mode round-trips punctuation in identifiers and labels', () => {
  const ui=providerFixture();
  ui.providerModelItems.value=[{id:'model:7b',name:'Foo, bar',checked:true}];
  ui.toggleProviderTextMode(); ui.toggleProviderTextMode();
  assert.deepEqual(ui.providerModelItems.value.map(({id,name})=>[id,name]), [['model:7b','Foo, bar']]);
});

function providerMergeFixture(existing) {
  return new Function('reactive', 'watch', `
    const ref=value=>({value}), selectedName=ref('A'),
      selectedProvider=ref({name:'A',baseUrl:'https://a.test/v1',protocol:'chat',enabled:true,models:${JSON.stringify(existing)}}),
      providerForm=reactive({}), modelsDev=ref({available:false}),
      providerMode=ref('edit'), providerDialog=ref(false), providerModelItems=ref([]),
      providerModelSearch=ref(''), providerTextMode=ref(false), providerFetchHint=ref(''), providerNewPrimary=ref(''),
      providerSaving=ref(false), providerPrimaryMissing=ref(false),
      fetchingModels=ref(false), providerCheckedItems={get value(){return providerModelItems.value.filter(m=>m.checked)}};
    const pending=[];
    let savedBody=null;
    const Api={
      fetchChannelModels:()=>new Promise(r=>pending.push(r)),
      updateChannel:async(name,body)=>{savedBody=body; return {ok:true};},
      createChannel:async body=>{savedBody=body; return {ok:true};},
    };
    const okOrThrow=x=>x, apiError=String, loadList=async()=>{};
    const ElMessage={success(){},error(e){throw Error(e)},warning(){}};
    const isPlaceholderDefaultModel=m=>Boolean(m.placeholder);
    const ensureProviderNewPrimary=()=>{};
    ${section('function parseModelsTextLocal(', 'const providerActiveModelsForPrimary')}
    ${section('let providerFetchSeq =', 'async function removeProvider()')}
    openEditProvider();
    return {
      providerForm, providerModelItems, providerFetchHint, fetchingModels, fetchProviderModels,
      toggleProviderTextMode, checkAllProviderModels, saveProvider, openCreateProvider,
      answer(models, index=0){pending.splice(index,1)[0]({models, count:models.length})},
      saved:()=>savedBody,
    };
  `)(reactive, watch);
}

test('fetching models on an existing channel keeps order and specs, appending unchecked new models', async () => {
  const ui = providerMergeFixture([
    {id:'zeta', name:'Zeta 自定义', contextWindow:500000, maxTokens:64000, reasoning:true},
    {id:'gone', name:'Gone', contextWindow:128000, maxTokens:8192},
    {id:'alpha', name:'Alpha', contextWindow:200000, maxTokens:8192, reasoning:false},
  ]);
  const first = ui.fetchProviderModels();
  ui.answer([
    {id:'alpha', name:'Alpha Upstream', upstreamMetadata:{contextWindow:1000000, reasoning:true}},
    {id:'beta-new', name:'Beta New'},
    {id:'zeta', name:'Zeta'},
  ]);
  await first;

  assert.deepEqual(ui.providerModelItems.value.map(m=>m.id), ['zeta', 'gone', 'alpha', 'beta-new']);
  const [zeta, gone, alpha, betaNew] = ui.providerModelItems.value;
  assert.equal(gone.status, 'removed');
  assert.equal(gone.checked, true);
  assert.equal(zeta.existingSummary.contextWindow, 500000);
  assert.equal(zeta.upstreamMetadata, null);
  assert.equal(zeta.match, null);
  assert.equal(alpha.upstreamMetadata, null);
  assert.equal(alpha.existingSummary.contextWindow, 200000);
  assert.equal(betaNew.checked, false);
  assert.equal(betaNew.status, 'new');

  // 重复拉取不重复追加，也不把已勾选的新模型重置回未勾选
  betaNew.checked = true;
  const second = ui.fetchProviderModels();
  ui.answer([{id:'beta-new', name:'Beta New'}, {id:'gamma-new', name:'Gamma New'}]);
  await second;
  assert.deepEqual(ui.providerModelItems.value.map(m=>m.id), ['zeta', 'gone', 'alpha', 'beta-new', 'gamma-new']);
  assert.equal(betaNew.checked, true);
  assert.equal(ui.providerModelItems.value.at(-1).checked, false);

  await ui.saveProvider();
  assert.deepEqual(ui.saved().models.map(m=>m.id), ['zeta', 'gone', 'alpha', 'beta-new']);
  assert.equal(ui.saved().models[0].contextWindow, undefined);
  assert.equal(ui.saved().models.at(-1).id, 'beta-new');
});

test('select-all and clear skip models missing from the latest upstream fetch', async () => {
  const ui = providerMergeFixture([
    {id:'keep', name:'Keep', contextWindow:128000, maxTokens:8192},
    {id:'gone', name:'Gone', contextWindow:128000, maxTokens:8192},
  ]);
  const pending = ui.fetchProviderModels();
  ui.answer([{id:'keep', name:'Keep'}, {id:'new1', name:'New1'}]);
  await pending;

  ui.checkAllProviderModels(false);
  assert.deepEqual(ui.providerModelItems.value.map(m=>m.checked), [false, true, false]);
  ui.checkAllProviderModels(true);
  assert.deepEqual(ui.providerModelItems.value.map(m=>m.checked), [true, true, true]);
});

async function fetchList(ui, models) {
  const fetch = ui.fetchProviderModels();
  ui.answer(models);
  await fetch;
}

test('provider refresh: select-all saves only the latest candidates, names, matches and specs', async () => {
  const ui = providerMergeFixture([{id:'legacy', name:'Custom', contextWindow:40000}]);
  await fetchList(ui, [{id:'legacy'}, {id:'extra', name:'Old', upstreamMetadata:{contextWindow:640000},
    match:{source:{providerId:'old'}}}, {id:'old-only'}]);
  ui.providerModelItems.value[1].checked = true;
  ui.providerForm.baseUrl = 'https://b.test/v1';
  await fetchList(ui, [{id:'legacy'}, {id:'extra', name:'New'}, {id:'new-only', upstreamMetadata:{maxTokens:8192}}]);
  assert.deepEqual(ui.providerModelItems.value.map(m=>[m.id,m.checked]), [['legacy',true],['extra',true],['new-only',false]]);
  assert.equal(ui.providerModelItems.value[1].match, null);
  ui.checkAllProviderModels(true);
  await ui.saveProvider();
  assert.equal(ui.saved().baseUrl, 'https://b.test/v1');
  assert.deepEqual(ui.saved().models, [{id:'legacy',name:'Custom'}, {id:'extra',name:'New'},
    {id:'new-only',name:'new-only',upstreamMetadata:{maxTokens:8192}}]);
});

test('provider refresh: text edits survive; a text round trip does not pin an unedited candidate', async () => {
  const ui = providerMergeFixture([{id:'saved',name:'Saved'}]);
  await fetchList(ui, [{id:'saved'}, {id:'auto'}, {id:'alias',name:'Upstream',upstreamMetadata:{contextWindow:640000}}]);
  ui.checkAllProviderModels(true);
  ui.toggleProviderTextMode();
  ui.providerForm.modelsText = 'saved:Edited\nauto:auto\nalias:My label\ncustom:Manual';
  ui.toggleProviderTextMode();
  await fetchList(ui, [{id:'alias',name:'Changed'}]);
  assert.deepEqual(ui.providerModelItems.value.map(m=>m.id), ['saved','alias','custom']);
  ui.toggleProviderTextMode();
  const refresh = ui.fetchProviderModels();
  ui.providerForm.modelsText += '\nadded:Typed while waiting';
  ui.answer([{id:'saved',name:'Default'}, {id:'custom',name:'Ignore',upstreamMetadata:{contextWindow:12345}}]);
  await refresh;
  ui.toggleProviderTextMode();
  await ui.saveProvider();
  assert.deepEqual(ui.saved().models, [{id:'saved',name:'Edited'}, {id:'alias',name:'My label'},
    {id:'custom',name:'Manual',upstreamMetadata:{contextWindow:12345}}, {id:'added',name:'Typed while waiting'}]);
});

test('provider refresh: rows omitted from the text editor retain their saved identity and checkbox', async () => {
  const ui = providerMergeFixture([{id:'first'}, {id:'hidden',name:'My saved name',contextWindow:45000}]);
  await fetchList(ui, [{id:'first'}, {id:'hidden'}]);
  ui.providerModelItems.value[1].checked = false;
  ui.toggleProviderTextMode();
  ui.providerForm.modelsText += '\nmanual:Mine';
  ui.providerForm.baseUrl = 'https://b.test/v1';
  await fetchList(ui, [{id:'first'}, {id:'hidden',name:'Upstream',upstreamMetadata:{contextWindow:640000}}]);
  const hidden = ui.providerModelItems.value.find(m=>m.id==='hidden');
  assert.equal(hidden.checked, false);
  assert.equal(hidden.existingSummary?.contextWindow, 45000);
  ui.checkAllProviderModels(true);
  await ui.saveProvider();
  assert.deepEqual(ui.saved().models, [{id:'first',name:'first'}, {id:'hidden',name:'My saved name'}, {id:'manual',name:'Mine'}]);
});

test('provider refresh: changing the source retires stale candidates immediately and ignores a late reply', async () => {
  const ui = providerMergeFixture([{id:'saved'}]);
  await fetchList(ui, [{id:'saved'}, {id:'stale'}, {id:'same'}]);
  ui.checkAllProviderModels(true);
  const old = ui.fetchProviderModels();
  ui.providerForm.protocol = 'responses';
  assert.equal(ui.fetchingModels.value, false);
  assert.deepEqual(ui.providerModelItems.value.map(m=>m.id), ['saved']);
  const fresh = ui.fetchProviderModels();
  ui.answer([{id:'same',name:'Current'}], 1);
  await fresh;
  ui.answer([{id:'stale'}, {id:'same',name:'Late'}]);
  await old;
  assert.deepEqual(ui.providerModelItems.value.map(m=>[m.name,m.checked]), [['saved',true],['Current',true]]);
  ui.providerForm.apiKey = 'synthetic';
  await ui.saveProvider();
  assert.deepEqual(ui.saved().models, [{id:'saved',name:'saved'}]);
});

test('provider refresh: new channel keeps typed rows and explicit choices alongside the small-list default', async () => {
  const ui = providerMergeFixture([]);
  ui.openCreateProvider();
  ui.toggleProviderTextMode();
  ui.providerForm.modelsText = 'manual:My model';
  await fetchList(ui, [{id:'one'}, {id:'two'}]);
  ui.providerModelItems.value.find(m=>m.id==='one').checked = false;
  await fetchList(ui, [{id:'one'}, {id:'three'}]);
  await ui.saveProvider();
  assert.deepEqual(ui.saved().models, [{id:'manual',name:'My model'}, {id:'three',name:'three'}]);
});
