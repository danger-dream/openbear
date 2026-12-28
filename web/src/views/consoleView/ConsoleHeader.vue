<script setup>
import {computed, nextTick, ref, watch} from "vue";
import {ChevronDown, Pin} from "@lucide/vue";
import {useAdminPhone} from "../../adminViewport.js";
import ConversationSheet from "./ConversationSheet.vue";
import ConversationTitleMenu from "./ConversationTitleMenu.vue";
import AnimatedConversationTitle from "../../components/AnimatedConversationTitle.vue";
import {conversationPathText, fmtElapsedClockMs} from "./display.js";
import {vElapsed} from "./elapsedDirective.js";

const props = defineProps({
	title: {type: String, default: ""},
	titleIdentity: {type: String, default: ""},
	titleMenu: {type: Object, default: null},
	conversationPath: {type: String, default: ""},
	running: {type: Boolean, default: false},
	runStartedAt: {type: Number, default: 0},
	status: {type: String, default: "就绪"},
});
const emit = defineEmits(["open-usage"]);
const pathText = computed(() => conversationPathText(props.conversationPath));
const runStatusText = computed(() => props.status && props.status !== "就绪" ? props.status : "运行中");
const phone = useAdminPhone();
const titleTrigger = ref(null), titleOpen = ref(false), desktopMenu = ref(null);
const menuAvailable = computed(() => Boolean(props.titleIdentity && props.titleMenu));
watch([phone, () => props.titleIdentity], () => { titleOpen.value = false; });
watch(titleOpen, async (open, _, onCleanup) => {
	if (!open) return;
	let cancelled = false;
	onCleanup(() => { cancelled = true; });
	const ready = await props.titleMenu?.prepare(props.titleIdentity);
	await nextTick();
	if (cancelled || !titleOpen.value) return;
	if (!ready) closeTitleMenu();
	else desktopMenu.value?.focusFirst();
});
function closeTitleMenu() {
	titleOpen.value = false;
	if (!phone.value) titleTrigger.value?.focus({preventScroll: true});
}
async function chooseTitleAction(action) {
	const uuid = props.titleIdentity;
	closeTitleMenu();
	await nextTick();
	if (uuid === props.titleIdentity) props.titleMenu?.run(action, uuid, props.running);
}
</script>

<template>
	<header class="console-header">
		<div class="header-mobile-navigation"><slot name="mobile-navigation"/></div>
		<div class="header-identity min-w-0 flex flex-1 items-center gap-3 overflow-hidden">
			<div class="header-title-stack min-w-0 flex-1 overflow-hidden leading-tight">
				<div class="header-subtitle truncate" :title="pathText" :aria-label="`所在目录 ${pathText}`">{{ pathText.replace(/^\//, '') }}</div>
				<svg class="header-separator" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
				<div class="header-title-row flex min-w-0 items-center gap-2">
					<h1 class="header-title block max-w-full truncate" :title="props.title">
						<button ref="titleTrigger" type="button" class="header-title-trigger" :disabled="!menuAvailable"
						        :aria-label="`${props.title}，会话操作`" aria-haspopup="dialog" :aria-expanded="titleOpen"
						        @click="phone && (titleOpen = true)" @keydown.esc.stop="closeTitleMenu">
							<Pin v-if="props.titleMenu?.row?.pinned" :size="14" aria-hidden="true"/>
							<AnimatedConversationTitle :text="props.title" :identity="props.titleIdentity" />
							<ChevronDown v-if="menuAvailable" :size="14" aria-hidden="true"/>
						</button>
					</h1>
				</div>
				<Transition name="header-mobile-run">
					<div v-if="props.running" class="header-mobile-run">
						<i aria-hidden="true"></i>
						<span class="header-mobile-run-clock" title="本次运行耗时" v-elapsed="{ startAt: props.runStartedAt, active: props.running, format: 'hours-clock', fallback: '00:00' }">00:00</span>
						<span class="header-mobile-run-sep" aria-hidden="true">·</span>
						<span class="header-mobile-run-status" role="status">{{ runStatusText }}</span>
					</div>
				</Transition>
			</div>
		</div>
		<ConversationSheet v-if="phone" v-model="titleOpen" :title="props.title" panel-class="conversation-title-sheet">
			<ConversationTitleMenu :menu="props.titleMenu" :running="props.running" @choose="chooseTitleAction"/>
		</ConversationSheet>
		<el-popover v-else-if="titleTrigger" v-model:visible="titleOpen" virtual-triggering :virtual-ref="titleTrigger"
		            role="dialog" trigger="click" :trigger-keys="[]" placement="bottom-start" :show-arrow="false" :offset="4"
		            :hide-after="0" :width="218" :persistent="false" popper-class="conversation-title-popover">
			<ConversationTitleMenu ref="desktopMenu" :menu="props.titleMenu" :running="props.running" @choose="chooseTitleAction"
			                       @keydown.esc.stop="closeTitleMenu"/>
		</el-popover>
		<el-tooltip :content="`${props.status} · 查看会话累计用量`" placement="bottom" :show-after="260" :enterable="false">
			<button type="button" class="header-metrics" aria-haspopup="dialog" :aria-label="`运行状态：${props.status}，查看会话累计用量`" @click="emit('open-usage')">
				<span class="header-status" :class="{'is-running': props.running, 'is-ready': ['就绪', '已连接'].includes(props.status)}" role="status">
					<i aria-hidden="true"></i><span>{{ props.running ? '运行中' : props.status }}</span>
				</span>
				<span v-if="props.running" class="header-run-clock" v-elapsed="{ startAt: props.runStartedAt, active: props.running, format: 'clock', fallback: '00:00' }">
					{{ props.runStartedAt ? fmtElapsedClockMs(Date.now() - props.runStartedAt) : '00:00' }}
				</span>
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
			</button>
		</el-tooltip>
		<slot name="conversation-actions"/>
		<div class="header-mobile-actions"><slot name="mobile-actions"/></div>
	</header>
</template>

<style scoped>
.header-mobile-actions,
.header-mobile-run { display: none; }
.header-mobile-navigation { display: flex; flex: none; align-items: center; }
.header-mobile-navigation:empty { display: none; }
.console-header {
	position: relative;
	z-index: 26;
	isolation: isolate;
	display: flex;
	min-height: 56px;
	flex-shrink: 0;
	align-items: center;
	gap: 12px;
	padding: 0 20px;
	color: var(--ob-chat-text);
}
.console-header::before {
	content: '';
	position: absolute;
	inset: 0 0 -12px;
	z-index: -1;
	pointer-events: none;
	background: var(--ob-chat-bg);
	-webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 22px), transparent);
	mask-image: linear-gradient(to bottom, #000 calc(100% - 22px), transparent);
}
@supports (backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)) {
	@media not (prefers-reduced-transparency: reduce) {
		.console-header::before {
			background: linear-gradient(to bottom, rgb(var(--ob-bg-rgb) / .82), rgb(var(--ob-bg-rgb) / .72) calc(100% - 30px), rgb(var(--ob-bg-rgb) / .32));
			-webkit-backdrop-filter: blur(6px);
			backdrop-filter: blur(6px);
		}
	}
}
.header-title-stack { display: flex; align-items: center; gap: 8px; }
.header-title-row { overflow: hidden; }
.header-subtitle { flex: none; max-width: 40%; color: var(--ob-text-subtle); font-size: 14px; line-height: 22px; }
.header-separator, .header-metrics svg { flex: none; width: 14px; height: 14px; stroke: currentColor; stroke-width: 1.6; fill: none; stroke-linecap: round; stroke-linejoin: round; color: var(--ob-text-muted); }
.header-title { margin: 0; font-size: var(--ob-size-nav); font-weight: var(--ob-weight-title); line-height: var(--ob-line-body); }
.header-title-trigger {
	display: flex; align-items: center; gap: 5px; min-width: 0; max-width: 100%; min-height: 32px;
	padding: 0 8px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit;
	cursor: pointer; text-align: left; touch-action: manipulation;
}
.header-title-trigger svg { flex: none; color: var(--ob-text-subtle); stroke-width: 1.7; }
.header-title-trigger[aria-expanded="true"] { background: var(--ob-surface-soft); }
.header-title-trigger:focus-visible { outline: 2px solid var(--ob-focus); outline-offset: -2px; }
@media (hover: hover) { .header-title-trigger:hover:not(:disabled) { background: var(--ob-hover); } }
.header-metrics, .header-status { display: flex; align-items: center; min-width: 0; gap: 6px; white-space: nowrap; }
.header-metrics { flex: none; max-width: 24%; height: 32px; padding: 0 4px; color: var(--ob-text-subtle); font-size: 12px; font-variant-numeric: tabular-nums; cursor: pointer; border-radius: 8px; }
.header-metrics:hover { background: var(--ob-hover); color: var(--ob-chat-text); }
.header-metrics:focus-visible { outline: 2px solid var(--ob-focus); }
.header-status span { overflow: hidden; text-overflow: ellipsis; }
.header-status i { width: 6px; height: 6px; flex: none; border-radius: 50%; background: currentColor; }
.header-status.is-running i, .header-status.is-ready i { background: var(--ob-success); }
.header-status.is-running i { animation: header-run-pulse 1.6s ease-in-out infinite; }
.header-run-clock { flex: none; }
@container console (max-width: 660px) {
	.console-header { padding-inline: 10px; gap: 6px; }
	.header-subtitle, .header-separator { display: none; }
}
@container console (max-width: 480px) {
	.header-status span, .header-metrics svg { display: none; }
}

@media (max-width: 760px) {
	.console-header {
		box-sizing: border-box;
		height: calc(52px + env(safe-area-inset-top, 0px));
		min-height: calc(52px + env(safe-area-inset-top, 0px));
		gap: 2px;
		padding: env(safe-area-inset-top, 0px) .5rem 0;
	}

	.header-mobile-navigation { display: flex; flex: 0 0 44px; }
	.header-mobile-actions { display: flex; flex: 0 0 auto; }
	.header-title-stack { display: block; position: relative; padding-right: 12px; min-height: 44px; align-content: center; }
	.header-title-trigger { min-height: 22px; padding: 0; }
	/* Extend the touch target over the run line without displacing the clock. */
	.header-title-trigger::after { content: ''; position: absolute; inset: 0; }
	.header-subtitle, .header-separator { display: none; }
	.header-title-row { flex: 1; overflow: hidden; }
	/* Clock first: phase labels change length, the clock must not move with them. */
	.header-mobile-run {
		display: flex;
		align-items: center;
		gap: 5px;
		max-height: 15px;
		margin-top: 1px;
		overflow: hidden;
		color: var(--ob-chat-muted);
		font-size: 11px;
		line-height: 15px;
		font-variant-numeric: tabular-nums lining-nums;
		white-space: nowrap;
	}
	.header-mobile-run i { width: 5px; height: 5px; flex: none; border-radius: 50%; background: var(--ob-success); animation: header-run-pulse 1.6s ease-in-out infinite; }
	.header-mobile-run-clock { flex: none; color: var(--ob-success); font-weight: 500; }
	.header-mobile-run-sep { flex: none; }
	.header-mobile-run-status { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
	.header-mobile-run-enter-active,
	.header-mobile-run-leave-active { transition: max-height .18s ease, margin-top .18s ease, opacity .18s ease; }
	.header-mobile-run-enter-from,
	.header-mobile-run-leave-to { max-height: 0; margin-top: 0; opacity: 0; }
	.header-metrics { display: none; }
}

@keyframes header-run-pulse { 50% { opacity: .35; } }

@media (prefers-reduced-motion: reduce) {
	.header-mobile-run i, .header-status.is-running i { animation: none; }
	.header-mobile-run-enter-active,
	.header-mobile-run-leave-active { transition: none; }
}
</style>
