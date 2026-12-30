import test from 'node:test';
import assert from 'node:assert/strict';
import playwright from '../../testing/playwright.cjs';
import {startBrowserTestServer} from '../../browserTestServer.mjs';
import {createToolFileBackend, uuid} from '../../toolFileOpenFixture.mjs';

const {chromium} = playwright;
const assistant = '760a1b02-16b6-4cca-b6e1-217f10321d02';
const mainPath = `/api/conversations/${uuid}`;
const drafts = 'openbear.console.drafts.v1';

// Both consoles have the same operation IDs, just as they might have identical
// answers. Neither the active navigation item nor a message ID owns the table.
async function open(t, browser, base, {width, settings = false}) {
	const page = await browser.newPage({viewport: {width, height: 844}, hasTouch: width < 760});
	const backend = createToolFileBackend(), saves = [], sends = [], errors = [];
	function sample(conversationUuid, label) {
		const data = backend.handle({path: `${mainPath}/state`}).json;
		const operations = [data.operations[0], data.operations[1], data.operations.at(-1)]
			.map(op => ({...op, conversationId: conversationUuid, conversationUuid, payload: {...op.payload}}));
		operations[1].transcriptMessageIds = [1];
		operations[2].payload.text = `| 说明 | 值 |\n|---|---|\n| ${label} | 123 |\n| 备选 | 456 |`;
		return {...data, conversationUuid, conversation: {...data.conversation, id: conversationUuid, conversationUuid}, operations};
	}
	const state = sample(uuid, '主会话样本'), task = sample(assistant, '助手样本');
	let historyReads = 0, timeline;
	t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
	page.on('pageerror', error => errors.push(error.message));
	await page.addInitScript(() => {
		if (window !== top) return;
		localStorage.setItem('openbear.notifications.prompt.v1', 'dismissed');
		window.openedTables = [];
		window.addEventListener('openbear:app-open', e => window.openedTables.push(e.detail?.conversationUuid));
	});
	await page.route('**/api/**', route => {
		const req = route.request(), url = new URL(req.url()), path = url.pathname;
		const ok = data => route.fulfill({json: {ok: true, ...data}});
		if (path === '/api/settings') return ok({values: {'assistant.enabled': true}});
		if (path === '/api/assistant/conversations') return ok({items: [task.conversation], latest: assistant});
		if (path === `/api/conversations/${assistant}/state`) return ok(task);
		if (path === `${mainPath}/state`) return ok(state);
		if (path === '/api/inner-apps' && req.postDataJSON()?.action === 'save_table') {
			saves.push(req.postDataJSON());
			return ok({display: {appId: 'table'}});
		}
		if (path === `${mainPath}/resources`) {
			historyReads++;
			const items = state.operations.length ? [{id: 'report', fileName: '行程报告.pdf', group: 'generated', canOpen: true}] : [];
			return ok({view: 'files', items, total: items.length});
		}
		if (path === `${mainPath}/turns/turn-files/suffix`) {
			if (req.method() === 'GET') return ok({turnCount: 1, version: 'fixture-1'});
			assert.equal(url.searchParams.get('expectedVersion'), 'fixture-1');
			state.operations = [];
			return ok({deletedRootTurns: ['turn-files']});
		}
		return route.fulfill(backend.handle({path, query: Object.fromEntries(url.searchParams)}));
	});
	await page.routeWebSocket('**/api/**', ws => {
		if (!ws.url().includes('/conversations/')) return backend.socket(ws);
		if (new URL(ws.url()).pathname === `${mainPath}/ws`) timeline = ws;
		ws.onMessage(data => {
			if (data === 'ping') return ws.send('pong');
			if (JSON.parse(data).type === 'send') sends.push(data);
		});
	});
	await page.goto(base + (settings ? '/settings' : `/chat?id=${uuid}`));
	const reset = () => timeline.send(JSON.stringify({type: 'conversation_reset', deletedRootTurns: ['outside-window']}));
	return {page, saves, sends, reset, historyReads: () => historyReads};
}

test('console table ownership and committed turn deletion', {skip: !chromium, timeout: 120000}, async t => {
	const fixture = await startBrowserTestServer(t, {name: 'console-sources', entries: ['/src/main.js', '/src/App.vue'], plugins: []});
	t.after(fixture.close);
	const browser = await chromium.launch({executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
	t.after(() => browser.close());
	for (const config of [{width: 1440}, {width: 390}, {width: 390, settings: true}]) {
		await t.test(`table draft and save stay with the assistant: ${config.width}px ${config.settings ? 'settings' : 'chat'}`, async t => {
			const {page, saves, sends} = await open(t, browser, fixture.base, config);
			const main = page.locator('.console-page:not(.is-assistant-console)'), dock = page.locator('.is-assistant-console');
			const editor = area => area.locator('.reference-editor-content');
			const stored = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) || '{}'), drafts);
			const takeRow = async area => {
				await area.locator('tr.md-table-row-data').first().click();
				await area.getByRole('button', {name: '带入聊天'}).click();
			};
			if (!config.settings) {
				await main.getByText('主会话样本', {exact: true}).waitFor();
				await editor(main).fill('主会话草稿');
			}
			await page.locator('.assistant-ball').click();
			await dock.getByText('助手样本', {exact: true}).waitFor();
			await editor(dock).fill('助手草稿');
			await takeRow(dock);
			const expected = {[assistant]: '助手草稿\n参考这一行：说明：助手样本 · 值：123\n'};
			if (!config.settings) expected[uuid] = '主会话草稿';
			assert.deepEqual(await stored(), expected);
			await dock.locator('.reference-editor-content:focus').waitFor();
			await dock.locator('.md-table-shell').evaluate((table, other) => {
				for (const type of ['openbear:table-draft', 'openbear:table-save']) {
					const detail = {text: '错投', headers: ['标题'], rows: [['未授权来源']]};
					window.dispatchEvent(new CustomEvent(type, {detail}));
					table.dispatchEvent(new CustomEvent(type, {bubbles: true, detail: {...detail, conversationUuid: other}}));
				}
			}, uuid);
			assert.deepEqual(await stored(), expected);
			await dock.locator('.md-table-save-btn').click();
			await page.getByText('已保存到内应用').waitFor();
			assert.deepEqual(saves.map(row => [row.conversationUuid, row.rows[0][0]]), [[assistant, '助手样本']]);
			assert.deepEqual(await page.evaluate(() => window.openedTables), []);
			if (!config.settings) {
				await page.getByRole('button', {name: '收起页面助手'}).click();
				await takeRow(main);
				assert.deepEqual(await stored(), {...expected, [uuid]: '主会话草稿\n参考这一行：说明：主会话样本 · 值：123\n'});
				await main.locator('.md-table-save-btn').click();
				await page.waitForFunction(() => window.openedTables.length > 0);
				assert.deepEqual(await page.evaluate(() => window.openedTables), [uuid]);
				assert.equal(saves.at(-1).conversationUuid, uuid);
			}
			assert.deepEqual(sends, []);
		});
	}
	await t.test('restarting a turn drops cached history and reloads the visible overview once', async t => {
		const {page, historyReads} = await open(t, browser, fixture.base, {width: 1440});
		const files = page.locator('.session-overview [data-section=files]');
		await files.getByText('行程报告.pdf').waitFor();
		assert.equal(historyReads(), 1);
		await page.locator('.message-user').hover();
		await page.getByRole('button', {name: '从此处重来'}).click();
		await page.getByRole('button', {name: '删除本轮及之后'}).click();
		await page.locator('.reference-editor-content').getByText('看看这两个文件').waitFor();
		await files.getByText('暂无会话产物').waitFor();
		assert.deepEqual(await files.locator('.product .ov-label').allTextContents(), []);
		assert.equal(await files.locator('.ov-fold small').innerText(), '0');
		assert.equal(historyReads(), 2);
	});
	await t.test('a reset outside the loaded turns retires even a non-cancellable history response', async t => {
		const {page, reset} = await open(t, browser, fixture.base, {width: 1440});
		const files = page.locator('.session-overview [data-section=files]');
		const load = files.getByRole('button', {name: '刷新会话产物'});
		await files.getByText('行程报告.pdf').waitFor();
		await page.getByText('主会话样本', {exact: true}).waitFor();
		await page.evaluate(async () => {
			const {Api} = await import('/src/api.js');
			const current = Api.conversationResources;
			Api.conversationResources = (_, params, signal) => new Promise(resolve => {
				Api.conversationResources = current;
				window.pendingFiles = {resolve, signal};
			});
		});
		await load.click();
		await files.getByRole('status').waitFor();
		const refresh = page.waitForResponse(response => new URL(response.url()).pathname === `${mainPath}/state`);
		reset();
		await refresh;
		assert.ok(await page.evaluate(() => window.pendingFiles.signal.aborted));
		await files.locator('.product').waitFor();
		await page.evaluate(() => window.pendingFiles.resolve({ok: true, view: 'files', total: 10,
			items: [{id: 'stale', fileName: '迟到的结果.pdf', group: 'generated'}]}));
		assert.deepEqual(await files.locator('.product .ov-label').allTextContents(), ['行程报告.pdf']);
		assert.equal(await files.locator('.ov-fold small').innerText(), '1');
	});
});
