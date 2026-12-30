import {computed, ref, shallowRef, watch} from 'vue';
import {useAdminPhone} from '../../adminViewport.js';

function suppressed(op) {
	return op?.internal || op?.payload?.internal || op?.payload?.hidden || op?.payload?.queued || op?.payload?.interruption;
}

// A seek window can be disjoint from the live tail. Keep the operation ID as
// the identity; a timeline index is only valid for a currently rendered row.
export function useTurnNavigation({page, turns, activeIndex, operations, visibility, history}) {
	const phone = useAdminPhone();
	const directory = shallowRef(null);
	const loading = ref(false);
	const source = computed(() => phone.value ? null : page.value);
	const attempt = ref(0);
	let failed = false;
	function retry() {
		if (failed && !loading.value && source.value) attempt.value++;
	}
	watch([source, () => visibility.snapshot.value.revision, attempt], async ([baseline], [previous], onCleanup) => {
		failed = false;
		const uuid = baseline?.uuid;
		if (!uuid || baseline !== previous) directory.value = null;
		loading.value = Boolean(uuid);
		if (!uuid) return;
		let current = true;
		onCleanup(() => { current = false; });
		try {
			// Older servers reject offset=all instead of returning a mixed page
			// containing answer snippets. Never interpret such a page as titles.
			const data = await history(uuid, 'all', 'navigation');
			if (!current) return;
			directory.value = data?.ok && data.view === 'navigation' && data.conversationUuid === uuid
				&& !data.hasMore && Array.isArray(data.items)
				&& data.items.every(row => row?.opId && typeof row.label === 'string' && Number.isFinite(row.displaySeq))
				? data.items : null;
		} catch (error) {
			if (!current) return;
			directory.value = null;
			// A legacy server rejecting offset=all won't improve on reconnect.
			failed = ![400, 404, 405, 422].includes(error.response?.status);
		} finally {
			if (current) loading.value = false;
		}
	}, {immediate: true});

	// Stream frames replace turns/operations often, even for a single answer
	// token. Rebuild the full directory only when the local prompts change.
	const local = computed(previous => {
		const rows = [];
		for (const [localIndex, turn] of turns.value.entries()) {
			const user = turn.user;
			if (!user || (user.syntheticPlaceholder && !user.continuation)) continue;
			const id = user.opId || turn.id;
			const op = operations.value.get(id);
			if (suppressed(op)) continue;
			let continuation = '';
			if (user.continuation) {
				const root = operations.value.get(user.continuation.rootUserOpId);
				const visible = root && !suppressed(root) && !visibility.hiddenIds.value.has(root.opId);
				continuation = (visible && user.continuation.rootPreview) || '之前的一轮';
			}
			rows.push({id, localIndex, displaySeq: op?.displaySeq ?? Infinity,
				label: visibility.userContent(turn), isLatest: turn.isLatest, continuation});
		}
		// A reclassified operation can disappear from the projection altogether;
		// suppress its stale directory entry even when it no longer has a turn.
		if (directory.value) {
			for (const op of operations.value.values()) {
				if (op.opType === 'user_message' && suppressed(op)) rows.push({id: op.opId, hidden: true});
			}
		}
		return previous?.length === rows.length && rows.every((row, i) =>
			Object.keys(row).every(key => row[key] === previous[i][key])) ? previous : rows;
	});
	const rows = computed(() => {
		const byId = new Map();
		for (const {opId, label, displaySeq} of directory.value || []) byId.set(opId, {id: opId, label, displaySeq});
		for (const row of local.value) {
			// Continuations are local segments of a user prompt, not additional
			// durable prompts that should change every subsequent global number.
			if (directory.value && row.continuation) continue;
			if (row.hidden) byId.delete(row.id);
			else byId.set(row.id, row);
		}
		for (const id of visibility.hiddenIds.value) byId.delete(id);
		const result = [...byId.values()];
		return directory.value ? result.sort((a, b) => a.displaySeq - b.displaySeq) : result;
	});
	const positions = computed(() => new Map(rows.value.map((row, i) => [row.id, i])));
	const current = computed(() => {
		const turn = turns.value[activeIndex.value];
		return positions.value.get(turn?.user?.opId || turn?.id)
			?? positions.value.get(turn?.user?.continuation?.rootUserOpId) ?? -1;
	});
	const partial = computed(() => Boolean(source.value && !directory.value));
	return {rows, current, partial, loading, retry};
}
