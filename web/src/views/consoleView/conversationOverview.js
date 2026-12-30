import {computed, ref, watch} from 'vue';
import {useAdminPhone} from '../../adminViewport.js';
import {useConversationLayout} from '../../conversationLayout.js';

// Measure the entire workspace, not the chat column that shrinks when the rail opens.
export function overviewLayout(available) {
	const dock = available >= 1104;
	const width = dock ? Math.min(324, Math.max(284, available - 830)) : Math.min(314, Math.max(0, available - 20));
	return {dock, width};
}

export function useConversationOverview(workspace, conversation, suspended) {
	const phone = useAdminPhone();
	const {collapsed, folded} = useConversationLayout();
	const overlay = ref(false);
	const layout = computed(() => overviewLayout(workspace.value?.available || 0));
	const enabled = computed(() => !phone.value && !!conversation.value && !conversation.value.startsWith('local:') && layout.value.width > 0);
	const available = computed(() => enabled.value && !suspended.value && !workspace.value?.active);
	const shown = computed(() => available.value && (layout.value.dock ? !collapsed.value : overlay.value));
	const dockWidth = computed(() => shown.value && layout.value.dock ? layout.value.width : 0);
	const floating = computed(() => shown.value && !layout.value.dock);
	const toggle = ref(null);
	function setOpen(open) {
		if (layout.value.dock) collapsed.value = !open;
		else overlay.value = open;
	}
	function dismiss() { overlay.value = false; }
	watch([conversation, () => layout.value.dock, available], dismiss);
	return {enabled, available, layout, shown, floating, dockWidth, folded, toggle, setOpen, dismiss};
}
