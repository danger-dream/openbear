<script setup>
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from "vue";
import {ChatLineRound, CollectionTag, DataAnalysis, EditPen, Hide, Lock, Money, MoreFilled, Search, Timer, Unlock} from "@element-plus/icons-vue";
import {useMessageVisibility} from './messageVisibility.js';
import {Files, ListChecks, StickyNote} from "@lucide/vue";
import {useWorkItems} from "./workItems.js";
const visibility = useMessageVisibility();
const workItems = useWorkItems();
const workItemsSummary = computed(() => workItems?.summary() || {done: 0, total: 0, attention: 0});
import {cachePct, conversationPathText, fmtTokens, shortText} from "./display.js";

const props = defineProps({
	conversationUuid: {type: String, default: ""},
	conversationPath: {type: String, default: ""},
	running: {type: Boolean, default: false},
	hiddenCount: {type: Number, default: 0},
	turns: {type: Array, default: () => []},
	activeTurnIndex: {type: Number, default: 0},
	autoScrollLocked: {type: Boolean, default: true},
	tokenParts: {type: Object, default: () => ({})},
	durationText: {type: String, default: "0s"},
	costText: {type: String, default: "$0.0000"},
	notesEnabled: {type: Boolean, default: false},
	notesCount: {type: Number, default: 0},
});
const emit = defineEmits(["open-hidden", "open-search", "open-memory", "open-work-items", "open-resources", "open-notes", "open-context", "toggle-scroll-lock", "scroll-to-turn"]);
const phone = ref(false);
const menuOpen = ref(false);
const navigationOpen = ref(false);
const navigationList = ref(null);
let media;
function closePanels() { menuOpen.value = false; navigationOpen.value = false; }
function updateMedia() { phone.value = Boolean(media?.matches); if (!phone.value) closePanels(); }
onMounted(() => { media = window.matchMedia("(max-width: 760px)"); updateMedia(); media.addEventListener("change", updateMedia); });
onBeforeUnmount(() => media?.removeEventListener("change", updateMedia));
watch(() => props.conversationUuid, closePanels);
async function chooseAction(action) {
	const conversationUuid = props.conversationUuid;
	menuOpen.value = false;
	await nextTick();
	if (conversationUuid !== props.conversationUuid || !phone.value) return;
	emit(action);
}
function openNavigation() { menuOpen.value = false; navigationOpen.value = true; }
function chooseTurn(index) { navigationOpen.value = false; emit("scroll-to-turn", index); }
function revealCurrentTurn() {
	const list = navigationList.value;
	const active = list?.querySelector("[aria-current='true']");
	if (active) list.scrollTop = Math.max(0, active.offsetTop - list.clientHeight / 2 + active.offsetHeight / 2);
}
function turnLabel(turn, index) { return shortText(visibility.userContent(turn), 80) || `第 ${index + 1} 轮对话`; }
</script>

<template>
	<div v-if="phone" class="mobile-conversation-tools">
		<button type="button" class="mobile-more-button" aria-label="搜索此会话" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="emit('open-search')"><Search/></button>
		<button v-if="props.notesEnabled" type="button" class="mobile-more-button" :aria-label="props.notesCount ? `打开便签，共 ${props.notesCount} 条` : '打开便签'" @click="emit('open-notes')"><StickyNote class="mobile-lucide" :stroke-width="1.7"/></button>
		<button type="button" class="mobile-more-button" :aria-label="workItemsSummary.attention ? `更多会话操作，${workItemsSummary.attention} 项任务等你定` : '更多会话操作'" aria-haspopup="dialog" :aria-expanded="menuOpen" @click="menuOpen = !menuOpen"><MoreFilled/><i v-if="workItemsSummary.attention" class="mobile-more-dot" aria-hidden="true"></i></button>
		<el-drawer v-model="menuOpen" direction="btt" size="auto" title="会话工具" class="mobile-conversation-menu mobile-viewport-sheet" append-to-body>
			<div class="mobile-sheet-grip" aria-hidden="true"></div>
			<section class="mobile-conversation-location" aria-label="会话信息">
				<div class="mobile-location-caption"><span>所在目录</span><span v-if="props.running" class="mobile-location-running">运行中</span></div>
				<p>{{ conversationPathText(props.conversationPath) }}</p>
			</section>
			<section class="mobile-conversation-summary" aria-label="会话统计">
				<div class="mobile-summary-caption">会话统计<span class="mobile-summary-total">{{ fmtTokens((props.tokenParts.input || 0) + (props.tokenParts.output || 0)) }} <small>Tokens</small></span></div>
				<dl class="mobile-summary-metrics">
					<div class="mobile-summary-token-group">
						<dt><DataAnalysis aria-hidden="true"/><span>总 Tokens</span></dt>
						<dd class="mobile-token-lines">
							<div class="mobile-token-row"><span class="mobile-token-label">输入</span><span class="mobile-token-value">{{ fmtTokens(props.tokenParts.input) }}</span></div>
							<div class="mobile-token-row"><span class="mobile-token-label">输出</span><span class="mobile-token-value">{{ fmtTokens(props.tokenParts.output) }}</span></div>
							<div class="mobile-token-row"><span class="mobile-token-label">缓存</span><span class="mobile-token-value">{{ fmtTokens(props.tokenParts.cache) }}（{{ cachePct(props.tokenParts.cache, props.tokenParts.input) }}）</span></div>
						</dd>
					</div>
					<div><dt><Timer aria-hidden="true"/><span>总耗时</span></dt><dd>{{ props.durationText }}</dd></div>
					<div><dt><Money aria-hidden="true"/><span>总花费</span></dt><dd>{{ props.costText }}</dd></div>
				</dl>
			</section>
			<div class="mobile-tool-actions">
				<button type="button" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="chooseAction('open-work-items')"><ListChecks class="mobile-lucide" :stroke-width="1.7"/><span>任务</span><small v-if="workItemsSummary.total" :class="{'mobile-attention': workItemsSummary.attention}">{{ workItemsSummary.attention ? `${workItemsSummary.attention} 项等你定` : `${workItemsSummary.done}/${workItemsSummary.total}` }}</small></button>
				<button v-if="props.conversationUuid && !props.conversationUuid.startsWith('local:')" type="button" @click="chooseAction('open-resources')"><Files class="mobile-lucide" :stroke-width="1.7"/><span>会话资源</span></button>
				<button v-if="props.notesEnabled" type="button" @click="chooseAction('open-notes')"><StickyNote class="mobile-lucide" :stroke-width="1.7"/><span>便签</span><small v-if="props.notesCount">{{ props.notesCount }}</small></button>
				<button type="button" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="chooseAction('open-hidden')"><Hide/><span>隐藏内容</span><small v-if="props.hiddenCount">{{ props.hiddenCount }}</small></button>
				<button type="button" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="chooseAction('open-memory')"><CollectionTag/><span>任务记忆</span></button>
				<button type="button" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="chooseAction('open-context')"><EditPen/><span>编辑上下文</span></button>
				<button type="button" :disabled="!props.turns.length" @click="openNavigation"><ChatLineRound/><span>对话导航</span><small v-if="props.turns.length">{{ props.activeTurnIndex + 1 }} / {{ props.turns.length }}</small></button>
				<div class="mobile-menu-divider"></div>
				<button type="button" :aria-pressed="props.autoScrollLocked" @click="chooseAction('toggle-scroll-lock')"><Lock v-if="props.autoScrollLocked"/><Unlock v-else/><span>跟随最新消息</span><small>{{ props.autoScrollLocked ? '开启' : '关闭' }}</small></button>
			</div>
		</el-drawer>
		<el-drawer v-model="navigationOpen" direction="btt" size="min(calc(var(--mobile-viewport-height, 100vh) * .6), 30rem)" title="对话导航" class="mobile-turn-navigation mobile-viewport-sheet" append-to-body @opened="revealCurrentTurn">
			<nav ref="navigationList" class="mobile-turn-list" aria-label="选择对话轮次">
				<button v-for="(turn, index) in props.turns" :key="turn.id || index" type="button" class="mobile-turn-row" :aria-current="props.activeTurnIndex === index ? 'true' : undefined" @click="chooseTurn(index)">
					<span class="mobile-turn-index">{{ index + 1 }}</span><span>{{ turnLabel(turn, index) }}</span>
				</button>
			</nav>
		</el-drawer>
	</div>
</template>

<style scoped>
.mobile-conversation-tools { display: flex; flex: 0 0 auto; }
.mobile-more-button { display: grid; place-items: center; width: 44px; height: 44px; padding: 0; appearance: none; border: 0; border-radius: 10px; background: transparent; color: var(--ob-chat-subtle); cursor: pointer; }
.mobile-more-button svg { width: 19px; height: 19px; }
.mobile-conversation-location { margin: 2px 3px 12px; padding: 0 10px; }
.mobile-location-caption { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--ob-chat-muted); font-size: 11px; line-height: 20px; }
.mobile-location-running { flex: none; color: var(--ob-success); }
.mobile-conversation-location p { margin: 4px 0 0; color: var(--ob-chat-text); font-size: 12px; line-height: 18px; white-space: normal; overflow-wrap: anywhere; }
.mobile-conversation-summary { margin: 2px 3px 10px; padding: 13px; border: 1px solid var(--ob-chat-line); border-radius: 12px; background: var(--ob-chat-bg); }
.mobile-summary-caption { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; color: var(--ob-chat-muted); font-size: 11px; font-weight: 400; line-height: 20px; }
.mobile-summary-total { color: var(--ob-chat-text); font-size: 17px; font-weight: 500; font-variant-numeric: tabular-nums; }
.mobile-summary-total small { color: var(--ob-chat-subtle); font-size: 10px; font-weight: 400; }
.mobile-sheet-grip { position: absolute; top: 8px; left: calc(50% - 15px); width: 30px; height: 3px; border-radius: 3px; background: var(--ob-chat-border); }
.mobile-summary-metrics { display: grid; gap: 7px; margin: 8px 0 0; }
.mobile-summary-metrics > div { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: baseline; gap: 10px; }
.mobile-summary-metrics dt { display: inline-flex; align-items: center; gap: 6px; color: var(--el-text-color-regular); font-size: 12px; line-height: 18px; white-space: nowrap; }
.mobile-summary-metrics dt svg { width: 13px; height: 13px; flex: none; color: var(--el-text-color-secondary); }
.mobile-summary-metrics dd { min-width: 0; margin: 0; color: var(--el-text-color-primary); font-size: 12px; font-weight: 600; line-height: 18px; font-variant-numeric: tabular-nums; text-align: right; overflow-wrap: anywhere; }
.mobile-summary-metrics > .mobile-summary-token-group { grid-template-columns: minmax(0, 1fr); gap: 5px; }
.mobile-token-lines { display: grid; gap: 4px; }
.mobile-token-row { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: baseline; gap: 10px; }
.mobile-token-label { color: var(--el-text-color-secondary); font-weight: 400; text-align: left; white-space: nowrap; }
.mobile-token-value { white-space: nowrap; }
.mobile-tool-actions { display: grid; gap: 2px; }
.mobile-tool-actions button { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 44px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: var(--el-text-color-primary); text-align: left; font-size: 13px; cursor: pointer; }
.mobile-tool-actions button:hover:not(:disabled) { background: var(--el-fill-color-light); }
.mobile-tool-actions button:disabled { opacity: .4; cursor: default; }
.mobile-tool-actions svg { width: 17px; height: 17px; flex: none; color: var(--el-text-color-secondary); }
.mobile-tool-actions small { margin-left: auto; color: var(--el-text-color-secondary); font-size: 11px; }
.mobile-tool-actions small.mobile-attention { color: var(--ob-orange); }
.mobile-more-button { position: relative; }
.mobile-more-dot { position: absolute; top: 10px; right: 9px; width: 7px; height: 7px; border: 2px solid var(--ob-chat-bg); border-radius: 50%; background: var(--ob-orange); box-sizing: content-box; }
.mobile-menu-divider { height: 1px; margin: 4px 10px; background: var(--el-border-color-lighter); }
.mobile-turn-list { position: relative; height: 100%; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.mobile-turn-row { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 12px; align-items: center; width: 100%; min-height: 48px; padding: 10px; border: 0; border-radius: 10px; background: transparent; color: var(--el-text-color-primary); text-align: left; font-size: 13px; line-height: 1.5; }
.mobile-turn-row > span:last-child { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.mobile-turn-index { font-size: 11px; color: var(--el-text-color-secondary); }
.mobile-turn-row[aria-current='true'] { background: var(--ob-chat-selected); }
.mobile-turn-row[aria-current='true'] .mobile-turn-index { color: var(--ob-chat-text); }
button:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
</style>

<style>
.mobile-conversation-menu.el-drawer { left: 8px; right: 8px; bottom: 8px; width: auto; border: 1px solid var(--ob-chat-border); border-radius: 20px; max-height: calc(var(--mobile-viewport-height, 100dvh) - 40px - env(safe-area-inset-top, 0px)); background: var(--ob-chat-panel); color: var(--ob-chat-text); }
.mobile-conversation-menu .el-drawer__header { flex: none; margin: 0; padding: 14px 17px 4px; color: var(--ob-chat-text); }
.mobile-conversation-menu .el-drawer__title { font-size: 14px; font-weight: 500; }
.mobile-conversation-menu .el-drawer__close-btn { width: 44px; height: 44px; padding: 0; color: var(--ob-chat-subtle); }
.mobile-conversation-menu .el-drawer__body { min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 12px max(12px, env(safe-area-inset-bottom, 0px)); }
.mobile-turn-navigation.el-drawer { border-radius: 18px 18px 0 0; }
.mobile-turn-navigation .el-drawer__header { margin: 0; padding: 8px 16px; align-items: center; }
.mobile-turn-navigation .el-drawer__title { font-size: 14px; font-weight: 600; }
.mobile-turn-navigation .el-drawer__close-btn { width: 44px; height: 44px; padding: 0; }
.mobile-turn-navigation .el-drawer__body { overflow: hidden; padding: 0 12px max(12px, env(safe-area-inset-bottom, 0px)); }
</style>
