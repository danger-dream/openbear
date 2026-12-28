import {reactive, ref} from 'vue';

// Servers tool calls carry server ids; rows show names. The list is fetched
// when an unknown id is shown, at most every ten seconds, and rows re-render
// once it arrives.
const names = reactive({});
export const serverNamesVersion = ref(0);
let pending = null, fetchedAt = 0;

export function rememberServerNames(items) {
	let changed = false;
	for (const item of items || []) {
		if (!item?.id || !item.name || names[item.id] === item.name) continue;
		names[item.id] = item.name;
		changed = true;
	}
	if (changed) serverNamesVersion.value += 1;
}

export function serverName(id) {
	if (typeof id !== 'string' || !id) return '';
	if (names[id]) return names[id];
	load();
	return id === 'local' ? '本机' : '';
}

function load() {
	if (pending || typeof window === 'undefined' || Date.now() - fetchedAt < 10000) return;
	pending = import('../../api.js')
		.then(({Api}) => Api.servers())
		.then(data => rememberServerNames(data?.items))
		.catch(() => { /* Rows keep the generic wording. */ })
		.finally(() => { pending = null; fetchedAt = Date.now(); });
}
