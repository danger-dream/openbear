import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {startBrowserTestServer} from '../../browserTestServer.mjs';

const require = createRequire(import.meta.url);
let chromium;
try {({chromium} = require('../../testing/playwright.cjs'));} catch {}

const SAMPLE_MD = [
	'昨晚排查汇总如下：',
	'',
	'| 节点 | 占用 | 环比变化 | 月费 | 说明 | 参考 |',
	'|---|---|---|---|---|---|',
	'| `ca-demo` | 512 MiB | -15.0% | ¥45 | 备份归档较多，建议检查 `/var/log` 目录 | [详情](https://example.com/ca) |',
	'| `sg-edge` | 1.8 GiB | +30.0% | $12 | 晚高峰最稳，推荐作为主力入口 | [详情](https://example.com/sg) |',
	'| `jp-tok` | 800 KiB | — | ¥60 | 偶发抖动 | [详情](https://example.com/jp) |',
	'| **合计** | **2.3 GiB** | **+15.0%** | — | 共 3 台 | — |',
	'',
	'```markdown',
	'| 原文表 | 值 |',
	'|---|---|',
	'| A | 1 |',
	'| B | 2 |',
	'```',
].join('\n');

function tablePlugin() {
	const entry = `
import {createApp, h, ref} from 'vue';
import '/src/style.css';
import '/src/dark-theme.css';
import ConsoleMarkdown from '/src/views/consoleView/ConsoleMarkdown.vue';

const text = ref(window.__initialText || '');
const live = ref(Boolean(window.__initialLive));
window.__events = {save: [], draft: []};
window.addEventListener('openbear:table-save', e => window.__events.save.push(e.detail));
window.addEventListener('openbear:table-draft', e => window.__events.draft.push(e.detail));

createApp({
	render: () => h('main', {style: 'max-width:760px;margin:0 auto;padding:12px;background:var(--ob-chat-bg)'}, [
		h('div', {class: 'answer-block', 'data-media-draft': 'source'}, [
			h(ConsoleMarkdown, {class: 'answer-text', text: text.value, live: live.value}),
		]),
	]),
}).mount('#app');

window.__setState = (nextText, nextLive) => { text.value = nextText; live.value = nextLive; };
`;
	return {
		name: 'markdown-table-enhance-fixture',
		resolveId(id) { if (id === 'virtual:table-enhance') return '\0virtual:table-enhance'; },
		load(id) { if (id === '\0virtual:table-enhance') return entry; },
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				const url = new URL(req.url, 'http://fixture');
				if (url.pathname !== '/fixture') return next();
				const dark = url.searchParams.get('theme') === 'dark';
				const isLive = url.searchParams.get('live') === '1';
				res.setHeader('content-type', 'text/html');
				res.end(`<!doctype html><html class="${dark ? 'dark' : ''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="app"></div><script>window.__initialText=${JSON.stringify(SAMPLE_MD)};window.__initialLive=${JSON.stringify(isLive)};</script><script type="module" src="/@id/__x00__virtual:table-enhance"></script></body></html>`);
			});
		},
	};
}

test('real browser verifies native table, tools in view without hovering, bounded long tables, sorting, bar chart, mobile records and events', {skip: !chromium && 'playwright unavailable'}, async (t) => {
	const {base, close} = await startBrowserTestServer(t, {
		name: 'markdown-table-enhance',
		plugins: [tablePlugin()],
		entries: ['virtual:table-enhance'],
	});
	const browser = await chromium.launch({
		executablePath: process.env.OPENBEAR_CHROME || '/usr/bin/google-chrome',
		headless: true,
		args: ['--no-sandbox'],
	});
	try {
		const page = await browser.newPage({viewport: {width: 1280, height: 800}});
		await page.goto(`${base}/fixture?live=1`);
		await page.waitForSelector('.bear-md table');
		assert.equal(await page.locator('.md-table-shell').count(), 0);
		assert.equal(await page.locator('.md-table-copy-btn').count(), 0);
		await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
			value: {writeText: async text => { window.copiedTable = text; }},
		}));
		const copyTable = async () => {
			await page.evaluate(() => { window.copiedTable = ''; });
			await page.locator('.md-table-copy-btn').click();
			await page.waitForFunction(() => !!window.copiedTable, null, {timeout: 2000});
			return page.evaluate(() => window.copiedTable.split('\n'));
		};

		await page.evaluate((md) => window.__setState(md, false), SAMPLE_MD);
		await page.waitForSelector('.md-table-shell');
		assert.equal(await page.locator('.md-table-shell').count(), 1, 'code block raw markdown table must stay untouched');

		// The table keeps its native grid; sorting and tools are in view before any hover
		const shell = page.locator('.md-table-shell');
		assert.equal(await shell.evaluate(el => getComputedStyle(el).borderTopWidth), '1px');
		assert.equal(await shell.evaluate(el => getComputedStyle(el).borderRadius), '12px');
		assert.equal(await shell.locator('table').evaluate(el => getComputedStyle(el).fontSize), '14px');
		assert.equal(await shell.locator('thead th').first().evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
		assert.ok(await shell.locator('thead th').first().evaluate(el => Number(getComputedStyle(el, '::after').opacity) > .3));
		assert.equal(await shell.locator('.md-table-bar').evaluate(el => getComputedStyle(el).opacity), '1');
		const overlap = await shell.evaluate(el => {
			const barRect = el.querySelector('.md-table-bar').getBoundingClientRect();
			const headRect = el.querySelector('thead').getBoundingClientRect();
			const prevRect = el.previousElementSibling.getBoundingClientRect();
			return {overHead: barRect.bottom > headRect.top, overPrev: barRect.top < prevRect.bottom};
		});
		assert.deepEqual(overlap, {overHead: false, overPrev: false});

		const headers = await shell.locator('thead th').allTextContents();
		assert.deepEqual(headers, ['节点', '占用', '环比变化', '月费', '说明', '参考']);
		await shell.locator('thead th').nth(1).click();
		assert.equal(await shell.locator('thead th').nth(1).evaluate(el => getComputedStyle(el, '::after').opacity), '1');
		const sortedFirstCol = await shell.locator('tbody tr td:first-child').allTextContents();
		assert.deepEqual(sortedFirstCol.map(s => s.trim()), ['jp-tok', 'ca-demo', 'sg-edge', '合计']);

		const sortedCopy = await copyTable();
		assert.equal(sortedCopy.length, 6);
		assert.match(sortedCopy[2], /`jp-tok`/);
		assert.ok(sortedCopy[3].includes('[详情](https://example.com/ca)'));
		assert.match(sortedCopy[5], /\*\*合计\*\*/);
		await shell.locator('.md-table-chart-btn').click();
		await page.waitForSelector('.md-table-chart-row');
		assert.equal(await shell.locator('.md-table-back-btn').isVisible(), true);
		assert.equal(await shell.locator('.md-table-pill').isVisible(), false, 'no duplicate top sort pill in chart mode');

		await shell.locator('.md-table-chart-cols .md-table-chip').nth(1).click();
		assert.equal(await shell.locator('.md-table-chart-zero').count(), 3);
		assert.equal(await shell.locator('.md-table-chart-summary').count(), 1);

		await shell.locator('.md-table-chart-row').first().click();
		const selectedCopy = await copyTable();
		assert.equal(selectedCopy.length, 3, 'exclude original totals when copying selected rows');
		assert.ok(selectedCopy[2].includes(await shell.locator('.md-table-chart-name').first().textContent()));
		await shell.locator('.md-table-selection-bar .md-table-btn-primary').click();
		await shell.locator('.md-table-save-btn').click();
		const events = await page.evaluate(() => window.__events);
		assert.equal(events.draft.length, 1);
		assert.equal(events.save.length, 1);
		assert.equal(events.save[0].conversationUuid, 'source');
		assert.equal(events.draft[0].conversationUuid, 'source');
		assert.equal(events.save[0].rows.length, 3);

		// Short 3-col table preserves native full width and shows right-aligned sort arrow only on sort/hover
		const short = [
			'### 实测优化效果', '', '| 操作 | 修复前实测位移 | 修复后 |', '|---|---:|---:|',
			'| 选中记录 | 42px | 0px |', '| 展开明细 | 135px | 0px |',
			'| 打开筛选 | 47px | 0px |', '| 输入筛选条件 | 132px | 0px |',
		].join('\n');
		await page.evaluate(md => window.__setState(md, false), short);
		const metric = shell.locator('th', {hasText: '修复前实测位移'});
		await metric.waitFor();
		const geometry = cell => cell.evaluate(el => {
			const table = el.closest('.md-table-shell');
			const edge = selector => table.querySelector(selector).getBoundingClientRect().top;
			return [table.getBoundingClientRect().top, edge('.md-table-bar'), edge('thead')];
		});
		const insets = table => table.evaluate(el => [...el.querySelectorAll('th:first-child, th:last-child, tbody tr:first-child td:first-child, tbody tr:first-child td:last-child')]
			.map(cell => getComputedStyle(cell)[cell.cellIndex ? 'paddingRight' : 'paddingLeft']));
		assert.deepEqual(await insets(shell), Array(4).fill('14px'));
		const before = await geometry(metric);
		const symbol = () => metric.evaluate(el => getComputedStyle(el, '::before').getPropertyValue('--md-sort-symbol'));
		const unsorted = await symbol();
		assert.ok(unsorted.includes('svg'));
		await metric.click();
		assert.equal(await metric.getAttribute('aria-sort'), 'ascending');
		assert.notEqual(await symbol(), unsorted);
		assert.equal(await metric.evaluate(el => getComputedStyle(el, '::before').opacity), '1');
		assert.deepEqual(await geometry(metric), before);
		await shell.locator('.md-table-filter-input').fill('展开');
		assert.deepEqual(await geometry(metric), before);
		await shell.locator('.md-table-save-btn').click();
		assert.deepEqual(await page.evaluate(() => window.__events.save.at(-1).rows), [['展开明细','135px','0px']]);

		assert.deepEqual(await copyTable(), ['| 操作 | 修复前实测位移 | 修复后 |', '| --- | ---: | ---: |', '| 展开明细 | 135px | 0px |']);
		const tiny = ['| 文件 | 数量 |', '| :---: | ---: |', '| `a\\|b` 与 **文档** | 0 |'];
		await page.evaluate(md => window.__setState(md, false), tiny.join('\n'));
		await page.locator('.md-table-copy-bar').waitFor();
		assert.equal(await shell.count(), 0, 'one row gets copy without adding sorting or chart controls');
		assert.deepEqual(await copyTable(), tiny);

		// A long table is searchable at once, keeps its header and never outgrows the window
		const rows = Array.from({length: 40}, (_, i) => `| 节点 ${i + 1} | ${200 + i} ms |`);
		await page.evaluate(md => window.__setState(md, false), ['| 节点 | 延迟 |', '|---|---|', ...rows].join('\n'));
		await page.locator('.md-table-shell.is-long').waitFor();
		const scroll = shell.locator('.md-table-scroll');
		assert.ok(await scroll.evaluate(el => el.clientHeight <= innerHeight * .67 && el.scrollHeight > el.clientHeight));
		await scroll.evaluate(el => { el.scrollTop = 400; });
		assert.ok(await scroll.evaluate(el => Math.abs(el.querySelector('th').getBoundingClientRect().top - el.getBoundingClientRect().top) < 2));
		const fieldTop = (await shell.locator('.md-table-filter-input').boundingBox()).y;
		await shell.locator('.md-table-filter-input').fill('节点 40');
		assert.equal(await shell.locator('tbody tr:visible').count(), 1);
		assert.equal((await shell.locator('.md-table-filter-input').boundingBox()).y, fieldTop, 'typing keeps the field in place');
		assert.ok(await shell.evaluate(el => el.offsetHeight < 200), 'filtered results leave no empty tray inside the outline');
		await shell.locator('tbody tr:visible').click();
		assert.equal(await shell.locator('.md-table-selection-bar .md-table-btn-primary').innerText(), '带入聊天');
		await page.close();

		// Mobile (390px) & narrow phone (320px): even compact small tables keep a direct visible entry
		const mobile = await browser.newPage({viewport: {width: 390, height: 844}, hasTouch: true});
		await mobile.goto(`${base}/fixture?theme=dark`);
		await mobile.waitForSelector('.md-table-shell');
		assert.equal(await mobile.locator('.md-table-bar').evaluate(el => getComputedStyle(el).opacity), '1');
		const mobileTable = mobile.locator('.md-table-shell');
		assert.deepEqual(await insets(mobileTable), Array(4).fill('10px'));
		const firstHeader = mobileTable.locator('th').first();
		const beforeSearch = await geometry(firstHeader);
		await mobileTable.locator('.md-table-search-btn').tap();
		const mobileInput = mobileTable.locator('.md-table-filter-input');
		assert.equal(await mobileInput.evaluate(el => document.activeElement === el && getComputedStyle(el).fontSize === '16px'), true);
		await mobileInput.fill('demo');
		assert.deepEqual(await geometry(firstHeader), beforeSearch);
		await mobileTable.locator('.md-table-finish').tap();
		assert.equal(await mobileTable.locator('.md-table-row-data:visible').count(), 1);
		assert.deepEqual(await geometry(firstHeader), beforeSearch);
		await mobileTable.locator('.md-table-search-btn').tap();
		await mobileTable.locator('.md-table-clear').tap();
		await mobileInput.press('Enter');
		await mobile.locator('.md-table-chart-btn').tap();
		await mobile.waitForSelector('.md-table-chart-row');
		const chartOverflow = await mobile.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
		assert.ok(chartOverflow <= 1, `mobile chart view should not overflow, got ${chartOverflow}px`);

		await mobile.locator('.md-table-view-btn').click();
		await mobile.waitForSelector('.md-table-card');
		const cardOverflow = await mobile.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
		assert.ok(cardOverflow <= 1, `mobile record view should not overflow, got ${cardOverflow}px`);
		assert.equal(await mobile.locator('.md-table-card code').first().textContent(), 'ca-demo');
		assert.equal(await mobile.locator('.md-table-card-summary').count(), 1);

		await mobile.setViewportSize({width: 320, height: 640});
		const compactMd = `| 节点 | 延迟 |\n|---|---|\n| 新加坡 | 38 ms |\n| 东京 | 52 ms |`;
		await mobile.evaluate(md => window.__setState(md, false), compactMd);
		await mobile.waitForSelector('.md-table-shell.is-compact');
		assert.equal(await mobile.locator('.md-table-bar').evaluate(el => getComputedStyle(el).opacity), '1');
		assert.equal(await mobile.locator('.md-table-search-btn').isVisible(), true);
		const narrowOverflow = await mobile.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
		assert.ok(narrowOverflow <= 1, `320px narrow phone should not overflow, got ${narrowOverflow}px`);
		await mobile.close();

		// 347 rows: every view stays inside the same bounds, and the search field stays usable at any width
		const many = ['| 节点 | 本周平均往返延迟 | 地区 | 月费 | 负责人 | 上次检查 | 备注 |', '|---|---:|---|---:|---|---|---|',
			...Array.from({length: 347}, (_, i) => `| 节点 ${i + 1} | ${(i * 37) % 347} ms | ${['东京', '新加坡', '柏林'][i % 3]} | ¥${20 + i % 60} | 林舟 | 2026-12-01 | 正常 |`)].join('\n');
		for (const [width, height] of [[1280, 800], [620, 800], [390, 844], [320, 640]]) {
			const touch = width < 600;
			const wide = await browser.newPage({viewport: {width, height}, hasTouch: touch});
			await wide.goto(`${base}/fixture`);
			await wide.evaluate(md => window.__setState(md, false), many);
			const long = wide.locator('.md-table-shell.is-long');
			await long.waitFor();
			const press = target => touch ? target.tap() : target.click();
			const input = long.locator('.md-table-filter-input');
			const view = name => long.locator(`.md-table-${name}`);
			const toolbar = await long.locator('.md-table-bar').evaluate(el => el.offsetHeight);
			const startSearch = async () => {
				if (touch) await press(view('search-btn'));
				assert.ok(await input.isVisible());
				assert.ok(await input.evaluate(el => el.clientWidth > 80), 'room to type after counts and sort controls');
			};
			const endSearch = async () => {
				if (touch) await press(view('finish'));
			};
			const steady = async (step, host) => {
				const now = await long.evaluate((el, host) => {
					const bar = el.querySelector('.md-table-bar'), body = el.querySelector(host);
					return {
						bar: bar.offsetHeight,
						spill: bar.scrollWidth > bar.clientWidth || document.documentElement.scrollWidth > innerWidth + 1,
						bounded: body.offsetHeight <= Math.min(560, innerHeight * .66) + 2 && body.scrollHeight > body.clientHeight,
					};
				}, host);
				assert.deepEqual(now, {bar: toolbar, spill: false, bounded: true}, `${width}px ${step}`);
			};
			await steady('table', '.md-table-scroll');
			await press(long.locator('thead th').nth(1));
			await startSearch();
			await input.fill('东京');
			await endSearch();
			await steady('sorted and filtered table', '.md-table-scroll');
			await long.evaluate(el => {
				window.rowChanges = new MutationObserver(() => { window.rowsMoved = true; });
				window.rowChanges.observe(el.querySelector('tbody'), {childList: true});
			});
			await press(view('view-btn'));
			assert.equal(await wide.evaluate(() => {
				window.rowChanges.disconnect();
				return Boolean(window.rowsMoved);
			}), false, 'switching views does not detach table rows');
			await steady('sorted and filtered records', '.md-table-cards');
			await startSearch();
			await press(long.getByRole('button', {name: '清空', exact: true}));
			await endSearch();
			assert.equal(await long.locator('.md-table-card').count(), 347);
			await steady('all records', '.md-table-cards');

			// Unfolding one record keeps the place; a new filter starts at the top
			await view('cards').evaluate(el => { el.scrollTop = 3000; });
			const expandedRow = await view('cards').evaluate(host => {
				const edge = host.getBoundingClientRect().top, sibling = host.firstElementChild;
				const button = [...host.querySelectorAll('.md-table-card-more')].find(el => el.getBoundingClientRect().top > edge + 40);
				button.click();
				if (host.firstElementChild !== sibling || document.activeElement !== button) return null;
				return button.closest('.md-table-card').dataset.rowIndex;
			});
			assert.ok(expandedRow, 'unfolding keeps sibling nodes and keyboard focus');
			assert.equal(await view('cards').evaluate(el => Math.round(el.scrollTop)), 3000);
			await press(view('chart-btn'));
			assert.equal(await view('cards').evaluate(el => el.childElementCount), 0);
			await press(view('view-btn'));
			assert.equal(await view('chart').evaluate(el => el.childElementCount), 0);
			assert.equal(await view('cards').evaluate(el => Math.round(el.scrollTop)), 3000);
			assert.equal(await view('cards').locator(`[data-row-index="${expandedRow}"] .md-table-card-more`).getAttribute('aria-expanded'), 'true');
			await startSearch();
			await input.fill('柏林');
			assert.equal(await view('cards').evaluate(el => el.scrollTop), 0);
			await input.fill('');
			await endSearch();

			await press(view('chart-btn'));
			await steady('bar chart', '.md-table-chart');
			await view('chart').evaluate(el => { el.scrollTop = 3000; });
			await press(view('chart-order'));
			assert.equal(await view('chart').evaluate(el => el.scrollTop), 0, 'a new order starts at its first bar');
			await steady('ordered bar chart', '.md-table-chart');
			await press(view('back-btn'));
			await steady('back to the table', '.md-table-scroll');
			await wide.close();
		}
	} finally {
		await browser.close();
		await close();
	}
});
