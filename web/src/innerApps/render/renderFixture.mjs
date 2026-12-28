export const entry = `
import {createApp,h,shallowRef} from 'vue';
import AppContent from '/src/innerApps/render/AppContent.vue';
import RunProgress from '/src/innerApps/RunProgress.vue';
import {exportHtml} from '/src/innerApps/render/export.js';
import '/src/theme-tokens.css';
const input = shallowRef();
window.show = (doc, state = {}, readonly = false) => {
  window.events = [];
  window.exportPage = () => exportHtml(doc);
  input.value = {doc, state, readonly};
};
window.showProgress = record => { input.value = {record}; };
createApp({render: () => !input.value ? null : input.value.record ? h(RunProgress, input.value) : h(AppContent, {
  ...input.value,
  onReady: () => events.push(['ready']),
  onError: message => events.push(['error', message]),
  onSelect: selection => events.push(['select', selection]),
  onState: (state,ack) => {events.push(['state', state]); ack?.(!!state);},
  onAsk: ask => events.push(['ask', ask]),
  onCall: ({operation,args,decision,resolve}) => {events.push(['call', operation, args]); resolve({runId: decision==='saved'?'run_stopped':'run_test'});},
  onTask: ({runId,after,resolve}) => {
    events.push(['task', runId, after]);
    if (runId==='run_stopped') resolve({state:'cancelled', seq:2, effectUnknown:true});
    else resolve({state:after ? 'completed' : 'running', seq:after + 1, progress:after ? 100 : 50});
  }
})}).mount('#app');`;

export const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:var(--ob-chat-bg)}#app{max-width:740px;margin:12px auto;padding:12px;background:var(--ob-chat-panel)}</style></head><body><main id="app"></main><script type="module" src="/@id/__x00__virtual:render-test"></script></body></html>`;

export const samples = {
  breakdown: {fields: {id: 'id', parent: 'p', label: 'id', value: 'used', previous: 'old', total: 300, unit: 'GiB', scope: '系统盘'}, data: [
    {id:'/data', used:126, old:105}, {id:'/var', used:58, old:55}, {id:'/home', used:32, old:31}, {id:'其他', used:14, old:15},
    {id:'日志', used:30, p:'/var', old:29}, {id:'缓存', used:28, p:'/var', old:26},
  ]},
  compare: {fields: {label: 'name', metrics:['费用','流量'], unit:{'费用':'元','流量':'GB'}}, data: [
    {name:'套餐甲', 费用:55, 流量:10}, {name:'套餐乙', 费用:48, 流量:null}, {name:'套餐丙', 费用:97, 流量:50},
  ]},
  trend: {fields: {time:'time', value:'v', series:'name', unit:'ms'}, data: [10,11,18,25,17,18,33,15].flatMap((v,i) => {
    const time = '2026-12-19T0' + i + ':00:00Z';
    return [{time, v, name:'北线'}, {time, v:i === 3 ? null : 50 - v, name:'南线'}];
  })},
  relation: {fields: {}, data: {nodes: ['网关','队列','调度','服务'].map((label,id)=>({id,label})),
    edges:[{source:0,target:1},{source:0,target:2},{source:1,target:3},{source:2,target:3}]}},
  html: {data:{fee:75, probe:'</script><img src=x>'}, manifest:{actions:[{name:'analyze',title:'计算差额'}]}, html:`
    <label>预算 <input type="range" min="30" max="150"></label><output></output>
    <button data-ob-online onclick="ob.ask({text:'分析这段',mode:'submit'})">分析</button>
    <button data-ob-online onclick="run()">运行</button><p id="result"></p>
    <script>
    const el = document.querySelector('input');
    el.value = ob.state.get().budget || 60;
    function calc(){const budget=+el.value;document.querySelector('output').textContent='还差 ¥'+Math.max(0,ob.data.fee-budget);ob.select({budget});ob.state.set({budget})}
    el.oninput=calc;calc();
    ob.onContext(ctx=>document.body.dataset.theme=ctx.theme);
    async function run(){const {runId}=await ob.call('analyze',{amount:+el.value});ob.watch(runId,0,t=>document.querySelector('#result').textContent=t.state)}
    </script>`},
};
for (const [view, sample] of Object.entries(samples)) Object.assign(sample, {view, title:'示例', version:1, trusted:true, snapshot:'sample', appId:'app_fixture'});

export const mixed = {...samples.compare,
  fields: {columns:['问题','平台','优先级','次数','复现','说明'], label:'问题', metrics:['次数']},
  data: [
    {问题:'首次启动慢', 平台:'iOS', 优先级:'P2', 次数:7, 复现:true, 说明:'从桌面冷启动，首次画面出现前等待较长。', extra:'not-published'},
    {问题:'同步延迟', 平台:'Web', 优先级:'P1', 次数:21, 复现:false, 说明:'稍后再试'},
    {问题:'首次启动慢', 平台:'iOS', 优先级:'P2', 次数:7, 复现:true, 说明:'从桌面冷启动，首次画面出现前等待较长。'},
    {问题:'切换主题闪烁', 平台:'Android', 优先级:'P3', 次数:null, 复现:false, 说明:'<b>闪烁</b>\n仅深色主题'},
    {问题:'图片加载失败', 平台:'Web', 优先级:'P2', 次数:3, 复现:true, 说明:'离线时出现'},
  ],
};
export const calculator = {...samples.html, html:`
  <label>单价<input id="price" type="number" value="10"></label>
  <label>数量<input id="amount" type="range" min="1" max="50" value="3"></label>
  <input id="otp" autocomplete="one-time-code" type="number" value="111">
  <output id="total"></output>
  <script>
    ob.calc(['price','amount'], ({price,amount})=>{
      document.getElementById('total').textContent=price==null?'—':price*amount;
    });
  </script>`};
