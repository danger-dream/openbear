import test from 'node:test';
import assert from 'node:assert/strict';
import {Window} from 'happy-dom';
import {renderMarkdown} from '../../references/rendererHarness.mjs';
import {analyzeTable, computeBarGeometry, parseCellValue, syncEnhancedTables, teardownEnhancedTables} from './markdownTableEnhance.js';

function mountMarkdown(md, {wrapperClass = 'answer-block', extraClass = 'answer-text', live = false, enhanceTables = 'auto', conversationUuid = 'source'} = {}) {
	const win = new Window({url: 'http://localhost/'});
	const doc = win.document;
	const outer = doc.createElement('div');
	outer.className = wrapperClass;
	if (conversationUuid) outer.dataset.mediaDraft = conversationUuid;
	const root = doc.createElement('div');
	root.className = `bear-md ${extraClass}`.trim();
	outer.appendChild(root);
	doc.body.appendChild(outer);

	const html = renderMarkdown(md, {live});
	root.innerHTML = html;
	// happy-dom implements table.rows, but not HTMLTableSectionElement.rows.
	for (const section of root.querySelectorAll('thead,tbody')) {
		if (!section.rows) Object.defineProperty(section, 'rows', {get: () => section.children});
	}
	if (!live) syncEnhancedTables(root, {enabled: enhanceTables});
	return {win, doc, outer, root};
}

test('parseCellValue and computeBarGeometry handle bytes, durations, negatives, currencies, dates and missing markers', () => {
	const kb = parseCellValue('800 KiB');
	const mb = parseCellValue('512 MiB');
	const gb = parseCellValue('1.2 GiB');
	assert.equal(kb.family, 'bytes');
	assert.equal(mb.family, 'bytes');
	assert.equal(gb.family, 'bytes');
	assert.ok(kb.value < mb.value && mb.value < gb.value);

	const ms = parseCellValue('350 ms');
	const sec = parseCellValue('1.2 s');
	assert.equal(ms.family, 'duration');
	assert.equal(sec.family, 'duration');
	assert.ok(ms.value < sec.value);

	const cny = parseCellValue('¥45/月');
	const negCny = parseCellValue('-¥12.5/月');
	const usd = parseCellValue('$12/月');
	assert.equal(cny.family, negCny.family);
	assert.equal(negCny.value, -12.5);
	assert.notEqual(cny.family, usd.family);

	assert.equal(parseCellValue('—').kind, 'missing');
	assert.equal(parseCellValue('N/A').kind, 'missing');
	assert.equal(parseCellValue('2026-12-24').family, 'date');

	const geo = computeBarGeometry([-15, 30, 0]);
	assert.equal(geo.hasNegative, true);
	assert.equal(geo.span, 45);
	assert.ok(Math.abs(geo.zeroPct - (15 / 45) * 100) < 0.01);
});

test('refuses enhancement for streaming, non-answer containers, code blocks, blockquotes and grouped blank tables', () => {
	const normalMd = `| 节点 | 延迟 |\n|---|---|\n| 新加坡 | 38 ms |\n| 东京 | 52 ms |`;

	const streaming = mountMarkdown(normalMd, {live: true});
	assert.equal(streaming.root.querySelector('.md-table-shell'), null);
	streaming.win.close();

	const reasoning = mountMarkdown(normalMd, {wrapperClass: 'reasoning-body', extraClass: ''});
	assert.equal(reasoning.root.querySelector('.md-table-shell'), null);
	reasoning.win.close();

	const userMsg = mountMarkdown(normalMd, {wrapperClass: 'message-user', extraClass: ''});
	assert.equal(userMsg.root.querySelector('.md-table-shell'), null);
	userMsg.win.close();

	const codeAndQuoteMd = [
		'```markdown',
		'| 节点 | 延迟 |',
		'|---|---|',
		'| 新加坡 | 38 ms |',
		'| 东京 | 52 ms |',
		'```',
		'',
		'> | 节点 | 延迟 |',
		'> |---|---|',
		'> | 新加坡 | 38 ms |',
		'> | 东京 | 52 ms |',
	].join('\n');
	const quoted = mountMarkdown(codeAndQuoteMd);
	assert.equal(quoted.root.querySelector('.md-table-shell'), null);
	quoted.win.close();

	const groupedMd = [
		'| 区域 | 节点 | 延迟 |',
		'|---|---|---|',
		'| 华东 | 上海 | 12 ms |',
		'|  | 杭州 | 15 ms |',
		'| 华南 | 深圳 | 24 ms |',
	].join('\n');
	const grouped = mountMarkdown(groupedMd);
	assert.equal(grouped.root.querySelector('.md-table-shell'), null);
	assert.equal(analyzeTable(grouped.root.querySelector('table')).reason, 'grouped_blanks');
	grouped.win.close();
});

test('a table with no transcript or a replaced transcript cannot target another draft or save', () => {
	const md = '| 节点 | 延迟 |\n|---|---|\n| 新加坡 | 38 ms |\n| 东京 | 52 ms |';
	const detached = mountMarkdown(md, {conversationUuid: ''});
	assert.equal(detached.root.querySelector('.md-table-save-btn, .md-table-selection-bar .md-table-btn-primary'), null);
	assert.ok(detached.root.querySelector('.md-table-copy-btn'));
	detached.win.close();

	const {win, root, outer, doc} = mountMarkdown(md);
	const events = [];
	for (const kind of ['draft', 'save']) win.addEventListener(`openbear:table-${kind}`, e => events.push(e));
	root.querySelector('.md-table-row-data').click();
	const tryBoth = () => {
		root.querySelector('.md-table-selection-bar .md-table-btn-primary').click();
		root.querySelector('.md-table-save-btn').click();
	};
	outer.dataset.mediaDraft = 'different';
	tryBoth();
	const moved = doc.createElement('div');
	moved.dataset.mediaDraft = 'source';
	doc.body.append(moved);
	moved.append(root);
	tryBoth();
	assert.equal(events.length, 0);
	win.close();
});

test('compact tables share one toolbar and expose each available view directly', () => {
	const compactMd = `| 节点 | 延迟 |\n|---|---|\n| 新加坡 | 38 ms |\n| 东京 | 52 ms |`;
	const {win, root} = mountMarkdown(compactMd);
	const shell = root.querySelector('.md-table-shell');
	assert.ok(shell.classList.contains('is-compact'));
	assert.equal(shell.classList.contains('is-engaged'), false);
	const bar = shell.querySelector('.md-table-bar');
	assert.equal(bar.querySelector('.md-table-count').textContent, '2 条');
	const modes = [...bar.querySelectorAll('.md-table-modes button')];
	assert.deepEqual(modes.map(b => b.textContent), ['表格', '逐条', '条形图']);
	const active = () => modes.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent);
	assert.deepEqual(active(), ['表格']);
	assert.equal(bar.querySelector('.md-table-save-btn').textContent, '存为内应用');
	assert.equal(shell.querySelector('.md-table-chart-bar').hidden, true);
	modes[1].click();
	assert.deepEqual(active(), ['逐条']);
	modes[1].click();
	assert.deepEqual(active(), ['逐条']);
	modes[2].click();
	assert.deepEqual(active(), ['条形图']);
	assert.equal(shell.querySelector('.md-table-chart-bar').hidden, false);
	modes[0].click();
	assert.deepEqual(active(), ['表格']);
	assert.equal(shell.querySelector('.md-table-chart-bar').hidden, true);
	win.close();
});

test('sorts convertible units, refuses incompatible mixed units, pins summary rows, supports keyboard and restores cleanly', () => {
	const md = [
		'| 目录 | 占用 | 耗时 | 费用 | 文档 |',
		'|---|---|---|---|---|',
		'| `/var/log` | 512 MiB | 1.2 s | ¥45 | [日志说明](https://example.com/log) |',
		'| `/opt/data` | 1.8 GiB | 280 ms | $12 | [数据说明](https://example.com/data) |',
		'| `/tmp` | 800 KiB | — | ¥10 | `cache` |',
		'| **合计** | **2.3 GiB** | **1.48 s** | — | 3 项 |',
	].join('\n');

	const {win, root} = mountMarkdown(md);
	const shell = root.querySelector('.md-table-shell');
	assert.ok(shell);

	const ths = Array.from(shell.querySelectorAll('thead th'));
	assert.deepEqual(ths.map(th => th.textContent), ['目录', '占用', '耗时', '费用', '文档']);
	assert.equal(ths[3].classList.contains('md-table-th-sortable'), false);
	assert.equal(ths[3].dataset.mdSortReason, 'mixed_units');

	ths[1].click();
	assert.equal(shell.classList.contains('is-engaged'), true);
	let rows = Array.from(shell.querySelectorAll('tbody tr'));
	assert.deepEqual(rows.map(r => r.cells[0].textContent.trim()), ['/tmp', '/var/log', '/opt/data', '合计']);
	assert.equal(rows[3].classList.contains('md-table-row-summary'), true);
	assert.equal(rows[1].querySelector('a[href="https://example.com/log"]')?.textContent, '日志说明');
	assert.equal(rows[0].querySelector('code')?.textContent, '/tmp');

	// Keyboard row selection with Enter
	rows[0].dispatchEvent(new win.KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
	assert.equal(rows[0].getAttribute('aria-selected'), 'true');
	assert.equal(shell.querySelector('.md-table-selection-bar').hidden, false);

	ths[2].click();
	rows = Array.from(shell.querySelectorAll('tbody tr'));
	assert.deepEqual(rows.map(r => r.cells[0].textContent.trim()), ['/opt/data', '/var/log', '/tmp', '合计']);

	// Search in place. Escape clears a query before it dismisses the field.
	const search = shell.querySelector('.md-table-search-btn');
	search.click();
	assert.equal(search.getAttribute('aria-expanded'), 'true');
	const input = shell.querySelector('.md-table-filter-input');
	input.value = 'opt';
	input.dispatchEvent(new win.Event('input'));
	const visibleData = Array.from(shell.querySelectorAll('tbody tr.md-table-row-data:not(.md-table-row-hidden)'));
	assert.deepEqual(visibleData.map(r => r.cells[0].textContent.trim()), ['/opt/data']);
	assert.equal(shell.querySelector('tbody tr.md-table-row-summary').classList.contains('md-table-row-hidden'), false);

	input.dispatchEvent(new win.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
	assert.equal(input.value, '');
	input.dispatchEvent(new win.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
	assert.equal(search.getAttribute('aria-expanded'), 'false');

	teardownEnhancedTables(root);
	assert.equal(root.querySelector('.md-table-shell'), null);
	const restored = Array.from(root.querySelectorAll('tbody tr'));
	assert.deepEqual(restored.map(r => r.cells[0].textContent.trim()), ['/var/log', '/opt/data', '/tmp', '合计']);
	assert.equal(restored[0].hasAttribute('tabindex'), false);
	win.close();
});

test('provides on-demand bar chart with units, negatives, single sort indicator, single-click table return and selection', () => {
	const md = [
		'| 服务 | 占用 | 环比变化 | 费用 | 备注 |',
		'|---|---|---|---|---|',
		'| `ovh` | 512 MiB | -15.0% | ¥45 | 清理后下降 |',
		'| `sg` | 1.8 GiB | +30.0% | $12 | 正常增长 |',
		'| `jp` | 800 KiB | — | ¥60 | 缺测 |',
		'| **总计** | **2.3 GiB** | **+15.0%** | — | 3 项 |',
	].join('\n');

	const {win, root} = mountMarkdown(md);
	const shell = root.querySelector('.md-table-shell');
	const draftEvents = [];
	win.addEventListener('openbear:table-draft', e => draftEvents.push(e.detail));

	const chartBtn = shell.querySelector('.md-table-chart-btn');
	assert.equal(chartBtn.hidden, false);
	chartBtn.click();

	// Top bar offers direct single-click return to table from chart mode
	assert.equal(shell.querySelector('.md-table-back-btn').hidden, false);
	assert.equal(shell.querySelector('.md-table-back-btn').textContent, '表格');

	const colChips = Array.from(shell.querySelectorAll('.md-table-chart-cols .md-table-chip')).map(el => el.textContent);
	assert.deepEqual(colChips, ['占用', '环比变化']);

	// Sorting in chart mode does not duplicate sort pill in the top bar
	shell.querySelector('.md-table-chart-order').click();
	assert.equal(shell.querySelector('.md-table-chart-order').textContent, '从大到小');
	assert.equal(shell.querySelector('.md-table-pill').hidden, true);
	// Reset back to original order
	shell.querySelector('.md-table-chart-order').click();
	shell.querySelector('.md-table-chart-order').click();

	const names = Array.from(shell.querySelectorAll('.md-table-chart-name')).map(el => el.textContent.trim());
	const vals = Array.from(shell.querySelectorAll('.md-table-chart-value')).map(el => el.textContent.trim());
	assert.deepEqual(names, ['ovh', 'sg', 'jp']);
	assert.deepEqual(vals, ['512 MiB', '1.8 GiB', '800 KiB']);
	assert.equal(shell.querySelector('.md-table-chart-summary-label').textContent, '总计');
	assert.equal(shell.querySelector('.md-table-chart-summary-value').textContent, '2.3 GiB');

	const widths = Array.from(shell.querySelectorAll('.md-table-chart-fill')).map(el => parseFloat(el.style.width));
	assert.ok(widths[1] > widths[0] && widths[0] > widths[2], `expected sg > ovh > jp widths, got ${widths}`);

	shell.querySelectorAll('.md-table-chart-cols .md-table-chip')[1].click();
	assert.ok(shell.querySelector('.md-table-chart-zero'), 'zero axis rendered for negative values');
	const negFill = shell.querySelector('.md-table-chart-row:first-child .md-table-chart-fill');
	assert.equal(negFill.classList.contains('is-negative'), true);
	assert.equal(shell.querySelector('.md-table-chart-row:nth-child(3) .md-table-chart-fill'), null);

	shell.querySelector('.md-table-chart-row').click();
	assert.equal(shell.querySelector('.md-table-selection-bar').hidden, false);
	shell.querySelector('.md-table-selection-bar .md-table-btn-primary').click();
	assert.equal(draftEvents.length, 1);
	assert.equal(draftEvents[0].rows[0][0], 'ovh');

	// Clicking the 表格 tab returns directly to table and keeps selection
	shell.querySelector('.md-table-back-btn').click();
	assert.equal(shell.querySelector('.md-table-scroll').hidden, false);
	assert.equal(shell.querySelector('tbody tr.md-table-row-selected td')?.textContent.trim(), 'ovh');
	win.close();
});

test('supports on-demand record list with links/code, explicit row draft event and openbear:table-save event', () => {
	const md = [
		'| 服务 | 入口 | 延迟 | 丢包 | 协议 | 说明 | 链接 |',
		'|---|---|---|---|---|---|---|',
		'| BWH | 洛杉矶 | 168 ms | 18% | `tcp` | 晚高峰存在明显丢包并触发两次回源超时 | [监控](https://example.com/bwh) |',
		'| VMISS | 东京 | 52 ms | 0% | `quic` | 链路稳定 | [监控](https://example.com/vmiss) |',
	].join('\n');

	const {win, root} = mountMarkdown(md);
	const shell = root.querySelector('.md-table-shell');

	const savedEvents = [];
	const draftEvents = [];
	win.addEventListener('openbear:table-save', e => savedEvents.push(e.detail));
	win.addEventListener('openbear:table-draft', e => draftEvents.push(e.detail));

	shell.querySelector('.md-table-view-btn').click();
	assert.equal(shell.querySelector('.md-table-scroll').hidden, true);
	const cards = Array.from(shell.querySelectorAll('.md-table-card'));
	assert.equal(cards.length, 2);
	assert.equal(cards[0].querySelector('code')?.textContent, 'tcp');

	const moreBtn = cards[0].querySelector('.md-table-card-more');
	assert.ok(moreBtn);
	moreBtn.click();
	assert.equal(shell.querySelector('.md-table-card a[href="https://example.com/bwh"]')?.textContent, '监控');

	shell.querySelector('.md-table-card').click();
	const selBar = shell.querySelector('.md-table-selection-bar');
	assert.equal(selBar.hidden, false);
	selBar.querySelector('.md-table-btn-primary').click();
	assert.equal(draftEvents.length, 1);
	assert.equal(draftEvents[0].conversationUuid, 'source');
	assert.deepEqual(draftEvents[0].headers, ['服务', '入口', '延迟', '丢包', '协议', '说明', '链接']);
	assert.equal(draftEvents[0].rows[0][0], 'BWH');
	assert.match(draftEvents[0].text, /服务：BWH/);

	shell.querySelector('.md-table-save-btn').click();
	assert.equal(savedEvents.length, 1);
	assert.equal(savedEvents[0].conversationUuid, 'source');
	assert.deepEqual(savedEvents[0].headers, ['服务', '入口', '延迟', '丢包', '协议', '说明', '链接']);
	assert.equal(savedEvents[0].rows.length, 2);
	assert.equal(savedEvents[0].rows[1][0], 'VMISS');

	win.close();
});
