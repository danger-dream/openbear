<script setup>
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from "vue";
import {Bookmark as CollectionTag, ChartColumn as DataAnalysis, Ellipsis as MoreFilled, EyeOff as Hide, Lock, LockOpen as Unlock, MessageSquareText as ChatLineRound, Search, SquarePen as EditPen} from "@lucide/vue";
import {useMessageVisibility} from './messageVisibility.js';
import {Files, LayoutGrid, ListChecks, ListOrdered, StickyNote} from "@lucide/vue";
import {useWorkItems} from "./workItems.js";
const visibility = useMessageVisibility();
const workItems = useWorkItems();
const workItemsSummary = computed(() => workItems?.summary() || {done: 0, total: 0, attention: 0});
import ConversationSheet from "./ConversationSheet.vue";
import {conversationPathText, shortText} from "./display.js";

const props = defineProps({
	appCount: {type: Number, default: 0},
	conversationUuid: {type: String, default: ""},
	conversationPath: {type: String, default: ""},
	running: {type: Boolean, default: false},
	hiddenCount: {type: Number, default: 0},
	turns: {type: Array, default: () => []},
	activeTurnIndex: {type: Number, default: 0},
	autoScrollLocked: {type: Boolean, default: true},
	tokensText: {type: String, default: ""},
	notesEnabled: {type: Boolean, default: false},
	notesCount: {type: Number, default: 0},
});
const emit = defineEmits(["open-usage", "open-apps", "open-hidden", "open-search", "open-memory", "open-work-items", "open-resources", "open-notes", "open-context", "toggle-scroll-lock", "scroll-to-turn"]);
const phone = ref(false);
const menuOpen = ref(false);
const navigationOpen = ref(false);
const navigationList = ref(null);
let media;
let pendingApps = false;
function closePanels() { pendingApps = false; menuOpen.value = false; navigationOpen.value = false; }
function menuClosed() {
	if (pendingApps && props.appCount && phone.value && !menuOpen.value) emit('open-apps');
	pendingApps = false;
}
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
	<div v-if="phone" class="mobile-conversation-tools" :class="{'has-navigation': props.turns.length > 1}">
		<button v-if="props.turns.length > 1" type="button" class="mobile-more-button" aria-label="对话导航" aria-haspopup="dialog" :aria-expanded="navigationOpen" @click="openNavigation"><ListOrdered :stroke-width="1.65"/></button>
		<button v-if="props.conversationUuid && !props.conversationUuid.startsWith('local:')" type="button" class="mobile-more-button mobile-task-button" aria-haspopup="dialog" :class="{attention: workItemsSummary.attention}" :aria-label="workItemsSummary.attention ? `任务，${workItemsSummary.attention} 项等你定` : '任务'" @click="emit('open-work-items')"><ListChecks :stroke-width="1.65"/><i v-if="workItemsSummary.attention" class="mobile-more-dot" aria-hidden="true"></i></button>
		<button type="button" class="mobile-more-button" aria-label="搜索此会话" aria-haspopup="dialog" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="emit('open-search')"><Search/></button>
		<button v-if="props.notesEnabled" type="button" class="mobile-more-button mobile-notes-button" aria-haspopup="dialog" :aria-label="props.notesCount ? `打开便签，共 ${props.notesCount} 条` : '打开便签'" @click="emit('open-notes')"><StickyNote class="mobile-lucide" :stroke-width="1.7"/></button>
		<button type="button" class="mobile-more-button" :aria-label="workItemsSummary.attention ? `更多会话操作，${workItemsSummary.attention} 项任务等你定` : '更多会话操作'" aria-haspopup="dialog" :aria-expanded="menuOpen" @click="menuOpen = !menuOpen"><MoreFilled/><i v-if="workItemsSummary.attention" class="mobile-more-dot menu-attention" aria-hidden="true"></i></button>
		<ConversationSheet v-model="menuOpen" title="会话工具" panel-class="mobile-conversation-menu" @closed="menuClosed">
			<section class="mobile-conversation-location" aria-label="会话信息">
				<div class="mobile-location-caption"><span>所在目录</span><span v-if="props.running" class="mobile-location-running">运行中</span></div>
				<p>{{ conversationPathText(props.conversationPath) }}</p>
			</section>
			<div class="mobile-tool-actions">
				<button type="button" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="chooseAction('open-work-items')"><ListChecks class="mobile-lucide" :stroke-width="1.7"/><span>任务</span><small v-if="workItemsSummary.total" :class="{'mobile-attention': workItemsSummary.attention}">{{ workItemsSummary.attention ? `${workItemsSummary.attention} 项等你定` : `${workItemsSummary.done}/${workItemsSummary.total}` }}</small></button>
				<button type="button" aria-haspopup="dialog" @click="chooseAction('open-usage')"><DataAnalysis/><span>会话累计用量</span><small>{{ props.tokensText }} Tokens</small></button>
				<button v-if="props.appCount" type="button" @click="pendingApps = true; menuOpen = false"><LayoutGrid class="mobile-lucide" :stroke-width="1.7"/><span>固定的应用</span><small>{{ props.appCount }}</small></button>
				<button v-if="props.conversationUuid && !props.conversationUuid.startsWith('local:')" type="button" @click="chooseAction('open-resources')"><Files class="mobile-lucide" :stroke-width="1.7"/><span>会话资源</span></button>
				<button v-if="props.notesEnabled" type="button" @click="chooseAction('open-notes')"><StickyNote class="mobile-lucide" :stroke-width="1.7"/><span>便签</span><small v-if="props.notesCount">{{ props.notesCount }}</small></button>
				<button type="button" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="chooseAction('open-hidden')"><Hide/><span>隐藏内容</span><small v-if="props.hiddenCount">{{ props.hiddenCount }}</small></button>
				<button type="button" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="chooseAction('open-memory')"><CollectionTag/><span>任务记忆</span></button>
				<button type="button" :disabled="!props.conversationUuid || props.conversationUuid.startsWith('local:')" @click="chooseAction('open-context')"><EditPen/><span>编辑上下文</span></button>
				<button type="button" :disabled="!props.turns.length" @click="openNavigation"><ChatLineRound/><span>对话导航</span><small v-if="props.turns.length">{{ props.activeTurnIndex + 1 }} / {{ props.turns.length }}</small></button>
				<div class="mobile-menu-divider"></div>
				<button type="button" :aria-pressed="props.autoScrollLocked" @click="chooseAction('toggle-scroll-lock')"><Lock v-if="props.autoScrollLocked"/><Unlock v-else/><span>跟随最新消息</span><small>{{ props.autoScrollLocked ? '开启' : '关闭' }}</small></button>
			</div>
		</ConversationSheet>
		<ConversationSheet v-model="navigationOpen" title="对话导航" panel-class="mobile-turn-navigation" @opened="revealCurrentTurn">
			<nav ref="navigationList" class="mobile-turn-list" aria-label="选择对话轮次">
				<button v-for="(turn, index) in props.turns" :key="turn.id || index" type="button" class="mobile-turn-row" :aria-current="props.activeTurnIndex === index ? 'true' : undefined" @click="chooseTurn(index)">
					<span class="mobile-turn-index">{{ index + 1 }}</span><span>{{ turnLabel(turn, index) }}</span>
				</button>
			</nav>
		</ConversationSheet>
	</div>
</template>

<style scoped>
.mobile-conversation-tools { display: flex; flex: 0 0 auto; }
.mobile-more-button { display: grid; place-items: center; width: 44px; height: 44px; padding: 0; appearance: none; border: 0; border-radius: 10px; background: transparent; color: var(--ob-text-subtle); cursor: pointer; }
.mobile-more-button:active:not(:disabled) { background: var(--ob-hover); }
.mobile-more-button:disabled { opacity: .45; }
.mobile-more-button svg { width: var(--ob-icon-touch); height: var(--ob-icon-touch); stroke-width: var(--ob-icon-stroke); }
/* Keep the same actions in More, with its attention dot when the task shortcut folds. */
.menu-attention { display: none; }
@media (max-width: 460px) {
	.has-navigation .mobile-task-button:not(.attention) { display: none; }
	.has-navigation .mobile-notes-button { display: none; }
}
@media (max-width: 365px) {
	.mobile-task-button, .has-navigation .mobile-task-button.attention { display: none; }
	.menu-attention { display: block; }
}
.mobile-conversation-location { display: flex; align-items: baseline; gap: 10px; margin: 0 3px 6px; padding: 0 10px 8px; border-bottom: 1px solid var(--ob-chat-line); }
.mobile-location-caption { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--ob-chat-muted); font-size: var(--ob-size-caption); line-height: 20px; }
.mobile-location-running { flex: none; color: var(--ob-success); }
.mobile-conversation-location p { min-width: 0; margin: 0; color: var(--ob-chat-text); font-size: 12px; line-height: 18px; white-space: normal; overflow-wrap: anywhere; }
.mobile-tool-actions { display: grid; gap: 2px; }
.mobile-tool-actions button { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 44px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: var(--el-text-color-primary); text-align: left; font-size: 14px; cursor: pointer; }
.mobile-tool-actions button:hover:not(:disabled) { background: var(--el-fill-color-light); }
.mobile-tool-actions button:disabled { opacity: .4; cursor: default; }
.mobile-tool-actions svg { width: var(--ob-icon-toolbar); height: var(--ob-icon-toolbar); stroke-width: var(--ob-icon-stroke); flex: none; color: var(--el-text-color-secondary); }
.mobile-tool-actions small { margin-left: auto; color: var(--el-text-color-secondary); font-size: var(--ob-size-caption); }
.mobile-tool-actions small.mobile-attention { color: var(--ob-orange); }
.mobile-more-button { position: relative; }
.mobile-more-dot { position: absolute; top: 10px; right: 9px; width: 7px; height: 7px; border: 2px solid var(--ob-chat-bg); border-radius: 50%; background: var(--ob-orange); box-sizing: content-box; }
.mobile-menu-divider { height: 1px; margin: 4px 10px; background: var(--el-border-color-lighter); }
.mobile-turn-list { position: relative; max-height: min(calc(var(--mobile-viewport-height, 100dvh) * .62), calc(var(--mobile-viewport-height, 100dvh) - 132px - env(safe-area-inset-bottom, 0px)), 30rem); min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.mobile-turn-row { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 12px; align-items: center; width: 100%; min-height: 48px; padding: 10px; border: 0; border-radius: 10px; background: transparent; color: var(--el-text-color-primary); text-align: left; font-size: 13px; line-height: 1.5; }
.mobile-turn-row > span:last-child { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.mobile-turn-index { font-size: var(--ob-size-caption); color: var(--el-text-color-secondary); }
.mobile-turn-row[aria-current='true'] { background: var(--ob-chat-selected); }
.mobile-turn-row[aria-current='true'] .mobile-turn-index { color: var(--ob-chat-text); }
button:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
</style>
