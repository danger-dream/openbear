import {copyTextToClipboard} from "../../utils/clipboard.js";
import {parseCellValue} from '../../tableValues.js';
export {parseCellValue};

const SUMMARY_RE = /^(?:合计|总计|汇总|小计|平均|均值|total|subtotal|sum|average|avg)(?:[\s:：()（）【】[\]]|$)/i;
const DITTO_RE = /^(?:〃|″|"|同上|同前|略)$/;
const INDEX_HEADER_RE = /^(?:序号|编号|排名|#|no\.?|id)$/i;

const collator = new Intl.Collator("zh-CN", {numeric: true, sensitivity: "base"});
const mountedMap = new WeakMap();

export function cellText(cell) {
	return String(cell?.textContent || "").replace(/\s+/g, " ").trim();
}

export function isSummaryRow(cells) {
	if (!cells.length) return false;
	const first = cellText(cells[0]);
	return Boolean(first && SUMMARY_RE.test(first));
}

export function analyzeTable(table) {
	if (!table || table.tagName !== "TABLE") return {eligible: false, reason: "not_table"};
	if (table.closest("pre, code, blockquote, .md-code-block")) return {eligible: false, reason: "code_or_quote"};

	const thead = table.tHead || table.querySelector("thead");
	const tbody = table.tBodies?.[0] || table.querySelector("tbody");
	if (!thead || !tbody) return {eligible: false, reason: "missing_sections"};

	const headRows = Array.from(thead.rows || []);
	if (headRows.length !== 1) return {eligible: false, reason: "multi_header"};
	const headers = Array.from(headRows[0].cells || []);
	if (headers.length < 2) return {eligible: false, reason: "too_few_cols"};
	if (headers.some(cell => (cell.colSpan || 1) > 1 || (cell.rowSpan || 1) > 1)) {
		return {eligible: false, reason: "merged_cells"};
	}

	const bodyRows = Array.from(tbody.rows || []);
	if (bodyRows.length < 2) return {eligible: false, reason: "too_few_rows"};

	const colCount = headers.length;
	for (const row of bodyRows) {
		if (row.cells.length !== colCount) return {eligible: false, reason: "ragged_rows"};
		for (const cell of row.cells) {
			if ((cell.colSpan || 1) > 1 || (cell.rowSpan || 1) > 1) return {eligible: false, reason: "merged_cells"};
		}
	}

	const summaryIndices = new Set();
	for (let i = bodyRows.length - 1; i >= Math.max(1, bodyRows.length - 2); i--) {
		if (isSummaryRow(bodyRows[i].cells)) summaryIndices.add(i);
		else break;
	}
	const dataRowIndices = bodyRows.map((_, i) => i).filter(i => !summaryIndices.has(i));
	if (dataRowIndices.length < 2) return {eligible: false, reason: "too_few_data_rows"};

	const parsedMatrix = bodyRows.map(row => Array.from(row.cells, cell => parseCellValue(cell.textContent)));
	for (const idx of dataRowIndices) {
		const [first, ...rest] = parsedMatrix[idx];
		const firstEmpty = !first.text || DITTO_RE.test(first.text);
		const restNonEmpty = rest.some(cell => cell.text);
		if ((firstEmpty && restNonEmpty) || (first.text && !restNonEmpty)) {
			return {eligible: false, reason: "grouped_blanks"};
		}
	}

	const columns = headers.map((th, colIdx) => {
		const headerText = cellText(th);
		const parsed = dataRowIndices.map(rowIdx => parsedMatrix[rowIdx][colIdx]);
		const nonMissing = parsed.filter(item => item.kind !== "missing");
		if (!nonMissing.length) return {index: colIdx, label: headerText, sortable: false, chartable: false, reason: "empty"};
		const distinctTexts = new Set(nonMissing.map(item => item.text));
		const canSort = distinctTexts.size > 1;

		const numericItems = nonMissing.filter(item => item.kind === "numeric");
		const families = new Set(numericItems.map(item => item.family));
		const nonNumericCount = nonMissing.length - numericItems.length;

		if (families.size > 1) {
			return {index: colIdx, label: headerText, sortable: false, chartable: false, mode: "mixed", reason: "mixed_units"};
		}
		if (numericItems.length > 0 && numericItems.length >= nonNumericCount) {
			const family = [...families][0];
			const values = numericItems.map(item => item.value);
			const hasMagnitude = values.some(v => v !== 0);
			const isIndexCol = colIdx === 0 && family === "number" && INDEX_HEADER_RE.test(headerText);
			const chartable = family !== "date" && numericItems.length >= 2 && hasMagnitude && !isIndexCol;
			return {index: colIdx, label: headerText, sortable: canSort, chartable, mode: "numeric", family};
		}
		return {index: colIdx, label: headerText, sortable: canSort, chartable: false, mode: "text"};
	});

	const chartColumns = columns.filter(col => col.chartable).map(col => col.index);
	const isCompactTable = dataRowIndices.length <= 3 && headers.length <= 3 && !summaryIndices.size;

	return {
		eligible: true,
		headers: headers.map(cellText),
		headerCells: headers,
		bodyRows,
		dataRowIndices,
		summaryIndices,
		hasGroupedBlanks: false,
		parsedMatrix,
		sortable: true,
		columns,
		chartColumns,
		isCompactTable,
	};
}

export function compareParsedValues(a, b, mode, dir) {
	const factor = dir === "desc" ? -1 : 1;
	const aMiss = a.kind === "missing";
	const bMiss = b.kind === "missing";
	if (aMiss && bMiss) return 0;
	if (aMiss) return 1;
	if (bMiss) return -1;

	if (mode === "numeric") {
		const aNum = a.kind === "numeric";
		const bNum = b.kind === "numeric";
		if (aNum && bNum) return (a.value - b.value) * factor;
		if (aNum) return -1;
		if (bNum) return 1;
		return collator.compare(a.text, b.text) * factor;
	}
	return collator.compare(a.text, b.text) * factor;
}

export function computeBarGeometry(values) {
	const nums = values.filter(v => Number.isFinite(v));
	if (!nums.length) return {min: 0, max: 0, span: 0, zeroPct: 0, hasNegative: false};
	const min = Math.min(0, ...nums);
	const max = Math.max(0, ...nums);
	const span = max - min;
	const hasNegative = min < 0;
	const zeroPct = span > 0 ? (-min / span) * 100 : 0;
	return {min, max, span, zeroPct, hasNegative};
}

export function shouldEnhanceRoot(root, explicitFlag) {
	if (!root) return false;
	if (explicitFlag === false) return false;
	if (explicitFlag === true) return true;
	if (explicitFlag !== "auto" && explicitFlag !== undefined) return false;
	if (root.closest?.(".reasoning-body, .answer-is-error")) return false;
	if (root.classList?.contains("answer-text")) return true;
	return Boolean(root.closest?.(".answer-block"));
}

function formatDraftText(headers, selectedRows) {
	const lines = selectedRows.map(cells =>
		headers.map((h, i) => `${h}：${cells[i] || "—"}`).join(" · "),
	);
	return lines.length === 1 ? `参考这一行：${lines[0]}` : `参考以下 ${lines.length} 行：\n${lines.map(line => `- ${line}`).join("\n")}`;
}

function createEl(doc, tag, className, text) {
	const el = doc.createElement(tag);
	if (className) el.className = className;
	if (text !== undefined) el.textContent = text;
	return el;
}

const tableIcons = {
	copy: '<rect x="8" y="8" width="13" height="13" rx="2.5"/><path d="M16 5.5V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h.5"/>',
	check: '<path d="m5 12 4 4L19 6" stroke-width="2.4"/>',
	grid: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 10v10"/>',
	card: '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h4M7 17.5h4"/>',
	chart: '<path d="M4 3v18M8 6h10M8 12h13M8 18h6" stroke-width="2.3"/>',
	search: '<circle cx="10.5" cy="10.5" r="7.2"/><path d="m16 16 5 5"/>',
	save: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M17.5 14v7M14 17.5h7"/>',
	reset: '<path d="M3 5v6h6M3.5 10.5A8.5 8.5 0 1 1 6 18"/>',
	x: '<path d="m6 6 12 12M18 6 6 18"/>'
};

function tableIcon(doc, name) {
	const icon = createEl(doc, "span", "md-table-icon");
	icon.setAttribute("aria-hidden", "true");
	icon.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${tableIcons[name]}</svg>`;
	return icon;
}

function tableButton(doc, className, label, icon) {
	const button = createEl(doc, "button", `md-table-btn ${className}`);
	button.type = "button";
	button.title = label;
	button.setAttribute("aria-label", label);
	if (icon) button.append(tableIcon(doc, icon));
	button.append(createEl(doc, "span", "md-table-caption", label));
	return button;
}

export function markdownForTable(headerCells, rows) {
	// markdown-it unescapes pipes inside table cells, including code spans.
	const source = cell => (cell.dataset.mdSource ?? cell.textContent ?? "").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
	const line = values => `| ${values.join(" | ")} |`;
	const align = {left: ":---", center: ":---:", right: "---:"};
	return [
		line(Array.from(headerCells, source)),
		line(Array.from(headerCells, th => align[th.style.textAlign] || "---")),
		...Array.from(rows, row => line(Array.from(row.cells, source))),
	].join("\n");
}

function tableCopyControl(doc, headerCells, currentRows) {
	const button = tableButton(doc, "md-table-copy-btn", "复制表格为 Markdown", "copy");
	const status = createEl(doc, "span", "md-table-copy-status");
	status.setAttribute("role", "status");
	button.append(status);
	let timer, busy = false, disposed = false;
	function reset() {
		delete button.dataset.result;
		status.textContent = "";
		button.firstElementChild.replaceWith(tableIcon(doc, "copy"));
	}
	async function copy() {
		if (busy) return;
		busy = true;
		clearTimeout(timer);
		let copied = false;
		try {
			copied = await copyTextToClipboard(markdownForTable(headerCells, currentRows()));
		} catch { /* Clipboard access can be denied. */ }
		busy = false;
		if (disposed) return;
		button.dataset.result = copied ? "success" : "error";
		button.firstElementChild.replaceWith(tableIcon(doc, copied ? "check" : "x"));
		status.textContent = copied ? "已复制" : "复制失败";
		timer = setTimeout(reset, 1600);
	}
	button.addEventListener("click", copy);
	return {button, teardown() {
		disposed = true;
		clearTimeout(timer);
		button.removeEventListener("click", copy);
		button.remove();
	}};
}

function simpleTableCopy(wrap, table) {
	const headers = table.tHead?.rows?.[0]?.cells;
	if (!headers?.length) return;
	const control = tableCopyControl(wrap.ownerDocument, headers, () => table.tBodies[0]?.rows || []);
	const bar = createEl(wrap.ownerDocument, "div", "md-table-copy-bar");
	bar.append(control.button);
	wrap.before(bar);
	return {teardown() { control.teardown(); bar.remove(); }};
}

function cloneCellContent(target, cell) {
	for (const child of Array.from(cell.childNodes)) target.appendChild(child.cloneNode(true));
}

function isInteractiveTarget(target) {
	return Boolean(target?.closest?.("a, button, input, select, textarea, [data-reference]"));
}

function enhanceOneTable(scrollWrap, analysis) {
	const doc = scrollWrap.ownerDocument;
	const win = doc.defaultView || globalThis;
	const table = scrollWrap.querySelector(":scope > table");
	const tbody = table.tBodies[0];
	const {headers, headerCells, bodyRows, dataRowIndices, summaryIndices, columns, chartColumns, isCompactTable} = analysis;

	const {parsedMatrix} = analysis;
	const rowSearchText = parsedMatrix.map(row => row.map(cell => cell.text).join(" ").toLowerCase());
	const viewRows = new Map();

	const state = {
		query: "",
		searchOpen: false,
		sortCol: -1,
		sortDir: "none", // none | asc | desc
		viewMode: "table", // table | cards | chart
		chartCol: chartColumns.length ? chartColumns[0] : -1,
		selected: new Set(),
		expandedCards: new Set(),
	};

	// Bind both actions to the transcript that rendered this answer, not to the
	// navigation selection (the page assistant may be open alongside it).
	const timeline = scrollWrap.closest("[data-media-draft]");
	const conversationUuid = timeline?.dataset.mediaDraft;
	const shell = createEl(doc, "div", "md-table-shell");
	function dispatchTableAction(type, detail) {
		if (!conversationUuid || !shell.isConnected || shell.closest("[data-media-draft]") !== timeline
			|| timeline.dataset.mediaDraft !== conversationUuid || shell.closest("[inert]")) return;
		shell.dispatchEvent(new win.CustomEvent(type, {
			bubbles: true, detail: {conversationUuid, headers: [...headers], ...detail},
		}));
	}

	shell.classList.toggle("is-long", dataRowIndices.length >= 8);
	shell.classList.toggle("is-compact", isCompactTable);
	shell.classList.toggle("is-pair", headers.length === 2);
	shell.classList.toggle("is-wide", headers.length > 4);
	shell.dataset.mdTableEnhanced = "1";

	const bar = createEl(doc, "div", "md-table-bar");
	bar.setAttribute("role", "group");
	bar.setAttribute("aria-label", "表格工具");
	const modes = createEl(doc, "div", "md-table-modes");
	const tableBtn = tableButton(doc, "md-table-back-btn", "表格", "grid");
	const viewBtn = tableButton(doc, "md-table-view-btn", "逐条", "card");
	viewBtn.title = "逐条查看";
	const chartBtn = tableButton(doc, "md-table-chart-btn", "条形图", "chart");
	chartBtn.hidden = !chartColumns.length;
	modes.append(tableBtn, viewBtn, chartBtn);

	const countBadge = createEl(doc, "span", "md-table-count");
	countBadge.setAttribute("aria-live", "polite");
	countBadge.title = summaryIndices.size ? "数据条数不含汇总行" : "";
	const sortPill = tableButton(doc, "md-table-pill", "恢复原顺序", "reset");
	const search = createEl(doc, "div", "md-table-search");
	const searchBtn = tableButton(doc, "md-table-search-btn", "查找表格内容", "search");
	searchBtn.setAttribute("aria-expanded", "false");
	const filterInput = createEl(doc, "input", "md-table-filter-input");
	filterInput.type = "search";
	filterInput.placeholder = "查找表格";
	filterInput.setAttribute("aria-label", "查找表格内容");
	filterInput.maxLength = 120;
	const clearFilterBtn = tableButton(doc, "md-table-clear", "清空", "x");
	const finishBtn = tableButton(doc, "md-table-finish", "完成");
	const copy = tableCopyControl(doc, headerCells, () => {
		const {matched, summaries, filtering} = visibleOrder();
		// The pinned total describes the original table, not a subset.
		const indices = state.selected.size ? matched.filter(idx => state.selected.has(idx))
			: filtering ? matched : [...matched, ...summaries];
		return indices.map(idx => bodyRows[idx]);
	});
	const saveBtn = tableButton(doc, "md-table-save-btn", "存为内应用", "save");
	search.append(tableIcon(doc, "search"), filterInput, clearFilterBtn);
	bar.append(modes, countBadge, sortPill, search, searchBtn, finishBtn, copy.button);
	if (conversationUuid && !conversationUuid.startsWith('local:')) bar.append(saveBtn);

	// Bar chart column & order shelf (single source of sort control in chart mode)
	const chartBar = createEl(doc, "div", "md-table-chart-bar");
	chartBar.hidden = true;
	const chartColsWrap = createEl(doc, "div", "md-table-chart-cols");
	const chartColBtns = new Map();
	for (const colIdx of chartColumns) {
		const btn = createEl(doc, "button", "md-table-chip", headers[colIdx]);
		btn.type = "button";
		btn.dataset.chartCol = String(colIdx);
		chartColBtns.set(colIdx, btn);
		chartColsWrap.append(btn);
	}
	const chartOrderBtn = createEl(doc, "button", "md-table-btn md-table-chart-order", "原顺序");
	chartOrderBtn.type = "button";
	chartOrderBtn.title = "切换原顺序 / 从大到小 / 从小到大";
	chartBar.append(chartColsWrap, chartOrderBtn);

	const emptyNotice = createEl(doc, "div", "md-table-empty", "没有匹配的行，试试其他关键词");
	emptyNotice.hidden = true;

	const cardsHost = createEl(doc, "div", "md-table-cards");
	cardsHost.hidden = true;

	const chartHost = createEl(doc, "div", "md-table-chart");
	chartHost.hidden = true;

	// Selection strip appears below the table only when at least one row is chosen
	const selectionBar = createEl(doc, "div", "md-table-selection-bar");
	selectionBar.hidden = true;
	const selectionLabel = createEl(doc, "span", "md-table-selection-label");
	const selectionActions = createEl(doc, "div", "md-table-selection-actions");
	const clearSelBtn = createEl(doc, "button", "md-table-btn", "取消选择");
	clearSelBtn.type = "button";
	const draftBtn = createEl(doc, "button", "md-table-btn md-table-btn-primary", "带入聊天");
	draftBtn.type = "button";
	draftBtn.title = "把选中的行放进输入框";
	selectionActions.append(clearSelBtn);
	if (conversationUuid) selectionActions.append(draftBtn);
	selectionBar.append(selectionLabel, selectionActions);

	scrollWrap.parentNode.insertBefore(shell, scrollWrap);
	shell.append(bar, chartBar, scrollWrap, cardsHost, chartHost, emptyNotice, selectionBar);

	for (const idx of summaryIndices) {
		bodyRows[idx].classList.add("md-table-row-summary");
		bodyRows[idx].dataset.mdTableSummary = "1";
	}

	const headerHandlers = [];
	headerCells.forEach((th, colIdx) => {
		const col = columns[colIdx];
		if (col.sortable) {
			th.classList.add("md-table-th-sortable");
			th.setAttribute("tabindex", "0");
			th.setAttribute("role", "button");
			th.setAttribute("aria-sort", "none");
			th.dataset.mdSortCol = String(colIdx);
			const toggleSort = () => {
				if (state.sortCol !== colIdx) {
					state.sortCol = colIdx;
					state.sortDir = "asc";
				} else if (state.sortDir === "asc") {
					state.sortDir = "desc";
				} else {
					state.sortCol = -1;
					state.sortDir = "none";
				}
				applyView();
			};
			const onClick = () => toggleSort();
			const onKey = (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					toggleSort();
				}
			};
			th.addEventListener("click", onClick);
			th.addEventListener("keydown", onKey);
			headerHandlers.push({th, onClick, onKey});
		} else if (col.reason === "mixed_units") {
			th.dataset.mdSortReason = "mixed_units";
			th.title = "该列包含不同单位，不自动按数值排序";
		}
	});

	const rowHandlers = [];
	for (const idx of dataRowIndices) {
		const tr = bodyRows[idx];
		tr.classList.add("md-table-row-data");
		tr.setAttribute("tabindex", "0");
		tr.setAttribute("aria-selected", "false");
		const onRowClick = (e) => {
			if (isInteractiveTarget(e.target)) return;
			const sel = win.getSelection?.();
			if (sel && !sel.isCollapsed && sel.toString().trim()) return;
			toggleSelection(idx);
		};
		const onRowKey = (e) => {
			if (isInteractiveTarget(e.target)) return;
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggleSelection(idx);
			}
		};
		tr.addEventListener("click", onRowClick);
		tr.addEventListener("keydown", onRowKey);
		rowHandlers.push({tr, onRowClick, onRowKey});
	}

	function toggleSelection(idx) {
		if (state.selected.has(idx)) state.selected.delete(idx);
		else state.selected.add(idx);
		applySelectionUi(idx);
	}

	function visibleOrder() {
		const needle = state.query.trim().toLowerCase();
		const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
		const matched = dataRowIndices.filter(idx => !tokens.length || tokens.every(t => rowSearchText[idx].includes(t)));
		if (state.sortCol >= 0 && state.sortDir !== "none") {
			const col = columns[state.sortCol];
			matched.sort((a, b) => {
				const cmp = compareParsedValues(parsedMatrix[a][state.sortCol], parsedMatrix[b][state.sortCol], col.mode, state.sortDir);
				return cmp !== 0 ? cmp : a - b;
			});
		}
		const summaries = [...summaryIndices].sort((a, b) => a - b);
		return {matched, summaries, filtering: tokens.length > 0};
	}

	function wireSelectableItem(el, idx) {
		viewRows.set(idx, el);
		el.setAttribute("tabindex", "0");
		el.setAttribute("aria-selected", String(state.selected.has(idx)));
		el.addEventListener("click", (e) => {
			if (isInteractiveTarget(e.target)) return;
			const sel = win.getSelection?.();
			if (sel && !sel.isCollapsed && sel.toString().trim()) return;
			toggleSelection(idx);
		});
		el.addEventListener("keydown", (e) => {
			if (isInteractiveTarget(e.target)) return;
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggleSelection(idx);
			}
		});
	}

	function renderCards({matched, summaries, filtering}) {
		cardsHost.replaceChildren();
		const visibleCols = 4;

		for (const idx of matched) {
			const row = bodyRows[idx];
			const card = createEl(doc, "article", "md-table-card");
			if (state.selected.has(idx)) card.classList.add("is-selected");
			card.dataset.rowIndex = String(idx);

			const head = createEl(doc, "div", "md-table-card-head");
			const title = createEl(doc, "div", "md-table-card-title");
			cloneCellContent(title, row.cells[0]);
			const badge = createEl(doc, "span", "md-table-card-index", `#${idx + 1}`);
			head.append(title, badge);
			card.append(head);

			const dl = createEl(doc, "dl", "md-table-card-fields");
			const extraCount = headers.length - 1 - visibleCols;
			const isExpanded = state.expandedCards.has(idx);
			function appendField(c) {
				const field = createEl(doc, "div", "md-table-card-field");
				const textLen = parsedMatrix[idx][c].text.length;
				if (textLen > 24) field.classList.add("is-long");
				const dt = createEl(doc, "dt", "", headers[c]);
				const dd = createEl(doc, "dd");
				cloneCellContent(dd, row.cells[c]);
				field.append(dt, dd);
				dl.append(field);
			}
			const endCol = extraCount > 0 && !isExpanded ? 1 + visibleCols : headers.length;
			for (let c = 1; c < endCol; c++) appendField(c);
			card.append(dl);

			if (extraCount > 0) {
				const moreBtn = createEl(doc, "button", "md-table-card-more", isExpanded ? "收起详情" : `展开其余 ${extraCount} 项`);
				moreBtn.type = "button";
				moreBtn.setAttribute("aria-expanded", String(isExpanded));
				moreBtn.addEventListener("click", (e) => {
					e.stopPropagation();
					const expand = !state.expandedCards.has(idx);
					if (expand) {
						state.expandedCards.add(idx);
						for (let c = 1 + visibleCols; c < headers.length; c++) appendField(c);
					} else {
						state.expandedCards.delete(idx);
						while (dl.childElementCount > visibleCols) dl.lastElementChild.remove();
					}
					moreBtn.textContent = expand ? "收起详情" : `展开其余 ${extraCount} 项`;
					moreBtn.setAttribute("aria-expanded", String(expand));
					moreBtn.focus({preventScroll: true});
				});
				card.append(moreBtn);
			}

			wireSelectableItem(card, idx);
			cardsHost.append(card);
		}

		if (matched.length && summaries.length) {
			for (const idx of summaries) {
				const row = bodyRows[idx];
				const box = createEl(doc, "div", "md-table-card-summary");
				const heading = createEl(doc, "div", "md-table-card-summary-head", filtering ? `${cellText(row.cells[0])}（原表汇总）` : cellText(row.cells[0]));
				const dl = createEl(doc, "dl", "md-table-card-fields");
				for (let c = 1; c < headers.length; c++) {
					const val = cellText(row.cells[c]);
					if (!val || val === "—") continue;
					const field = createEl(doc, "div", "md-table-card-field");
					const dt = createEl(doc, "dt", "", headers[c]);
					const dd = createEl(doc, "dd");
					cloneCellContent(dd, row.cells[c]);
					field.append(dt, dd);
					dl.append(field);
				}
				box.append(heading, dl);
				cardsHost.append(box);
			}
		}
	}

	function renderChart({matched, summaries, filtering}) {
		const colIdx = state.chartCol;
		if (colIdx < 0) return;
		chartHost.replaceChildren();

		const numericValues = matched.map(idx => {
			const parsed = parsedMatrix[idx][colIdx];
			return parsed.kind === "numeric" ? parsed.value : NaN;
		});
		const geo = computeBarGeometry(numericValues);
		const labelCol = colIdx === 0 ? 1 : 0;

		const list = createEl(doc, "div", "md-table-chart-list");
		list.setAttribute("role", "list");
		list.setAttribute("aria-label", `${headers[colIdx]} 条形图`);

		for (const idx of matched) {
			const row = bodyRows[idx];
			const parsed = parsedMatrix[idx][colIdx];
			const item = createEl(doc, "div", "md-table-chart-row");
			item.setAttribute("role", "listitem");
			item.dataset.rowIndex = String(idx);
			if (state.selected.has(idx)) item.classList.add("is-selected");

			const head = createEl(doc, "div", "md-table-chart-row-head");
			const name = createEl(doc, "span", "md-table-chart-name");
			cloneCellContent(name, row.cells[labelCol]);
			const val = createEl(doc, "span", "md-table-chart-value", cellText(row.cells[colIdx]) || "—");
			if (parsed.kind !== "numeric") val.classList.add("is-missing");
			else if (parsed.value < 0) val.classList.add("is-negative");
			head.append(name, val);

			const track = createEl(doc, "div", "md-table-chart-track");
			if (geo.hasNegative) {
				const zeroLine = createEl(doc, "span", "md-table-chart-zero");
				zeroLine.style.left = `${geo.zeroPct}%`;
				track.append(zeroLine);
			}
			if (parsed.kind === "numeric" && geo.span > 0) {
				const fill = createEl(doc, "span", "md-table-chart-fill");
				const widthPct = Math.max(parsed.value === 0 ? 0 : 1.2, (Math.abs(parsed.value) / geo.span) * 100);
				if (parsed.value < 0) {
					fill.classList.add("is-negative");
					fill.style.left = `${Math.max(0, geo.zeroPct - widthPct)}%`;
					fill.style.width = `${Math.min(geo.zeroPct, widthPct)}%`;
				} else {
					fill.style.left = `${geo.zeroPct}%`;
					fill.style.width = `${Math.min(100 - geo.zeroPct, widthPct)}%`;
				}
				track.append(fill);
			}

			item.append(head, track);
			wireSelectableItem(item, idx);
			list.append(item);
		}
		chartHost.append(list);

		if (matched.length && summaries.length) {
			for (const idx of summaries) {
				const row = bodyRows[idx];
				const box = createEl(doc, "div", "md-table-chart-summary");
				const label = createEl(doc, "span", "md-table-chart-summary-label",
					filtering ? `${cellText(row.cells[0])}（原表汇总）` : cellText(row.cells[0]));
				const val = createEl(doc, "span", "md-table-chart-summary-value", cellText(row.cells[colIdx]) || "—");
				box.append(label, val);
				chartHost.append(box);
			}
		}
	}

	// Redrawing keeps the reading position; a new order or filter starts at its top.
	const drawnOrder = new Map();
	const positions = new Map();
	function releaseView(host) {
		if (!host.firstChild) return;
		positions.set(host, host.scrollTop);
		host.replaceChildren();
	}
	function keepPlace(host, order) {
		if (drawnOrder.get(host) !== order) host.scrollTop = 0;
		else if (positions.has(host)) host.scrollTop = positions.get(host);
		positions.delete(host);
		drawnOrder.set(host, order);
	}

	function applySelectionUi(changed) {
		for (const idx of changed === undefined ? dataRowIndices : [changed]) {
			const selected = state.selected.has(idx);
			const row = bodyRows[idx];
			if (row.getAttribute("aria-selected") !== String(selected)) {
				row.classList.toggle("md-table-row-selected", selected);
				row.setAttribute("aria-selected", String(selected));
			}
			const node = viewRows.get(idx);
			if (node && node.getAttribute("aria-selected") !== String(selected)) {
				node.classList.toggle("is-selected", selected);
				node.setAttribute("aria-selected", String(selected));
			}
		}
		const count = state.selected.size;
		selectionBar.hidden = count === 0;
		copy.button.title = count ? `复制选中 ${count} 行为 Markdown` : state.query.trim() ? "复制筛选结果为 Markdown" : "复制表格为 Markdown";
		copy.button.setAttribute("aria-label", copy.button.title);
		syncEngagedClass();
		if (!count) return;
		if (count === 1) {
			const [idx] = state.selected;
			selectionLabel.textContent = `已选：${cellText(bodyRows[idx].cells[0]) || `第 ${idx + 1} 行`}`;
		} else {
			selectionLabel.textContent = `已选 ${count} 行`;
		}
	}

	function syncEngagedClass() {
		const engaged = state.searchOpen || Boolean(state.query.trim()) || state.viewMode !== "table" || (state.sortCol >= 0 && state.sortDir !== "none") || state.selected.size > 0;
		shell.classList.toggle("is-engaged", engaged);
	}

	let tableOrder, renderedView;
	function applyView() {
		const order = `${state.sortCol} ${state.sortDir} ${state.query.trim()}`;
		const visible = visibleOrder();
		const {matched, summaries, filtering} = visible;
		const isCards = state.viewMode === "cards";
		const isChart = state.viewMode === "chart";
		shell.classList.toggle("is-filtered", filtering);

		const view = `${state.viewMode} ${state.chartCol} ${order}`;
		if (view !== renderedView) {
			viewRows.clear();
			if (!isCards) releaseView(cardsHost);
			if (!isChart) releaseView(chartHost);
		}
		if (tableOrder !== order) {
			const matchedSet = new Set(matched);
			const hiddenData = dataRowIndices.filter(idx => !matchedSet.has(idx));
			for (const idx of hiddenData) state.selected.delete(idx);
			for (const idx of dataRowIndices) bodyRows[idx].classList.toggle("md-table-row-hidden", !matchedSet.has(idx));
			for (const idx of summaries) {
				bodyRows[idx].classList.toggle("md-table-row-hidden", matched.length === 0);
				bodyRows[idx].dataset.mdTableFiltered = filtering ? "1" : "0";
			}
			let next = tbody.firstElementChild;
			for (const idx of [...matched, ...hiddenData, ...summaries]) {
				const row = bodyRows[idx];
				if (row === next) next = next.nextElementSibling;
				else tbody.insertBefore(row, next);
			}
			tableOrder = order;
		}

		headerCells.forEach((th, colIdx) => {
			if (!columns[colIdx].sortable) return;
			const active = state.sortCol === colIdx && state.sortDir !== "none";
			th.dataset.mdSort = active ? state.sortDir : "";
			th.setAttribute("aria-sort", active ? (state.sortDir === "asc" ? "ascending" : "descending") : "none");
		});

		const total = dataRowIndices.length;
		const countText = filtering ? `${matched.length} / ${total} 条` : `${total} 条`;
		if (countBadge.textContent !== countText) countBadge.textContent = countText;
		sortPill.hidden = state.sortCol < 0 || state.sortDir === "none" || (isChart && state.sortCol === state.chartCol);
		shell.classList.toggle("is-sorted", !sortPill.hidden);
		if (!sortPill.hidden) {
			sortPill.title = `${headers[state.sortCol]} · ${state.sortDir === "asc" ? "升序" : "降序"}，点击恢复原顺序`;
			sortPill.setAttribute("aria-label", sortPill.title);
		}
		clearFilterBtn.hidden = !state.query;
		tableBtn.setAttribute("aria-pressed", String(!isCards && !isChart));
		viewBtn.setAttribute("aria-pressed", String(isCards));
		chartBtn.setAttribute("aria-pressed", String(isChart));
		chartBar.hidden = !isChart;
		if (isChart) {
			for (const [colIdx, btn] of chartColBtns.entries()) {
				const selectedCol = colIdx === state.chartCol;
				btn.classList.toggle("is-active", selectedCol);
				btn.setAttribute("aria-pressed", String(selectedCol));
			}
			const chartOrderLabel = state.sortCol === state.chartCol && state.sortDir === "desc"
				? "从大到小"
				: state.sortCol === state.chartCol && state.sortDir === "asc"
					? "从小到大"
					: state.sortCol >= 0 && state.sortDir !== "none"
						? "按本列排"
						: "原顺序";
			chartOrderBtn.textContent = chartOrderLabel;
		}

		copy.button.disabled = saveBtn.disabled = !matched.length;
		saveBtn.title = filtering ? `存当前 ${matched.length} 行为内应用` : "存为内应用";
		saveBtn.setAttribute("aria-label", saveBtn.title);

		scrollWrap.hidden = isCards || isChart || matched.length === 0;
		cardsHost.hidden = !isCards || matched.length === 0;
		chartHost.hidden = !isChart || matched.length === 0;
		emptyNotice.hidden = matched.length > 0;

		if (view !== renderedView) {
			if (isCards) {
				renderCards(visible);
				keepPlace(cardsHost, order);
			} else if (isChart) {
				renderChart(visible);
				keepPlace(chartHost, order);
			}
			renderedView = view;
		}
		applySelectionUi();
	}

	// Narrow tables swap the controls in place, preserving the query across views.
	function setSearchOpen(open) {
		state.searchOpen = open;
		shell.classList.toggle("is-searching", open);
		searchBtn.setAttribute("aria-expanded", String(open));
		syncEngagedClass();
	}
	const openSearch = () => {
		setSearchOpen(true);
		filterInput.focus({preventScroll: true});
	};
	const finishSearch = () => {
		setSearchOpen(false);
		filterInput.blur();
		searchBtn.focus({preventScroll: true});
	};
	const onFilterInput = () => {
		state.query = filterInput.value;
		applyView();
	};
	const onFilterKeydown = (e) => {
		if (e.isComposing || (e.key !== "Escape" && e.key !== "Enter")) return;
		e.preventDefault();
		e.stopPropagation();
		if (e.key === "Escape" && state.query) onClearFilter();
		else finishSearch();
	};
	const onClearFilter = () => {
		state.query = "";
		filterInput.value = "";
		applyView();
		filterInput.focus({preventScroll: true});
	};
	const onSortReset = () => {
		state.sortCol = -1;
		state.sortDir = "none";
		applyView();
	};
	const onBackToTable = () => {
		state.viewMode = "table";
		applyView();
	};
	const onCards = () => {
		state.viewMode = "cards";
		applyView();
	};
	const onChart = () => {
		if (!chartColumns.length || state.viewMode === "chart") return;
		state.viewMode = "chart";
		if (chartColumns.includes(state.sortCol) && state.sortDir !== "none") state.chartCol = state.sortCol;
		applyView();
	};
	const onChartOrderToggle = () => {
		if (state.chartCol < 0) return;
		if (state.sortCol !== state.chartCol || state.sortDir === "none") {
			state.sortCol = state.chartCol;
			state.sortDir = "desc";
		} else if (state.sortDir === "desc") {
			state.sortDir = "asc";
		} else {
			state.sortCol = -1;
			state.sortDir = "none";
		}
		applyView();
	};
	const chartColHandlers = [];
	for (const [colIdx, btn] of chartColBtns.entries()) {
		const handler = () => {
			const wasSortedOnChart = state.sortCol === state.chartCol && state.sortDir !== "none";
			state.chartCol = colIdx;
			if (wasSortedOnChart) state.sortCol = colIdx;
			applyView();
		};
		btn.addEventListener("click", handler);
		chartColHandlers.push({btn, handler});
	}

	const onSave = () => {
		const {matched} = visibleOrder();
		if (!matched.length) return;
		const rows = matched.map(idx => Array.from(bodyRows[idx].cells, cellText));
		dispatchTableAction("openbear:table-save", {rows});
	};
	const onClearSelection = () => {
		state.selected.clear();
		applySelectionUi();
	};
	const onSendDraft = () => {
		if (!state.selected.size) return;
		const sorted = [...state.selected].sort((a, b) => a - b);
		const rows = sorted.map(idx => Array.from(bodyRows[idx].cells, cellText));
		const rowIndices = sorted.map(idx => dataRowIndices.indexOf(idx));
		dispatchTableAction("openbear:table-draft", {rows, rowIndices, text: formatDraftText(headers, rows)});
	};

	searchBtn.addEventListener("click", openSearch);
	finishBtn.addEventListener("click", finishSearch);
	tableBtn.addEventListener("click", onBackToTable);
	filterInput.addEventListener("input", onFilterInput);
	filterInput.addEventListener("keydown", onFilterKeydown);
	clearFilterBtn.addEventListener("click", onClearFilter);
	sortPill.addEventListener("click", onSortReset);
	viewBtn.addEventListener("click", onCards);
	chartBtn.addEventListener("click", onChart);
	chartOrderBtn.addEventListener("click", onChartOrderToggle);
	saveBtn.addEventListener("click", onSave);
	clearSelBtn.addEventListener("click", onClearSelection);
	draftBtn.addEventListener("click", onSendDraft);

	// A split pane can leave phone-sized room even on desktop. Use the table's
	// own width, including on engines without CSS container queries.
	let resizeObserver, lastWidth;
	function fitToolbar(width) {
		if (!width || width === lastWidth) return;
		lastWidth = width;
		shell.classList.toggle("is-slim", width <= 660);
		shell.classList.toggle("is-narrow", width <= 510);
		shell.classList.toggle("is-small", width <= 406);
		shell.classList.toggle("is-tight", width <= 330);
		if (width > 510 && state.searchOpen) setSearchOpen(false);
		else if (width <= 510 && doc.activeElement === filterInput) setSearchOpen(true);
	}
	if (typeof win.ResizeObserver === "function") {
		resizeObserver = new win.ResizeObserver(([entry]) => fitToolbar(entry.contentRect.width));
		resizeObserver.observe(shell);
	}

	applyView();
	fitToolbar(shell.clientWidth);

	return {
		teardown() {
			resizeObserver?.disconnect();
			copy.teardown();
			searchBtn.removeEventListener("click", openSearch);
			finishBtn.removeEventListener("click", finishSearch);
			tableBtn.removeEventListener("click", onBackToTable);
			filterInput.removeEventListener("input", onFilterInput);
			filterInput.removeEventListener("keydown", onFilterKeydown);
			clearFilterBtn.removeEventListener("click", onClearFilter);
			sortPill.removeEventListener("click", onSortReset);
			viewBtn.removeEventListener("click", onCards);
			chartBtn.removeEventListener("click", onChart);
			chartOrderBtn.removeEventListener("click", onChartOrderToggle);
			for (const {btn, handler} of chartColHandlers) btn.removeEventListener("click", handler);
			saveBtn.removeEventListener("click", onSave);
			clearSelBtn.removeEventListener("click", onClearSelection);
			draftBtn.removeEventListener("click", onSendDraft);
			for (const {th, onClick, onKey} of headerHandlers) {
				th.removeEventListener("click", onClick);
				th.removeEventListener("keydown", onKey);
				th.classList.remove("md-table-th-sortable");
				th.removeAttribute("tabindex");
				th.removeAttribute("role");
				th.removeAttribute("aria-sort");
				delete th.dataset.mdSort;
				delete th.dataset.mdSortCol;
			}
			for (const th of headerCells) {
				if (th.dataset.mdSortReason) {
					delete th.dataset.mdSortReason;
					th.removeAttribute("title");
				}
			}
			for (const {tr, onRowClick, onRowKey} of rowHandlers) {
				tr.removeEventListener("click", onRowClick);
				tr.removeEventListener("keydown", onRowKey);
				tr.removeAttribute("tabindex");
				tr.removeAttribute("aria-selected");
			}
			for (const row of bodyRows) {
				row.classList.remove("md-table-row-hidden", "md-table-row-selected", "md-table-row-summary", "md-table-row-data");
				delete row.dataset.mdTableSummary;
				delete row.dataset.mdTableFiltered;
				tbody.appendChild(row);
			}
			scrollWrap.hidden = false;
			if (shell.parentNode) {
				shell.parentNode.insertBefore(scrollWrap, shell);
				shell.remove();
			}
		},
	};
}

export function teardownEnhancedTables(root) {
	const instances = mountedMap.get(root);
	if (!instances) return;
	for (const item of instances) item.teardown();
	mountedMap.delete(root);
}

export function syncEnhancedTables(root, {enabled} = {}) {
	teardownEnhancedTables(root);
	if (!shouldEnhanceRoot(root, enabled)) return;
	const wraps = Array.from(root.querySelectorAll(".md-table-scroll"));
	if (!wraps.length) return;
	const instances = [];
	for (const wrap of wraps) {
		if (wrap.closest("pre, code, blockquote, .md-code-block")) continue;
		const table = wrap.querySelector(":scope > table");
		const analysis = analyzeTable(table);
		const instance = analysis.eligible ? enhanceOneTable(wrap, analysis) : table && simpleTableCopy(wrap, table);
		if (instance) instances.push(instance);
	}
	if (instances.length) mountedMap.set(root, instances);
}

export function unmountEnhancedTables(root) {
	teardownEnhancedTables(root);
}
