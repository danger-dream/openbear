<script setup>
import {computed, ref, watch} from 'vue';
import {autoUpdate, computePosition, offset, shift, size} from '@floating-ui/dom';
import {ArrowDown, ArrowUp, ChevronUp, Clock3, FoldVertical, Layers, X} from '@lucide/vue';
import {ElMessage} from 'element-plus';
import {copyTextToClipboard} from '../../utils/clipboard.js';
import {userStorage} from '../../sessionBoundary.js';
import {fmtTokens, fmtUsageCost, fmtUsageDuration} from './display.js';

const props = defineProps({
	conversationUuid: String, parts: Object, compactions: Number, empty: Boolean,
	tokens: String, tokensDetail: String, cache: String, duration: String, cost: String,
	durationMs: Number, costUsd: Number,
});
const storageKey = 'openbear.console.usageFields.v1';
const defaults = ['total', 'cache', 'duration', 'cost'];
const fields = [
	{key:'total', name:'总用量', icon:Layers, group:0},
	{key:'input', name:'输入', icon:ArrowUp, group:0},
	{key:'output', name:'输出', icon:ArrowDown, group:0},
	{key:'cache', name:'缓存命中率', label:'缓存', group:1},
	{key:'compress', name:'压缩次数', label:'压缩', icon:FoldVertical, group:1},
	{key:'duration', name:'耗时', icon:Clock3, group:2},
	{key:'cost', name:'费用', group:2},
];
function readFields() {
	try {
		const saved = JSON.parse(userStorage(window.localStorage).getItem(storageKey));
		if (Array.isArray(saved)) {
			const keys = fields.filter(field => saved.includes(field.key)).map(field => field.key);
			if (keys.length || !saved.length) return keys;
		}
	} catch { /* Storage may be unavailable. */ }
	return [...defaults];
}
const selected = ref(readFields());
const visible = computed(() => fields.filter(field => selected.value.includes(field.key)));
const all = computed(() => visible.value.length === fields.length);
const unsaved = ref(false);
watch(selected, keys => {
	try {
		userStorage(window.localStorage).setItem(storageKey, JSON.stringify(keys));
		unsaved.value = false;
	} catch { unsaved.value = true; }
});
const values = computed(() => ({
	total: props.tokens, input: fmtTokens(props.parts.input), output: fmtTokens(props.parts.output),
	cache: props.cache, compress: `${props.compactions} 次`, duration: props.duration, cost: props.cost,
}));
const cacheFill = computed(() => props.parts.input ? Math.min(100, 100 * props.parts.cache / props.parts.input) : 0);
const exact = n => Number(n || 0).toLocaleString('en-US');
const exactTotal = computed(() => exact(props.parts.input + props.parts.output));
async function copyDetails() {
	try {
		await copyTextToClipboard([
			`总 Tokens：${exactTotal.value}`, `完整输入：${exact(props.parts.input)}`, `输出：${exact(props.parts.output)}`,
			`读取缓存：${exact(props.parts.cache)}`, `缓存命中率：${props.cache}`, `上下文压缩：${values.value.compress}`,
			`总耗时：${fmtUsageDuration(props.durationMs)}`, `累计费用：${fmtUsageCost(props.costUsd, true)}`,
		].join('\n'));
		ElMessage.success('用量明细已复制');
	} catch { ElMessage.error('复制失败，请选中明细手动复制'); }
}
const tips = computed(() => ({
	total: props.tokensDetail, input: `完整输入 ${exact(props.parts.input)} Tokens，已含读缓存与写缓存`,
	output: `输出 ${exact(props.parts.output)} Tokens`, cache: `读取缓存 ${exact(props.parts.cache)} Tokens · 缓存命中率 ${props.cache}`,
	compress: `当前会话已压缩 ${values.value.compress}`, duration: `总耗时 ${fmtUsageDuration(props.durationMs)}`,
	cost: `总花费 ${fmtUsageCost(props.costUsd, true)}`,
}));
const summary = computed(() => visible.value.map(field => `${field.name} ${values.value[field.key]}`).join('；'));

const trigger = ref(null), panel = ref(null), tab = ref('');
function close(restore = false) {
	tab.value = '';
	if (restore) trigger.value?.focus({preventScroll:true});
}
function outside(event) {
	if (!trigger.value?.contains(event.target) && !panel.value?.contains(event.target)) close();
}
watch(() => props.conversationUuid, () => close());
watch(panel, (element, _, cleanup) => {
	if (!element || !trigger.value) return;
	const anchor = trigger.value;
	// Never flip below the footer. Keep the desktop title bar outside the scroll area.
	const stop = autoUpdate(anchor, element, async () => {
		const {x, y} = await computePosition(anchor, element, {
			strategy:'fixed', placement:'top', middleware:[offset(7), shift({padding:12}), size({
				padding:{top:64}, apply({availableHeight}) {
					element.style.maxHeight = `${Math.max(0, Math.floor(availableHeight))}px`;
				},
			})],
		});
		if (panel.value !== element) return;
		const first = !element.style.visibility;
		Object.assign(element.style, {left:`${x}px`, top:`${y}px`, visibility:'visible'});
		if (first) element.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
	});
	document.addEventListener('pointerdown', outside, true);
	document.addEventListener('focusin', outside);
	cleanup(() => {
		stop();
		document.removeEventListener('pointerdown', outside, true);
		document.removeEventListener('focusin', outside);
	});
}, {flush:'post'});
</script>

<template>
	<div class="desktop-usage">
		<button ref="trigger" type="button" class="composer-totals" aria-haspopup="dialog" :aria-expanded="!!tab"
		        :aria-label="`查看会话累计用量${summary ? '：' + summary : ''}`" @click="tab = tab ? '' : 'details'" @keydown.esc.stop="close()">
			<span v-if="!visible.length">会话用量</span>
			<span v-else-if="props.empty">暂无用量统计</span>
			<template v-else>
				<span v-for="(field, i) in visible" :key="field.key" :data-usage="field.key" :title="tips[field.key]"
				      :class="{'group-start': i && field.group !== visible[i - 1].group}">
					<component v-if="field.icon" :is="field.icon" aria-hidden="true"/>
					<svg v-else-if="field.key === 'cache'" class="cache-ring" viewBox="0 0 16 16" aria-hidden="true">
						<circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="6" pathLength="100" :stroke-dasharray="`${cacheFill} 100`"/>
					</svg>
					<span v-if="field.label">{{ field.label }}</span>
					<b>{{ values[field.key] }}<span v-if="field.key === 'total'" class="unit"> Tokens</span></b>
				</span>
			</template>
			<ChevronUp class="caret" aria-hidden="true"/>
		</button>
	</div>
	<Teleport to="body">
		<section v-if="tab" ref="panel" class="usage-popover" role="dialog" aria-label="会话累计用量" @keydown.esc.stop.prevent="close(true)">
			<header>
				<button type="button" :aria-pressed="tab === 'details'" @click="tab = 'details'">用量明细</button>
				<button type="button" :aria-pressed="tab === 'settings'" @click="tab = 'settings'">自定义显示</button>
				<button type="button" class="close" aria-label="关闭用量面板" @click="close(true)"><X :size="16"/></button>
			</header>
			<div v-if="tab === 'details'" class="usage-details">
				<div class="tokens">
					<div class="total" :title="tips.total" :aria-label="tips.total"><strong>{{ exactTotal }}</strong> Tokens</div>
					<div class="parts"><span :title="tips.input">输入 <b>{{ exact(props.parts.input) }}</b></span><span :title="tips.output">输出 <b>{{ exact(props.parts.output) }}</b></span></div>
					<div class="track"><div :style="{width:`${cacheFill}%`}"/></div>
					<div class="parts" :title="tips.cache">缓存命中率 <b class="rate">{{ props.cache }}</b></div>
				</div>
				<dl>
					<div :title="tips.cost"><dt>累计费用</dt><dd>{{ fmtUsageCost(props.costUsd, true) }}</dd></div>
					<div :title="tips.duration"><dt>总耗时</dt><dd>{{ fmtUsageDuration(props.durationMs) }}</dd></div>
					<div><dt>上下文压缩</dt><dd>{{ values.compress }}</dd></div>
				</dl>
				<div class="usage-note"><span>完整输入已含读写缓存，其中读取缓存 {{ exact(props.parts.cache) }} Tokens。</span>
					<button type="button" @click="copyDetails">复制明细</button></div>
			</div>
			<div v-else class="usage-settings">
				<div class="choices">
					<label v-for="field in fields" :key="field.key">
						<input v-model="selected" type="checkbox" :value="field.key" :aria-label="field.name"/>
						{{ field.name }}<small>{{ values[field.key] }}</small>
					</label>
					<label><input type="checkbox" :checked="all" :indeterminate="!all && visible.length > 0" @change="selected = $event.target.checked ? fields.map(field => field.key) : []"/>全部显示</label>
				</div>
				<div class="settings-foot">
					<span role="status">{{ unsaved ? '无法保存，仅本次有效' : visible.length ? `常显 ${visible.length} / ${fields.length} 项` : '仅保留用量入口' }}</span>
					<button type="button" @click="selected = [...defaults]">恢复默认</button>
				</div>
			</div>
		</section>
	</Teleport>
</template>

<style scoped>
.desktop-usage {
	flex: 1 1 0;
	min-width: 0;
	display: flex;
	justify-content: center;
	container: usage / inline-size;
}
.composer-totals {
	display: flex;
	justify-content: center;
	align-items: center;
	flex-wrap: wrap;
	gap: 0 14px;
	max-width: 100%;
	min-height: 28px;
	padding: 0 9px;
	border-radius: 8px;
	line-height: var(--ob-line-control);
	cursor: pointer;
}
.composer-totals:is(:hover, [aria-expanded=true]), .usage-popover button:hover, .choices label:hover { background: var(--ob-hover); }
.composer-totals:focus-visible, .usage-popover :is(button, input):focus-visible { outline: 2px solid var(--ob-focus); outline-offset: 1px; }
.composer-totals [data-usage] { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.composer-totals svg { flex: none; width: 14px; height: 14px; stroke-width: var(--ob-icon-stroke); }
.composer-totals .caret { width: 13px; margin-left: -6px; transition: transform var(--ob-feedback); }
.composer-totals[aria-expanded=true] .caret { transform: rotate(180deg); }
.group-start::before { content: ''; height: 11px; width: 1px; background: var(--ob-border-strong); margin-right: 9px; }
b, dd { font-weight: var(--ob-weight-medium); color: var(--ob-chat-text); }
.unit { color: var(--ob-chat-subtle); font-weight: var(--ob-weight-regular); }
[data-usage=cost] b { font-weight: var(--ob-weight-title); }
.cache-ring { fill: none; stroke: var(--ob-border-strong); transform: rotate(-90deg); }
.cache-ring circle + circle { stroke: rgb(var(--ob-jade-rgb)); }
@container usage (max-width: 685px) {
	.composer-totals { column-gap: 9px; padding-inline: 4px; }
	.group-start::before { margin-right: 4px; }
	.unit { display: none; }
}
@container usage (max-width: 580px) {
	.composer-totals { min-height: 44px; column-gap: 9px; align-content: center; }
	.group-start::before { display: none; }
	.composer-totals [data-usage] { gap: 3px; }
	.composer-totals:has([data-usage]:nth-child(5)) { max-width: min(100%, 355px); }
}
@container usage (max-width: 365px) {
	.composer-totals { column-gap: 7px; padding: 0; }
	.composer-totals .cache-ring { display: none; }
}
@container usage (max-width: 295px) {
	.composer-totals { min-height: 60px; }
}
.usage-popover {
	position: fixed;
	z-index: 2100;
	visibility: hidden;
	inset: 0 auto auto 0;
	display: flex;
	flex-direction: column;
	width: min(456px, 100vw - 24px);
	border-radius: 15px;
	border: 1px solid var(--ob-border);
	background: var(--ob-surface-raised);
	box-shadow: var(--ob-shadow-popover);
	color: var(--ob-text);
	font-size: var(--ob-size-control);
	line-height: var(--ob-line-control);
	font-variant-numeric: tabular-nums;
	overflow: hidden;
	-webkit-app-region: no-drag;
}
.usage-popover header { display: flex; align-items: center; gap: 5px; padding: 5px 8px 4px 13px; border-bottom: 1px solid var(--ob-border); }
.usage-popover button { min-height: 30px; padding-inline: 9px; border-radius: 7px; color: var(--ob-text-subtle); cursor: pointer; }
.usage-popover button[aria-pressed=true] { background: var(--ob-surface-soft); color: var(--ob-text); font-weight: var(--ob-weight-title); }
.usage-popover .close { display: grid; place-items: center; margin-left: auto; width: 34px; height: 34px; }
.usage-details, .usage-settings { overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.usage-details {
	display: grid;
	grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
	user-select: text;
	overflow-wrap: anywhere;
	gap: 12px 20px;
	align-items: center;
	padding: 14px 20px 12px;
	color: var(--ob-text-subtle);
	font-size: var(--ob-size-caption);
}
.total strong { font-size: 23px; line-height: 1.25; letter-spacing: -.4px; font-weight: var(--ob-weight-title); color: var(--ob-text-strong); }
.parts, dl > div, .settings-foot { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.parts { margin-top: 4px; flex-wrap: wrap; }
.track { height: 4px; margin-top: 12px; background: var(--ob-border-strong); border-radius: 3px; }
.track div { height: 100%; background: rgb(var(--ob-jade-rgb)); border-radius: inherit; }
.rate, .settings-foot button { color: rgb(var(--ob-jade-rgb)); }
dl { display: grid; gap: 12px; padding-left: 18px; border-left: 1px solid var(--ob-border); }
dd { font-size: var(--ob-size-control); overflow-wrap: anywhere; }
dt { flex: none; }
.usage-note button { flex: none; color: var(--ob-blue); }
.usage-note { display: flex; align-items: center; gap: 8px; grid-column: 1/-1; border-top: 1px solid var(--ob-border); padding-top: 9px; }
.usage-settings { padding: 7px 10px 5px; }
.choices { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 12px; }
.choices label { display: flex; align-items: center; gap: 8px; min-height: 34px; padding: 4px 9px; border-radius: 8px; cursor: pointer; white-space: nowrap; }
.choices input { width: 16px; height: 16px; accent-color: rgb(var(--ob-jade-rgb)); cursor: pointer; flex: none; }
.choices small { font-size: var(--ob-size-caption); color: var(--ob-text-subtle); margin-left: auto; overflow: hidden; text-overflow: ellipsis; }
.settings-foot { margin-top: 5px; padding: 4px 0 0 9px; border-top: 1px solid var(--ob-border); color: var(--ob-text-subtle); font-size: var(--ob-size-caption); }
@media (max-width: 480px) {
	.usage-details { grid-template-columns: 1fr; }
	dl { border: 0; padding-left: 0; gap: 6px; }
	.choices small { display: none; }
}
@media (prefers-reduced-motion: reduce) {
	.composer-totals .caret { transition: none; }
}
</style>
