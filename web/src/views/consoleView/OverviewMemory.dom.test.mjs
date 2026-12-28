import {window} from '../../domTestEnv.mjs';
import {registerVueLoader} from '../../testing/vueLoader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {ref} from 'vue';
import {mount, flushPromises} from '@vue/test-utils';
import ElementPlus, {ElMessage} from 'element-plus';
import {Api} from '../../api.js';
import {TASK_MEMORY_CHANGED_EVENT_KEY} from './taskMemoryUiState.js';

registerVueLoader();
const OverviewMemory = (await import('./OverviewMemory.vue')).default;
const TaskMemoryDrawer = (await import('./TaskMemoryDrawer.vue')).default;
const conversationUuid = 'conversation-1';
const props = {conversationUuid, expanded: true, visible: true};
const item = {conversationUuid, scopeType: 'conversation', memoryUuid: 'm1', revision: 4, name: '界面偏好',
	description: '工作环境', autoReinjectCatalog: false, visibleToAgents: true};

test('overview gates hidden, local and stale loads; back cancels a pending read without folding the list', async t => {
	let finishList, finishRead;
	const items = [item, ...[2, 3, 4].map(n => ({...item, memoryUuid: `m${n}`, name: `记忆${n}`}))];
	const list = t.mock.method(Api, 'taskMemories', uuid => uuid === 'old'
		? new Promise(resolve => { finishList = resolve; }) : Promise.resolve({items, activeTotal: 4}));
	t.mock.method(Api, 'taskMemory', () => new Promise(resolve => { finishRead = resolve; }));
	const group = mount(OverviewMemory, {props: {...props, visible: false}});
	t.after(() => group.unmount());
	await group.setProps({conversationUuid: 'local:1', visible: true});
	assert.equal(list.mock.callCount(), 0);
	assert.ok(group.get('[aria-label="新增会话记忆"]').element.disabled);
	await group.setProps({conversationUuid: 'old'});
	await group.setProps({conversationUuid});
	finishList({items: [], activeTotal: 0});
	await flushPromises();
	assert.equal(group.get('.ov-fold small').text(), '4');
	assert.equal(group.findAll('.ov-row').length, 3);
	await group.get('.ov-more').trigger('click');
	await group.findAll('.ov-row')[3].trigger('click');
	assert.ok(group.get('.ov-action').element.disabled);
	group.vm.back();
	finishRead({memory: {...items[3], body: '旧正文'}});
	await flushPromises();
	assert.deepEqual(group.emitted('detail'), [['会话记忆'], ['']]);
	assert.equal(group.findAll('.ov-row').length, 4);
	assert.equal(group.find('.ov-detail').exists(), false);
});

function mountWithDrawer(t, memories) {
	const changed = ref(null);
	const global = {plugins: [ElementPlus], provide: {[TASK_MEMORY_CHANGED_EVENT_KEY]: changed}};
	t.mock.method(ElMessage, 'success', () => {});
	t.mock.method(ElMessage, 'warning', () => {});
	t.mock.method(Api, 'taskMemoryTasks', async () => ({tasks: []}));
	t.mock.method(Api, 'taskMemoryPreview', async () => ({}));
	t.mock.method(Api, 'taskMemories', async (_, params) => {
		const items = memories.filter(row => row.scopeType === params.scopeType).map(({body, ...summary}) => summary);
		return {items, total: items.length};
	});
	t.mock.method(Api, 'taskMemory', async (_, uuid) => ({memory: {...memories.find(m => m.memoryUuid === uuid)}}));
	const drawer = mount(TaskMemoryDrawer, {global, props: {conversationUuid}, attachTo: document.body});
	const group = mount(OverviewMemory, {global, props: {...props, onEdit: value => drawer.vm.overviewEdit(value)}});
	t.after(() => { group.unmount(); drawer.unmount(); });
	return {changed, drawer, group};
}

async function submitEditor() {
	document.querySelector('.memory-form').dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
	await flushPromises();
}

test('editing keeps the displayed revision and flags; a save or conflict refreshes the selected body', async t => {
	const memories = [{...item, body: '**原文**'}];
	const update = t.mock.method(Api, 'updateTaskMemory', async (_, uuid, payload) => {
		memories[0] = {...memories[0], body: '已更新', revision: payload.revision + 1};
		if (payload.revision > 4) {
			memories[0].body = '其他客户端更新';
			throw {response: {status: 409}};
		}
		return {memory: memories[0]};
	});
	const {group, changed} = mountWithDrawer(t, memories);
	await flushPromises();
	await group.get('.ov-row').trigger('click');
	await flushPromises();
	assert.equal(group.get('.memory-body').text(), '原文');
	await group.get('.ov-action').trigger('click');
	await flushPromises();
	await submitEditor();
	assert.deepEqual(update.mock.calls[0].arguments, [conversationUuid, 'm1', {scopeType: 'conversation', name: item.name,
		description: item.description, body: '**原文**', autoReinjectCatalog: false, visibleToAgents: true, revision: 4}]);
	assert.equal(group.get('.memory-body').text(), '已更新');
	assert.equal('body' in changed.value, false);
	await group.get('.ov-action').trigger('click');
	await flushPromises();
	await submitEditor();
	assert.equal(group.get('.memory-body').text(), '其他客户端更新');
});

test('overview creation uses conversation defaults without switching the previous Agent tab', async t => {
	const memories = [];
	const create = t.mock.method(Api, 'createTaskMemory', async (_, payload) => {
		const memory = {...item, ...payload, revision: 1};
		memories.push(memory);
		return {memory};
	});
	const {drawer, group} = mountWithDrawer(t, memories);
	await drawer.vm.open();
	await flushPromises();
	document.querySelectorAll('.memory-tabs [role="tab"]')[1].click();
	await flushPromises();
	document.querySelector('.drawer-close').click();
	await flushPromises();
	await group.get('[aria-label="新增会话记忆"]').trigger('click');
	await flushPromises();
	const name = document.querySelector('#task-memory-name');
	name.value = '新偏好';
	name.dispatchEvent(new window.Event('input', {bubbles: true}));
	await submitEditor();
	assert.deepEqual(create.mock.calls[0].arguments, [conversationUuid, {scopeType: 'conversation', name: '新偏好',
		description: '', body: '', autoReinjectCatalog: true, visibleToAgents: false}]);
	assert.equal(group.get('.ov-label').text(), '新偏好');
	await drawer.vm.open();
	await flushPromises();
	assert.equal(document.querySelector('.memory-tabs [aria-selected="true"]').textContent, 'Agent 记忆');
});
