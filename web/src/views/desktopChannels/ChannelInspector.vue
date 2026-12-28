<script setup>
import { computed, nextTick, ref } from 'vue';
import { Cable, ChevronRight, Ellipsis, RefreshCw, SquarePen, Star, Zap } from '@lucide/vue';
import { compact, rateLabels, rateText } from './channelData.js';
import UsageDetails from './UsageDetails.vue';

const props = defineProps({ row: Object, format: Object, catalog: Object, busy: Boolean, testing: Boolean, menuOpen: Boolean });
const emit = defineEmits(['action', 'menu', 'back']);
const model = computed(() => props.row.model);
const origin = computed(() => {
  const src = model.value.modelsDev;
  if (src?.bound) return {
    label: src.needsSync ? '首次同步' : src.updateAvailable ? '目录有更新' : '已绑定',
    title: `${src.providerId}/${src.modelId}`, update: src.needsSync || src.updateAvailable,
  };
  return props.format.placeholder(model.value)
    ? { label: '匹配规格', title: '使用默认规格' } : { label: '绑定目录', title: '未绑定元数据' };
});
const specs = computed(() => [
  ['上下文', model.value.contextWindow], ['最大输出', model.value.maxTokens], ['压缩触发', model.value.rolloverTriggerTokens],
]);
const prices = computed(() => {
  const rows = [];
  const add = (kind, rates = {}) => {
    rows.push({ label: kind, rates });
    for (const tier of props.format.tiers({ cost: rates })) {
      rows.push({ label: `${kind === 'Fast' ? 'Fast ' : ''}>${compact(tier.contextTokens)}`, rates: tier, threshold: tier.contextTokens });
    }
  };
  if (props.row.price && (Object.keys(rateLabels).some(k => props.row.price[k] != null) || props.row.price.tiers?.length)) add('标准', props.row.price);
  if (model.value.supportsFast) add('Fast', model.value.fastCost);
  return rows;
});
const precise = computed(() => prices.value.some(({rates}) => Object.keys(rateLabels).some(k => rateText(rates[k]).length > 5)));
const stats = computed(() => model.value.stats || {});
const usage = computed(() => {
  const s = stats.value, f = props.format;
  const {input, output, cache} = f.tokens(s);
  const token = (key, n) => [key, f.compact(n), `${f.num(n)} Token`];
  return [token('输入', input), token('输出', output), token('缓存读', cache),
    ['失败', `${f.num(s.fail_count)} 次`], ['吞吐', f.tps(s.avg_tps)], ['峰值', f.tps(s.peak_tps).replace(' t/s', ''), 'Token / 秒']];
});
const details = computed(() => {
  const m = model.value, f = props.format;
  return [
    ['渠道 / 模型 ID', m.fullname], ['显示名', props.row.name], ['输入能力', f.modalities(m.input)],
    ...specs.value.map(([key, n]) => [key + ' Token', n ? f.num(n) : '按全局比例']),
    ['推理与档位', m.reasoning ? (m.thinkingLevels?.map(l => f.level(l) + (f.isDefault(m, l) ? '（默认）' : '')).join(' / ') || '无可选档位') : '不支持'],
    ...(m.reasoningOptions?.length ? [['推理选项', JSON.stringify(m.reasoningOptions)]] : []),
    ['标准费率', props.row.price ? f.cost(m.cost) : '未提供'], ['Fast', m.supportsFast ? '支持' : '不支持'],
    ...(m.supportsFast ? [['Fast 请求参数', m.fastRequest ? JSON.stringify(m.fastRequest.body) : '未配置'],
      ['Fast 请求头', m.fastRequest ? JSON.stringify(m.fastRequest.headers) : '未配置'], ['Fast 费率', f.cost(m.fastCost)]] : []),
    ['元数据来源', origin.value.title],
  ];
});
const attributes = ref(null), further = ref(null);
function focus() { attributes.value?.focus({preventScroll:true}); }
function expanded() { return !!further.value?.querySelector('details[open]'); }
async function toggleDetails() {
  const open = !expanded();
  for (const el of further.value.querySelectorAll('details')) el.open = open;
  await nextTick();
  attributes.value.scrollTop = open ? further.value.offsetTop : 0;
  focus();
}
defineExpose({ focus, expanded, toggleDetails });
</script>

<template>
  <section class="cw-inspect" :aria-label="`${row.name} 属性 · ${row.key}`">
    <div class="cw-selected">
      <div class="cw-identity">
        <strong :title="row.name">{{ row.name }}</strong><code :title="row.key">{{ row.key }}</code>
      </div>
      <span v-if="model.primary" class="cw-default" title="全局默认模型" aria-label="全局默认模型"><Star class="ob-action-icon" aria-hidden="true" />全局默认</span>
      <button v-else type="button" class="cw-button cw-promote" aria-label="设为全局默认模型" :title="row.provider.enabled ? `将 ${row.key} 设为全局默认模型` : '渠道已停用，无法设为全局默认模型'" :disabled="busy || !row.provider.enabled" @click="emit('action', 'primary')"><Star class="ob-action-icon" aria-hidden="true" /><span>设为全局默认</span></button>
      <button type="button" class="cw-icon" :title="'测试模型 ' + row.name" :aria-label="'测试模型 ' + row.name" :disabled="busy || testing" @click="emit('action', 'probe')"><Zap class="ob-action-icon" aria-hidden="true" /></button>
      <button type="button" class="cw-icon" :title="'编辑模型 ' + row.name" :aria-label="'编辑模型 ' + row.name" :disabled="busy" @click="emit('action', 'edit-model')"><SquarePen class="ob-action-icon" aria-hidden="true" /></button>
      <button type="button" class="cw-icon" title="模型操作" aria-label="模型操作" aria-haspopup="menu" :aria-expanded="menuOpen" @click="emit('menu', $event)"><Ellipsis class="ob-action-icon" aria-hidden="true" /></button>
    </div>
    <div ref="attributes" class="cw-attributes" tabindex="0" :aria-label="row.name + ' 规格、费率与用量'" @keydown.left.self.prevent="emit('back')">
      <div class="cw-fields">
        <div class="cw-meta">
          <dl>
            <div v-for="[key, n] in specs" :key="key"><dt>{{ key }}</dt><dd :title="n ? format.num(n) + ' Token' : '按全局比例'">{{ n ? compact(n) : '全局比例' }}</dd></div>
          </dl>
          <div class="cw-caps"><span>{{ format.modalities(model.input) }}</span><span v-if="model.supportsFast">支持 Fast</span></div>
          <div class="cw-origin">
            <button v-if="catalog.available" type="button" :class="{ 'cw-update': origin.update }" :title="origin.title" :aria-label="'同步元数据：' + row.name" :disabled="busy" @click="emit('action', 'sync')">
              <component :is="model.modelsDev?.bound ? RefreshCw : Cable" class="ob-action-icon" aria-hidden="true" />{{ origin.label }}
            </button>
            <button v-else-if="model.modelsDev?.bound" type="button" title="公共模型目录暂不可用，可管理已有绑定" :disabled="busy" @click="emit('action', 'edit-model')"><Cable class="ob-action-icon" aria-hidden="true" />管理绑定</button>
            <span v-if="catalog.available || model.modelsDev?.bound" :title="origin.title">{{ origin.title }}</span>
            <span v-else>公共模型目录暂不可用，可手动填写参数</span>
          </div>
          <div v-if="model.thinkingLevels?.length" class="cw-thought" role="group" aria-label="默认思考档位">
            <span>思考</span><button v-for="level in model.thinkingLevels" :key="level" type="button" :aria-pressed="format.isDefault(model, level)" :disabled="busy || format.thinkingBusy(model)" :title="'设为默认思考档位：' + format.level(level)" @click="emit('action', 'level', level)">{{ format.level(level) }}</button>
          </div>
          <span v-else class="cw-thought">{{ model.reasoning ? '无可选档位' : '不支持推理' }}</span>
        </div>
        <section class="cw-prices" aria-label="计价，美元 / 百万 Token">
          <table v-if="prices.length" :class="{precise}" aria-label="标准与阶梯计价，美元 / 百万 Token">
            <thead><tr><th scope="col" title="每百万 Token 的美元价格">计价 $/1M</th><th v-for="label in rateLabels" :key="label" scope="col">{{ label }}</th></tr></thead>
            <tbody>
              <tr v-for="({ label, rates, threshold }, i) in prices" :key="i" :class="{tier: threshold}">
                <th scope="row" :title="threshold ? '超过 ' + format.num(threshold) + ' Token' : label">{{ label }}</th>
                <td v-for="(title, k) in rateLabels" :key="k" :data-rate="title" :title="`${label} · ${title}：${rateText(rates[k])} 美元 / 百万 Token`">{{ rateText(rates[k]) }}</td>
              </tr>
            </tbody>
          </table>
          <span v-else>计价 · 费率未提供</span>
        </section>
        <section class="cw-use" aria-label="调用统计">
          <dl class="cw-totals">
            <div><dt>{{ stats.calls ? '累计调用' : '暂无调用' }}</dt><dd>{{ format.num(stats.calls) }}</dd></div>
            <div><dt>成功率</dt><dd>{{ format.rate(stats) }}</dd></div>
            <div><dt>总花费</dt><dd>{{ format.money(stats.cost_usd) }}</dd></div>
          </dl>
          <dl class="cw-breakdown">
            <div v-for="[k, v, title] in usage" :key="k"><dt>{{ k }}</dt><dd :title="title">{{ v }}</dd></div>
          </dl>
        </section>
      </div>
      <div ref="further" class="cw-further">
        <details>
          <summary><ChevronRight class="ob-action-icon" aria-hidden="true" />完整参数</summary>
          <dl><div v-for="[key, value] in details" :key="key"><dt>{{ key }}</dt><dd>{{ value }}</dd></div></dl>
        </details>
        <details>
          <summary><ChevronRight class="ob-action-icon" aria-hidden="true" />用量明细</summary>
          <UsageDetails :stats="stats" :format="format" />
        </details>
      </div>
    </div>
  </section>
</template>

<style scoped>
.cw-inspect { container:cw-properties / inline-size; display:flex; flex-direction:column; min-width:0; min-height:0; overflow:hidden; }
.cw-selected { display:flex; flex:none; align-items:center; gap:1px; background:var(--cw-nav); padding:4px 7px 4px var(--ix); border-bottom:1px solid var(--ob-border); }
.cw-identity { min-width:0; flex:1; display:flex; align-items:baseline; gap:10px; margin-right:5px; }
.cw-identity :is(strong,code) { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cw-identity strong { flex:none; max-width:70%; font-size:var(--ob-size-body); line-height:var(--ob-line-body); font-weight:var(--ob-weight-title); }
.cw-identity code, .cw-default, dt, .cw-caps, .cw-origin, .cw-thought, .cw-prices>span { font-size:var(--ob-size-caption); line-height:var(--ob-line-caption); color:var(--ob-text-subtle); }
.cw-default { display:flex; align-items:center; gap:5px; padding:0 7px; white-space:nowrap; }
.cw-default svg { color:var(--ob-warning); fill:currentColor; }
.cw-selected .cw-promote { font-size:var(--ob-size-caption); }
.cw-attributes { min-height:0; flex:1; overflow:auto; overscroll-behavior:contain; scrollbar-width:thin; outline-offset:-2px; position:relative; padding:0 var(--ix) 10px; overflow-wrap:anywhere; }
.cw-attributes:focus-visible, summary:focus-visible { outline:1px solid var(--ob-blue); }
.cw-fields { display:grid; grid-template-columns:minmax(0,1.16fr) minmax(0,1fr); gap:10px 26px; padding:10px 0 12px; }
.cw-fields dl { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; min-width:0; }
.cw-fields dd { font-weight:var(--ob-weight-medium); }
.cw-meta { grid-column:1/-1; display:grid; grid-template-columns:minmax(0,1fr) fit-content(49%); align-items:center; gap:5px 12px; }
.cw-meta dl { grid-area:1/1; display:flex; flex-wrap:wrap; align-items:baseline; gap:5px clamp(12px,4cqi,36px); }
.cw-meta dl>div { display:flex; align-items:baseline; gap:6px; }
.cw-caps { display:flex; flex-wrap:wrap; align-items:center; gap:3px 7px; grid-area:1/2; justify-content:flex-end; }
.cw-caps span+span { color:rgb(var(--ob-jade-rgb)); font-weight:var(--ob-weight-medium); white-space:nowrap; }
.cw-origin { grid-area:2/1; display:flex; align-items:center; gap:6px; min-width:0; }
.cw-origin>span { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.cw-origin button { flex:none; color:var(--ob-blue); min-height:25px; gap:5px; padding-inline:3px; margin-left:-3px; }
.cw-origin button.cw-update { color:var(--ob-warning); }
.cw-thought { grid-area:2/2; justify-self:end; display:flex; justify-content:flex-end; align-items:center; flex-wrap:wrap; gap:2px 0; }
.cw-thought span { margin-right:6px; }
.cw-thought button { min-height:25px; min-width:29px; padding-inline:7px; border-radius:0; border:1px solid var(--ob-border-strong); margin-left:-1px; }
.cw-thought button:first-of-type { border-radius:5px 0 0 5px; }
.cw-thought button:last-of-type { border-radius:0 5px 5px 0; }
.cw-thought button:only-of-type { border-radius:5px; }
.cw-thought button[aria-pressed=true] { font-weight:var(--ob-weight-title); color:var(--ob-text-strong); background:var(--ob-chat-selected); }
html.obd-win .cw-thought button[aria-pressed=true] { background:var(--cw-hot); box-shadow:inset 0 -2px var(--ob-blue); }
html.obd-mac .cw-thought button { min-height:23px; background:var(--ob-surface-soft); border-color:transparent; }
html.obd-mac .cw-thought button[aria-pressed=true] { background:var(--ob-floating-control); border-radius:5px; box-shadow:var(--ob-shadow-panel), inset 0 0 0 1px var(--ob-border-strong); }
.cw-prices { min-width:0; container:cw-costs / inline-size; }
.cw-prices table { width:100%; border-spacing:0; border-collapse:separate; }
.cw-prices :is(th,td) { padding:0 0 0 5px; white-space:nowrap; text-align:right; font-weight:var(--ob-weight-regular); line-height:21px; }
.cw-prices th { color:var(--ob-text-subtle); font-size:var(--ob-size-caption); }
.cw-prices th:first-child { width:29%; text-align:left; padding-left:0; }
.cw-prices thead th { line-height:var(--ob-line-caption); padding-bottom:3px; border-bottom:1px solid var(--ob-border); }
.cw-prices tbody tr:not(.tier) th { color:var(--ob-text-strong); }
.cw-prices .tier th:first-child { padding-left:5px; }
.cw-prices tbody tr:not(:first-child)>* { border-top:1px solid var(--ob-border-soft); }
.cw-use { position:relative; min-width:0; }
.cw-use::before { position:absolute; inset:0 auto 0 -13px; border-left:1px solid var(--ob-border); content:''; }
.cw-use dl { grid-template-columns:1fr 1.07fr 1.19fr; column-gap:5px; }
.cw-totals dd { font-size:var(--ob-size-body); line-height:var(--ob-line-body); font-weight:var(--ob-weight-title); margin-top:3px; }
.cw-use .cw-breakdown { margin-top:8px; row-gap:3px; }
.cw-breakdown>div { display:flex; flex-wrap:wrap; gap:0 4px; align-items:baseline; }
.cw-breakdown dd { font-weight:var(--ob-weight-regular); }
.cw-further { border-top:1px solid var(--ob-border); }
details { border-bottom:1px solid var(--ob-border); }
summary { display:flex; align-items:center; gap:6px; min-height:33px; cursor:pointer; font-weight:var(--ob-weight-medium); outline-offset:-2px; }
details[open] svg { transform:rotate(90deg); }
.cw-further dl>div { display:grid; grid-template-columns:minmax(86px,24%) minmax(0,1fr); gap:10px; padding:6px 0; border-top:1px solid var(--ob-border-soft); }
@container cw-properties (max-width:550px) {
  .cw-fields { grid-template-columns:minmax(0,1fr); row-gap:13px; padding-block:12px; }
  .cw-meta { row-gap:8px; grid-template-columns:minmax(0,1fr) fit-content(57%); }
  .cw-meta dl { display:grid; gap:6px; grid-column:1/-1; }
  .cw-meta dl>div { display:block; }
  .cw-origin { grid-column:1/-1; }
  .cw-caps { grid-area:3/1; justify-content:flex-start; }
  .cw-thought { grid-area:3/2; }
  .cw-selected { padding-block:7px; }
  .cw-identity { display:block; }
  .cw-identity strong { max-width:100%; }
  .cw-prices :is(th,td) { line-height:24px; }
  .cw-prices thead th { padding-block:4px; background:var(--ob-surface-raised); border-top:1px solid var(--ob-border); }
  .cw-prices :is(thead,tbody) th:first-child { padding-left:6px; }
  .cw-prices :is(th,td):last-child { padding-right:6px; }
  .cw-use { padding-top:11px; border-top:1px solid var(--ob-border); }
  .cw-use::before { display:none; }
}
@container cw-properties (max-width:370px) {
  .cw-selected .cw-promote { padding:0; min-width:var(--cw-control); }
  .cw-promote span { display:none; }
  .cw-caps { grid-column:1/-1; }
  .cw-thought { grid-column:1/-1; grid-row:4; justify-self:start; justify-content:flex-start; }
  .cw-prices :is(th,td) { padding-left:3px; }
}
@container cw-costs (max-width:550px) {
  .precise, .precise :is(thead,tbody) { display:block; }
  .precise thead th { display:none; }
  .precise thead th:first-child { display:block; width:100%; text-align:left; }
  .precise tbody tr { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:0 14px; padding-block:3px; border-top:1px solid var(--ob-border); }
  .cw-prices .precise tbody tr>* { padding:0; border:0; width:auto; white-space:normal; }
  .precise tbody th { grid-column:1/-1; }
  .precise td { display:flex; align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:0 3px; }
  .precise td::before { content:attr(data-rate); font-size:var(--ob-size-caption); color:var(--ob-text-subtle); }
}
</style>
