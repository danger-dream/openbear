import {window} from "../../domTestEnv.mjs";
import {registerVueLoader} from "../../testing/vueLoader.mjs";
const {document} = window;
import test from "node:test";
import assert from "node:assert/strict";
import {createApp, h, nextTick, reactive} from "vue";

registerVueLoader();
const PendingInteractionSheet = (await import("./PendingInteractionSheet.vue")).default;

async function mountSheet(initialProps = {}) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const answers = [];
	const state = reactive({
		items: [],
		submitting: {},
		errors: {},
		phone: false,
		compact: false,
		...initialProps,
	});
	let exposed = null;
	const app = createApp({
		render() {
			return h(PendingInteractionSheet, {
				ref: (el) => { exposed = el; },
				items: state.items,
				submitting: state.submitting,
				errors: state.errors,
				phone: state.phone,
				compact: state.compact,
				onAnswer: (item, payload) => answers.push({item, payload}),
			});
		},
	});
	app.mount(container);
	await nextTick();
	return {
		container,
		state,
		answers,
		get exposed() { return exposed; },
		unmount() {
			app.unmount();
			container.remove();
		},
	};
}

const proposalSelected = () => document.querySelector('.pi-proposal-btn[aria-pressed="true"]');

async function fill(selector, text) {
	const input = document.querySelector(selector);
	assert.ok(input, selector);
	input.value = text;
	input.dispatchEvent(new window.Event("input", {bubbles: true}));
	await nextTick();
}

async function clickAction(label) {
	const button = Array.from(document.querySelectorAll(".pi-foot button, .pi-feedback")).find((el) => el.textContent.trim() === label);
	assert.ok(button, `missing interaction action: ${label}`);
	button.click();
	await nextTick();
}

const overallToggle = () => document.querySelector(".pi-overall-toggle");

async function toggleOverall() {
	overallToggle().click();
	await nextTick();
	await nextTick();
}

const longProposalQuestionnaire = {
	confirmationId: "q-long",
	action: "questionnaire",
	title: "重构方案确认",
	body: "### 核心设计\n- 手机端改为跟手底部抽屉\n- 桌面端支持一键折叠和拖拽调高\n- 问卷支持免填必填项写总意见退回",
	revision: 1,
	expiresAtMs: Date.now() + 600_000,
	questions: [
		{
			id: "q1",
			type: "choice",
			required: true,
			multiple: false,
			question: "默认布局偏好？",
			options: [
				{label: "分步聚焦", value: "stepper", description: "每屏一题"},
				{label: "全部展开", value: "all", description: "单列表滚动"},
			],
			recommendation: {values: ["stepper"], reason: "手机端更紧凑"},
		},
		{
			id: "q2",
			type: "open",
			required: true,
			question: "还有哪些限制？",
		},
	],
};

test("questionnaire with long proposal shows dedicated proposal tab, folds to dock preserving draft, and submits overall feedback skipping required questions", async () => {
	const h = await mountSheet({items: [longProposalQuestionnaire]});
	try {
		// Starts on the dedicated proposal tab when body is a long proposal
		assert.ok(proposalSelected());
		assert.equal(document.querySelector(".pi-q-block"), null);
		assert.match(document.querySelector(".pi-body")?.textContent || "", /手机端改为跟手底部抽屉/);

		// Move to Q1 and select option A
		document.querySelector(".pi-foot .pi-btn.is-primary").click();
		await nextTick();
		assert.match(document.querySelector(".pi-q-title")?.textContent || "", /默认布局偏好/);
		const firstOpt = document.querySelector(".pi-opt");
		firstOpt.click();
		await nextTick();
		assert.equal(firstOpt.getAttribute("aria-pressed"), "true");
		assert.ok(firstOpt.querySelector("svg"));

		// Collapse to read conversation, then expand — draft must remain intact
		document.querySelector(".pi-fold-btn").click();
		await nextTick();
		assert.equal(document.querySelector(".pi-sheet"), null);
		const dock = document.querySelector(".pi-dock-pill");
		assert.ok(dock);
		assert.match(dock.textContent || "", /已答 1\/2 题/);
		dock.click();
		await nextTick();
		assert.equal(document.querySelector(".pi-opt").getAttribute("aria-pressed"), "true");

		// Overall feedback never requires answering every question.
		await toggleOverall();
		assert.equal(document.querySelector(".pi-overall-box .pi-feedback").disabled, true);
		const overallInput = document.querySelector("[data-overall-reply-input]");
		assert.ok(overallInput);
		overallInput.value = "先聊聊方案第 2 点，再决定";
		overallInput.dispatchEvent(new window.Event("input", {bubbles: true}));
		await nextTick();

		assert.equal(document.querySelector(".pi-overall-box .pi-feedback").disabled, false);
		assert.deepEqual(Array.from(document.querySelectorAll(".pi-foot-right button"), b => b.textContent.trim()), ["下一题"]);
		await clickAction("仅提意见");

		assert.equal(h.answers.length, 1);
		assert.deepEqual(h.answers[0].payload, {
			cancelled: false,
			decision: "feedback",
			text: "先聊聊方案第 2 点，再决定",
		});
	} finally {
		h.unmount();
	}
});

test("questionnaire with all required answered plus overall text offers both feedback-only and submit-with-overall", async () => {
	const h = await mountSheet({items: [longProposalQuestionnaire]});
	try {
		// Switch to all-expanded list view and fill both required questions
		document.querySelector(".pi-mode-btn").click();
		await nextTick();
		document.querySelector(".pi-opt").click();
		const openInput = document.querySelector('[data-q-note-input="q2"]');
		openInput.value = "保持深浅主题一致";
		openInput.dispatchEvent(new window.Event("input", {bubbles: true}));
		await nextTick();

		// Add overall note
		await toggleOverall();
		const overallInput = document.querySelector("[data-overall-reply-input]");
		overallInput.value = "总体同意，优先照顾窄屏";
		overallInput.dispatchEvent(new window.Event("input", {bubbles: true}));
		await nextTick();

		const rightButtons = Array.from(document.querySelectorAll(".pi-foot-right button")).map((b) => b.textContent.trim());
		assert.deepEqual(rightButtons, ["附带总说明提交"]);
		assert.equal(document.querySelector(".pi-overall-box .pi-feedback").disabled, false);

		document.querySelector(".pi-foot-right .pi-btn.is-primary").click();
		await nextTick();
		assert.equal(h.answers.length, 1);
		assert.equal(h.answers[0].payload.text, "总体同意，优先照顾窄屏");
		assert.equal(h.answers[0].payload.answers[0].selectedValues[0], "stepper");
		assert.equal(h.answers[0].payload.answers[1].text, "保持深浅主题一致");
	} finally {
		h.unmount();
	}
});

test("overall feedback stays open beside a proposal, folds away beside questions, and a folded note is announced and still submitted", async () => {
	const h = await mountSheet({items: [longProposalQuestionnaire]});
	try {
		assert.ok(proposalSelected());
		assert.ok(document.querySelector("[data-overall-reply-input]"));
		assert.equal(overallToggle(), null);

		document.querySelector(".pi-mode-btn").click();
		await nextTick();
		assert.equal(document.querySelector(".pi-overall-box"), null);
		assert.equal(overallToggle().textContent.trim(), "写总意见");
		assert.equal(overallToggle().getAttribute("aria-expanded"), "false");

		await toggleOverall();
		assert.equal(document.activeElement, document.querySelector("[data-overall-reply-input]"));
		assert.equal(overallToggle().getAttribute("aria-expanded"), "true");
		await fill("[data-overall-reply-input]", "先做桌面端");
		await toggleOverall();
		assert.equal(document.querySelector(".pi-overall-box"), null);
		assert.equal(overallToggle().textContent.trim(), "总意见已填");

		document.querySelector(".pi-opt").click();
		await fill('[data-q-note-input="q2"]', "无");
		await clickAction("附带总说明提交");
		assert.equal(h.answers[0].payload.text, "先做桌面端");

		await toggleOverall();
		assert.equal(document.querySelector("[data-overall-reply-input]").value, "先做桌面端");
	} finally {
		h.unmount();
	}
});

test("phone bottom sheet teleports to body with backdrop and confirm amendment switches primary button", async () => {
	const confirmItem = {
		confirmationId: "c-restart",
		action: "confirm",
		type: "danger",
		title: "确认执行：restart",
		body: "将重启 openbear.service。",
		confirmText: "确认重启",
		cancelText: "取消",
		requiresAuthorization: true,
		revision: 1,
		expiresAtMs: Date.now() + 600_000,
	};
	const h = await mountSheet({items: [confirmItem], phone: true});
	try {
		const overlay = document.querySelector(".pi-phone-overlay");
		const sheet = document.querySelector(".pi-sheet.is-phone");
		const backdrop = document.querySelector(".pi-backdrop");
		assert.ok(overlay && sheet && backdrop);
		assert.equal(overlay.parentElement, document.body);
		assert.equal(sheet.parentElement, overlay);
		assert.equal(sheet.dataset.tone, "danger");

		// The amendment editor is immediately available. Only the confirm action authorizes execution.
		assert.equal(document.querySelector(".pi-foot-right .is-danger").textContent.trim(), "确认重启");
		const ta = document.querySelector("[data-interaction-note-input]");
		assert.ok(ta);
		ta.value = "延迟 10 秒再重启";
		ta.dispatchEvent(new window.Event("input", {bubbles: true}));
		await nextTick();

		const primaryBtn = document.querySelector(".pi-foot-right .pi-btn.is-danger");
		assert.match(primaryBtn.textContent || "", /按补充内容确认执行/);
		primaryBtn.click();
		await nextTick();

		assert.equal(h.answers.length, 1);
		assert.equal(h.answers[0].payload.decision, "confirm_with_changes");
		assert.equal(h.answers[0].payload.text, "延迟 10 秒再重启");
	} finally {
		h.unmount();
	}
});

test("sensitive prompt masks input by default with toggle and submits exact value", async () => {
	const promptItem = {
		confirmationId: "p-secret",
		action: "prompt",
		sensitive: true,
		title: "输入 API Token",
		body: "用于更新 DDNS",
		confirmText: "提交 Token",
		cancelText: "取消",
		revision: 1,
		expiresAtMs: Date.now() + 600_000,
	};
	const h = await mountSheet({items: [promptItem]});
	try {
		const input = document.querySelector(".pi-secret-row input");
		assert.equal(input.type, "password");
		document.querySelector(".pi-secret-eye").click();
		await nextTick();
		assert.equal(document.querySelector(".pi-secret-row input").type, "text");

		input.value = "cf-secret-token";
		input.dispatchEvent(new window.Event("input", {bubbles: true}));
		await nextTick();
		document.querySelector(".pi-foot-right .pi-btn.is-primary").click();
		await nextTick();

		assert.equal(h.answers.length, 1);
		assert.deepEqual(h.answers[0].payload, {cancelled: false, value: "cf-secret-token"});
	} finally {
		h.unmount();
	}
});

test("horizontal swipe on questionnaire body switches between proposal and questions while preserving vertical scroll and input selection", async () => {
	const h = await mountSheet({items: [longProposalQuestionnaire], phone: true});
	const swipe = (target, x1, y1, x2, y2) => {
		const mk = (type, x, y, changed = false) => {
			const ev = new window.Event(type, {bubbles: true});
			ev.touches = changed ? [] : [{clientX: x, clientY: y}];
			ev.changedTouches = [{clientX: x, clientY: y}];
			return ev;
		};
		target.dispatchEvent(mk("touchstart", x1, y1));
		target.dispatchEvent(mk("touchmove", (x1 + x2) / 2, (y1 + y2) / 2));
		target.dispatchEvent(mk("touchmove", x2, y2));
		target.dispatchEvent(mk("touchend", x2, y2, true));
	};
	try {
		const body = document.querySelector(".pi-body");
		// Starts on proposal tab
		assert.ok(proposalSelected());

		// Vertical scroll does not change tab
		swipe(body, 200, 400, 190, 220);
		await nextTick();
		assert.ok(proposalSelected());

		// Swipe left -> Q1
		swipe(body, 300, 360, 180, 368);
		await nextTick();
		assert.match(document.querySelector(".pi-q-title")?.textContent || "", /默认布局偏好/);

		// Swipe left -> Q2
		swipe(body, 300, 360, 180, 362);
		await nextTick();
		assert.match(document.querySelector(".pi-q-title")?.textContent || "", /还有哪些限制/);

		// Swiping inside textarea must not hijack text cursor selection
		const textarea = document.querySelector('[data-q-note-input="q2"]');
		swipe(textarea, 120, 360, 280, 360);
		await nextTick();
		assert.match(document.querySelector(".pi-q-title")?.textContent || "", /还有哪些限制/);

		// Swipe right on body -> back to Q1
		swipe(body, 120, 360, 260, 364);
		await nextTick();
		assert.match(document.querySelector(".pi-q-title")?.textContent || "", /默认布局偏好/);

		// Swipe right -> back to proposal
		swipe(body, 120, 360, 260, 362);
		await nextTick();
		assert.ok(proposalSelected());
	} finally {
		h.unmount();
	}
});

test("numbered choices, custom answers and validation survive proposal review and overview navigation", async () => {
	const h = await mountSheet({items: [longProposalQuestionnaire]});
	try {
		await clickAction("开始答题");
		assert.deepEqual(Array.from(document.querySelectorAll(".pi-opt-num"), el => el.textContent), ["1", "2"]);
		assert.equal(document.querySelector(".pi-opt .pi-rec").textContent, "推荐");
		assert.equal(document.querySelector(".pi-rec-reason").textContent, "手机端更紧凑");
		assert.equal(document.querySelector('.pi-opt[aria-pressed="true"]'), null, "recommendations are not answers");
		assert.equal(document.querySelector('[data-q-note-input="q1"]').getAttribute("rows"), "1");
		assert.equal(document.querySelector('[aria-label="上一题"]').disabled, true);
		document.querySelector('.pi-pages [aria-label="下一题"]').click();
		await nextTick();
		assert.match(document.querySelector(".pi-pages").textContent, /第 2 题，共 2 题/);
		document.querySelector(".pi-proposal-btn").click();
		await nextTick();
		assert.ok(proposalSelected());
		await clickAction("返回答题");
		await fill('[data-q-note-input="q2"]', "保留草稿");
		await clickAction("还差 1 项必填");
		assert.equal(h.answers.length, 0);
		assert.match(document.querySelector('.pi-q-block[data-question-id="q1"] [role="alert"]').textContent, /请选择至少一项/);
		await fill('[data-q-note-input="q1"]', "  改用自定义布局\n请先讨论  ");
		assert.equal(document.querySelector(".pi-inline-error"), null);
		document.querySelector(".pi-mode-btn").click();
		await nextTick();
		assert.equal(document.querySelectorAll(".pi-q-block").length, 2);
		assert.equal(document.querySelector(".pi-progress").textContent, "已答 2 / 2");
		document.querySelector(".pi-proposal-btn").click();
		await nextTick();
		await clickAction("返回答题");
		document.querySelector('[data-question-id="q2"] .pi-q-jump').click();
		await nextTick();
		assert.equal(document.querySelector(".pi-q-block").dataset.questionId, "q2");
		await clickAction("提交回答");
		assert.deepEqual(h.answers[0].payload, {cancelled: false, answers: [
			{questionId: "q1", selectedValues: [], text: "  改用自定义布局\n请先讨论  "},
			{questionId: "q2", selectedValues: [], text: "保留草稿"},
		]});
	} finally {
		h.unmount();
	}
});

test("confirm distinguishes explicit rejection, rejection with explanation, feedback, cancellation and approval", async () => {
	const h = await mountSheet({items: [{confirmationId: "confirm", action: "confirm"}]});
	try {
		await clickAction("拒绝");
		await clickAction("确认执行");
		const text = "  修改后再讨论。  ";
		await fill("[data-interaction-note-input]", text);
		await clickAction("拒绝并附说明");
		await clickAction("仅提意见");
		await clickAction("暂不回答");
		assert.deepEqual(h.answers.map(answer => answer.payload), [
			{cancelled: false, confirmed: false, selectedDecision: "reject", decision: "reject", text: ""},
			{cancelled: false, confirmed: true, selectedDecision: "confirm", decision: "confirm", text: ""},
			{cancelled: false, confirmed: false, selectedDecision: "reject", decision: "reject", text},
			{cancelled: false, confirmed: false, selectedDecision: "feedback", decision: "feedback", text},
			{cancelled: true},
		]);
	} finally {
		h.unmount();
	}
});

test("authorization select validates, isolates queued drafts and authorizes only on explicit confirmation", async () => {
	const select = {confirmationId: "auth", action: "select", requiresAuthorization: true, multiple: true, options: ["one", "two"]};
	const h = await mountSheet({items: [select, {confirmationId: "other", action: "confirm"}]});
	try {
		await clickAction("提交回答");
		assert.match(document.querySelector(".pi-submit-error").textContent, /请选择至少一项/);
		assert.equal(h.answers.length, 0);
		const text = "只读";
		await fill("[data-interaction-note-input]", text);
		assert.equal(document.querySelector(".pi-submit-error"), null);
		await clickAction("仅提交意见，暂不执行");
		for (const button of document.querySelectorAll(".pi-opt")) button.click();
		await nextTick();
		document.querySelector('[aria-label="下一条交互"]').click();
		await nextTick();
		assert.equal(document.querySelector("[data-interaction-note-input]").value, "");
		document.querySelector('[aria-label="上一条交互"]').click();
		await nextTick();
		assert.equal(document.querySelectorAll('.pi-opt[aria-pressed="true"]').length, 2);
		assert.equal(document.querySelector("[data-interaction-note-input]").value, text);
		await clickAction("仅提意见");
		await clickAction("按补充内容确认执行");
		const chosen = {cancelled: false, selectedIndexes: [0, 1], selectedValues: ["one", "two"], text};
		assert.deepEqual(h.answers.map(answer => answer.payload), [
			{cancelled: false, selectedIndexes: [], selectedValues: [], text, decision: "feedback"},
			{...chosen, decision: "feedback"},
			{...chosen, decision: "confirm_with_changes"},
		]);
		document.querySelector(".pi-clear-link").click();
		await nextTick();
		assert.equal(document.querySelectorAll('.pi-opt[aria-pressed="true"]').length, 0);
		h.state.submitting.auth = true;
		await nextTick();
		assert.equal(document.querySelector(".pi-foot-right .is-primary").disabled, true);
		h.state.submitting.auth = false;
		h.state.items[0].expiresAtMs = Date.now() - 60_000;
		await nextTick();
		assert.ok(document.querySelector(".pi-expired-bar"));
		assert.equal(document.querySelector(".pi-body textarea").disabled, true);
		assert.equal(document.querySelector(".pi-opt").disabled, true);
		assert.equal(document.querySelector(".pi-foot-right .is-primary").disabled, true);
	} finally {
		h.unmount();
	}
});

const restart = {
	confirmationId: "control", action: "confirm", sourceTool: "OpenBearControl", requiresAuthorization: true,
	title: "确认执行：restart", confirmText: "确认重启", type: "warning",
	body: "这会重启 OpenBear 服务，当前回复会先完成收尾，随后由 systemd-run 延迟执行重启。\n运行中 OpenBear 回合：1\nRath 任务：0\n子进程：0",
};

test("restart uses the native report, not numbers in its reason, and never authorizes through feedback or Enter", async () => {
	const h = await mountSheet({items: [{...restart, body: restart.body + "\n\n原因：更新第 12 台机器的管理功能"}]});
	try {
		assert.equal(document.querySelector(".pi-title").textContent, "重启 OpenBear 主控？");
		assert.match(document.querySelector(".pi-subtitle").textContent, /第 12 台/);
		assert.deepEqual(Array.from(document.querySelectorAll(".metric b"), el => el.textContent), ["1", "0", "0"]);
		assert.equal(document.querySelector("details .report").textContent, restart.body);
		const note = document.querySelector("[data-interaction-note-input]");
		assert.equal(note.getAttribute("rows"), "1");
		assert.equal(document.querySelector(".pi-note-editor .pi-feedback").disabled, true);
		const text = "等其他任务结束\n再重启";
		await fill("[data-interaction-note-input]", text);
		note.dispatchEvent(new window.KeyboardEvent("keydown", {key: "Enter", bubbles: true}));
		assert.equal(h.answers.length, 0);
		await clickAction("仅提意见");
		assert.equal(h.answers[0].payload.confirmed, false);
		assert.equal(h.answers[0].payload.decision, "feedback");
		await clickAction("按条件确认重启");
		assert.equal(h.answers[1].payload.decision, "confirm_with_changes");
		assert.equal(h.answers[1].payload.text, text);
	} finally { h.unmount(); }
});

test("busy restart warns; unrelated tools, unrecognised reports and free-form reasons stay intact", async () => {
	const reason = "保留现有作业\n子进程：0\n\n等待两个批处理完成再重启";
	const h = await mountSheet({items: [{...restart, body: restart.body.replace("子进程：0", "子进程：2") + "\n\n原因：" + reason}]});
	try {
		assert.match(document.querySelector(".restart-impact").textContent, /两个批处理/);
		assert.match(document.querySelector(".restart-impact .warning").textContent, /中断其他任务/);
		assert.ok(document.querySelector(".pi-foot .is-danger"));
		for (const changed of [{sourceTool: "UserInteraction"}, {requiresAuthorization: false}, {body: restart.body + "\n还有额外的限制"}]) {
			h.state.items = [{...restart, ...changed}];
			await nextTick();
			assert.equal(document.querySelector(".restart-impact"), null);
			assert.match(document.querySelector(".pi-body").textContent, /systemd-run/);
		}
	} finally { h.unmount(); }
});
