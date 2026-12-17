import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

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
  return new Function(`
    const ref=value=>({value}), selectedName=ref('A'), selectedProvider=ref({name:'A',models:[{id:'A1'}]}),
      providerForm={}, providerMode=ref('edit'), providerDialog=ref(false), providerModelItems=ref([]),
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
  `)();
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
