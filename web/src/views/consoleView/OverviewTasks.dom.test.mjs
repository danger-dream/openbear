import '../../domTestEnv.mjs';
import {registerVueLoader} from '../../testing/vueLoader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mount, flushPromises} from '@vue/test-utils';
import ElementPlus, {ElMessage} from 'element-plus';
import {Api} from '../../api.js';
import {createWorkItemsStore, WORK_ITEMS_KEY, walk} from './workItems.js';

registerVueLoader();
const OverviewTasks = (await import('./OverviewTasks.vue')).default;
const WorkItemsDrawer = (await import('./WorkItemsDrawer.vue')).default;
const conversationUuid = 'conversation-1';

async function setup(t) {
	const tasks = [{number: '1', title: '行程', top: true, status: 'in_progress', children: [
		{number: '1.1', title: '终点', status: 'ask'}, {number: '1.2', title: '车票', status: 'done'},
		{number: '1.3', title: '接机', status: 'dropped'},
		{number: '1.4', title: '住宿', status: 'todo', children: [{number: '1.4.1', title: '选酒店', status: 'todo'}]},
	]}, {number: '2', title: '旧方案', top: true, status: 'abandoned'}];
	t.mock.method(ElMessage, 'success', () => {});
	t.mock.method(Api, 'workItems', async () => ({tasks: structuredClone(tasks)}));
	const read = t.mock.method(Api, 'workItem', async (_, id) => ({item: {
		...[...walk(tasks)].find(row => row.number === id), description: '说明', criteria: ['标准'], revision: 7,
	}}));
	const store = createWorkItemsStore();
	store.setConversation(conversationUuid);
	await store.refresh();
	const global = {plugins: [ElementPlus], provide: {[WORK_ITEMS_KEY]: store}};
	const drawer = mount(WorkItemsDrawer, {global, props: {conversationUuid}, attachTo: document.body});
	const group = mount(OverviewTasks, {global, props: {conversationUuid, expanded: true}, attachTo: document.body});
	t.after(() => { group.unmount(); drawer.unmount(); store.setConversation(''); });
	const button = label => group.findAll('button').find(el => el.text() === label);
	return {store, group, button, read};
}

async function submit(selector, value) {
	const input = document.querySelector(selector);
	input.value = value;
	input.dispatchEvent(new Event('input', {bubbles: true}));
	input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	await flushPromises();
}

test('overview retries a failed detail, reuses task forms and keeps the displayed revision', async t => {
	const {group, read, button} = await setup(t);
	const update = t.mock.method(Api, 'updateWorkItem', async () => ({}));
	const drop = t.mock.method(Api, 'dropWorkItem', async () => ({}));
	const add = t.mock.method(Api, 'addWorkItem', async () => ({}));
	read.mock.mockImplementationOnce(async () => { throw new Error('暂时离线'); });
	await group.get('[data-number="1.1"]').trigger('click');
	await flushPromises();
	assert.equal(button('编辑').element.disabled, true);
	await button('重新读取').trigger('click');
	await flushPromises();
	await button('在对话中答复').trigger('click');
	assert.deepEqual(group.emitted('reply'), [['关于 #1.1 终点：']]);
	await button('编辑').trigger('click');
	await flushPromises();
	await submit('#wi-edit-title', '改终点');
	assert.deepEqual(update.mock.calls[0].arguments, [conversationUuid, '1.1', {revision: 7, title: '改终点', description: '说明', criteria: ['标准']}]);
	await button('标为不做').trigger('click');
	await flushPromises();
	assert.equal(drop.mock.callCount(), 0);
	await submit('#wi-drop-reason', '不出行');
	assert.deepEqual(drop.mock.calls[0].arguments, [conversationUuid, '1.1', {reason: '不出行'}]);
	await button('加子项').trigger('click');
	await flushPromises();
	await submit('.wi-add input', '选地址');
	assert.deepEqual(add.mock.calls[0].arguments, [conversationUuid, '1.1', {title: '选地址'}]);
});

test('overview can reopen dropped tasks without counting them or offering invalid child actions', async t => {
	const {store, group, button} = await setup(t);
	const reopen = t.mock.method(Api, 'reopenWorkItem', async () => ({}));
	assert.equal(group.get('.ov-fold small').text(), '1 / 3');
	await group.get('[data-number="1.4.1"]').trigger('click');
	assert.equal(button('加子项'), undefined);
	group.vm.back();
	await flushPromises();
	assert.equal(document.activeElement.dataset.number, '1.4.1');
	await button('已放弃、不做 2 项').trigger('click');
	await group.get('[data-number="1.3"]').trigger('click');
	assert.equal(button('加子项'), undefined);
	assert.equal(button('标为不做'), undefined);
	store.open('1.3', {conversationUuid: 'other', action: 'reopen'});
	assert.equal(reopen.mock.callCount(), 0);
	await button('重新打开').trigger('click');
	await flushPromises();
	assert.deepEqual(reopen.mock.calls[0].arguments, [conversationUuid, '1.3', {}]);
});
