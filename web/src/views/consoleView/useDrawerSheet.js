import {computed, onBeforeUnmount, onMounted, ref} from "vue";

// On a phone the panel is a bottom sheet: a dimmed strip stays above it to tap, and a
// downward drag on its header follows the finger and slides it out from where it is let go.
export function useDrawerSheet(drawerOpen) {
	const phone = ref(false);
	const sheetOffset = ref(0), sheetDragging = ref(false), sheetClosing = ref(false);
	let media = null, gesture = null;
	const sheetStyle = computed(() => phone.value && sheetOffset.value
		? {"--sheet-drag-y": `${sheetOffset.value}px`, transform: sheetClosing.value ? undefined : `translateY(${sheetOffset.value}px)`}
		: undefined);
	function updateMedia() {
		phone.value = Boolean(media?.matches);
	}
	function dragStart(event) {
		if (!phone.value || sheetClosing.value || event.button > 0 || event.target.closest("button, input, textarea, a")) return;
		gesture = {id: event.pointerId, x: event.clientX, y: event.clientY, lastY: event.clientY, lastT: event.timeStamp, speed: 0};
		event.currentTarget.setPointerCapture?.(event.pointerId);
	}
	function dragMove(event) {
		if (!gesture || event.pointerId !== gesture.id) return;
		const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
		if (!sheetDragging.value) {
			if (Math.hypot(dx, dy) < 4) return;
			if (dy < 0 || Math.abs(dx) > Math.abs(dy)) { dragCancel(); return; }
			sheetDragging.value = true;
		}
		gesture.speed = (event.clientY - gesture.lastY) / Math.max(1, event.timeStamp - gesture.lastT);
		gesture.lastY = event.clientY; gesture.lastT = event.timeStamp;
		sheetOffset.value = Math.max(0, dy);
	}
	function dragCancel() {
		gesture = null; sheetDragging.value = false; sheetOffset.value = 0;
	}
	function dragEnd() {
		if (!gesture) return;
		if (sheetOffset.value >= 88 || (sheetOffset.value > 24 && gesture.speed > 0.5)) {
			gesture = null; sheetDragging.value = false; sheetClosing.value = true;
			drawerOpen.value = false;
		} else dragCancel();
	}
	function sheetClosed() {
		sheetClosing.value = false; sheetOffset.value = 0;
	}

	onMounted(() => {
		media = window.matchMedia?.("(max-width: 760px)") || null;
		updateMedia();
		media?.addEventListener?.("change", updateMedia);
	});
	onBeforeUnmount(() => {
		media?.removeEventListener?.("change", updateMedia);
	});
	return {phone, sheetStyle, sheetDragging, sheetClosed, dragStart, dragMove, dragEnd, dragCancel};
}
