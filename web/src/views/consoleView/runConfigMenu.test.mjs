import "../../domTestEnv.mjs";
import "../../testing/appHarness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { compile, computed, createSSRApp, h, nextTick, proxyRefs, ref, shallowReactive, watch } from "vue";
import { renderToString } from "vue/server-renderer";
import { parse } from "@vue/compiler-sfc";
import { baseParse } from "@vue/compiler-dom";
import { mount } from "@vue/test-utils";
import { normalizeImageOneTurn } from "./imageOneTurn.js";
import { normalizePromptTemplate } from "./promptTemplate.js";

const RunConfigMenu = (await import("./RunConfigMenu.vue")).default;

const displayUrl = new URL(`./.menu-display-test-${process.pid}.mjs`, import.meta.url);
let display;
try {
	const displaySource = fs.readFileSync(new URL("./display.js", import.meta.url), "utf8")
		.replace('import ContextCompactionIcon from "./legacy/ContextCompactionIcon.vue";', "const ContextCompactionIcon = {};")
		.replace('import {plainText} from "./markdown.js";', 'const plainText = value => String(value || "");');
	fs.writeFileSync(displayUrl, displaySource);
	display = await import(displayUrl.href);
} finally {
	fs.rmSync(displayUrl, { force: true });
}
const { fmtTokens, modelDefaultThinking, modelThinkingLevels, modelLabel, modelShortLabel, thinkingLabel } = display;

const source = fs.readFileSync(new URL("./ConsoleComposer.vue", import.meta.url), "utf8");
const { descriptor } = parse(source);
function walk(nodes) {
	return (nodes || []).flatMap((node) => [node, ...walk(Array.isArray(node.children) ? node.children : [])]);
}
const chip = walk(baseParse(descriptor.template.content).children).find((node) => node.type === 1
	&& node.props.some((prop) => prop.name === "class" && prop.value?.content === "status-chip run-config-chip")
	&& !node.props.some((prop) => prop.name === "if"));
const renderChip = compile(chip.loc.source);
const script = descriptor.scriptSetup.content.replace(/import[\s\S]*?from\s+["'][^"']+["'];/g, "").split("function openFilePicker()")[0];

const sampleModels = [
	{ key: "OpenAI/gpt-6-astra", id: "gpt-6-astra", provider: "OpenAI", label: "GPT-6 Astra", contextWindow: 1050000, rolloverTriggerTokens: 300000, maxTokens: 128000, protocol: "responses", reasoning: true, supportsFast: true, defaultThinkingLevel: "xhigh", thinkingLevels: ["low", "medium", "high", "xhigh", "max"], input: ["text", "image", "pdf"] },
	{ key: "Parrot备用/gpt-6-astra", id: "gpt-6-astra", provider: "Parrot备用", label: "GPT-6 Astra", contextWindow: 1050000, rolloverTriggerTokens: 500000, maxTokens: 128000, protocol: "responses", reasoning: true, supportsFast: false, defaultThinkingLevel: "high", thinkingLevels: ["low", "medium", "high", "xhigh", "max"], input: ["text", "image"] },
	{ key: "Anthropic/claude-opus-5-5", id: "claude-opus-5-5", provider: "Anthropic", label: "Claude Opus 5.5", contextWindow: 1000000, rolloverTriggerTokens: 850000, maxTokens: 128000, protocol: "anthropic", reasoning: true, supportsFast: true, defaultThinkingLevel: "xhigh", thinkingLevels: ["low", "medium", "high", "xhigh", "max"], input: ["text", "image"] },
	{ key: "GLM/glm-5.3", id: "glm-5.3", provider: "GLM", label: "GLM-5.3", contextWindow: 1000000, rolloverTriggerTokens: 850000, maxTokens: 131072, protocol: "anthropic", reasoning: true, supportsFast: false, defaultThinkingLevel: "max", thinkingLevels: ["low", "high", "max"], input: ["text"] },
	{ key: "OpenAI/GLM-5.3", id: "GLM-5.3", provider: "OpenAI", label: "GLM-5.3", contextWindow: 1000000, rolloverTriggerTokens: 850000, maxTokens: 131072, protocol: "responses", reasoning: true, supportsFast: false, defaultThinkingLevel: "max", thinkingLevels: ["low", "high", "max"], input: ["text"] },
	{ key: "公司内网/internal-ocr-router", id: "internal-ocr-router", provider: "公司内网", label: "internal-ocr-router", contextWindow: 0, rolloverTriggerTokens: 0, maxTokens: 0, protocol: "openai", reasoning: false, supportsFast: false, thinkingLevels: [], input: ["text", "image"] },
];

function chipHarness(overrides = {}) {
	const calls = [];
	const context = vm.createContext({
		desktopClient: false, computed, ref, watch, phone: ref(false), scheduleRunConfigPosition() {}, fmtTokens, modelDefaultThinking, modelLabel, modelShortLabel, thinkingLabel,
		defineProps: (schema) => shallowReactive({
			...Object.fromEntries(Object.entries(schema).map(([key, spec]) => [key, typeof spec.default === "function" ? spec.default() : spec.default])),
			modelMenuOpen: false,
			allModels: sampleModels,
			modelGroups: [{ provider: "OpenAI", models: [sampleModels[0]] }],
			currentModel: sampleModels[0].key,
			currentModelInfo: sampleModels[0],
			currentThinkLevels: sampleModels[0].thinkingLevels,
			effectiveThinking: "xhigh",
			supportsThinking: true,
			fastSupported: true,
			currentFast: false,
			contextUsedDisplay: "216K",
			contextThresholdDisplay: "300K",
			contextWindowDisplay: "1.05M",
			contextPercentDisplay: "72.0%",
			...overrides,
		}),
		defineEmits: () => (...args) => calls.push(args),
	});
	vm.runInContext(script, context);
	const bindings = proxyRefs(vm.runInContext(`({props, emit, phone, contextPercentNumber, runConfigContextRingClass,
		runConfigModelText, runConfigMetaText, runConfigMetaParts, runConfigStrategyText, runConfigThinkingBadge, runConfigStatusLabel,
		runConfigPopoverVisible, runConfigDesktopVisible, runConfigMobileVisible})`, context));
	return {
		bindings,
		calls,
		async renderChip() {
			const app = createSSRApp({ render() { return renderChip.call(this, bindings, []); } });
			app.component("ArrowDown", { render: () => h("svg", { "data-icon": "ArrowDown" }) });
			app.component("ModelFeatureIcon", { props: ["name"], render() { return h("span", { "data-icon": this.name }); } });
			return renderToString(app);
		},
	};
}

function mountMenu(overrides = {}) {
	window.localStorage?.clear?.();
	return mount(RunConfigMenu, {
		props: {
			open: true,
			models: sampleModels,
			modelQuery: "",
			currentModel: sampleModels[0].key,
			currentModelInfo: sampleModels[0],
			currentThinkLevels: sampleModels[0].thinkingLevels,
			effectiveThinking: "high",
			supportsThinking: true,
			currentFast: false,
			fastSupported: true,
			agentModel: "",
			agentThinkLevel: "",
			agentFastMode: null,
			agentEffectiveModel: sampleModels[0].key,
			agentEffectiveThinking: "high",
			agentEffectiveFast: false,
			agentThinkLevels: ["low", "high", "xhigh"],
			agentSupportsThinking: true,
			agentFastSupported: true,
			contextStrategy: "sliding_window",
			strategySaving: false,
			running: false,
			stacked: false,
			...overrides,
		},
	});
}

test("desktop context adds the existing-style ring before its numbers without changing other chip content", async () => {
	for (const [percent, fill, tone] of [["58.8%", "58.8", ""], ["90.0%", "90", "is-warning"], ["120.0%", "100", "is-danger"], ["—", "0", "is-unknown"]]) {
		const label = `160K / 272K（${percent}）`;
		const ch = chipHarness({ currentFast: true, contextDisplay: label, contextPercentDisplay: percent });
		const html = await ch.renderChip();
		assert.equal((html.match(/class="run-config-context-ring(?:\s|")/g) || []).length, 1);
		assert.match(html, new RegExp(`stroke-dasharray="${fill} 100"`));
		if (tone) assert.ok(html.includes(`run-config-context-ring ${tone}`));
		assert.ok(html.indexOf('data-icon="zap"') < html.indexOf('class="run-config-context-ring'));
		assert.ok(html.indexOf('class="run-config-context-ring') < html.indexOf(label));
		assert.ok(html.includes("GPT-6 Astra") && html.includes("极高"));
		assert.doesNotMatch(html, /run-config-chip-strategy|滑窗压缩/);
	}
	assert.match(source, /\.run-config-context-ring\s*\{[^}]*display:\s*inline-block\s*;/);
	assert.match(source, /@media \(max-width: 760px\)[\s\S]*?\.run-config-chip-meta \{ display: none; \}/);
});

test("desktop 3-pane picker shows labeled family rail with All & Favorites, deduplicated models, and channel switcher on the right", async () => {
	const wrapper = mountMenu();
	// Left rail has 收藏, 全部, and active families with names
	const railLabels = wrapper.findAll(".rcm-rail-label").map((el) => el.text());
	assert.deepEqual(railLabels, ["收藏", "全部", "OpenAI", "Anthropic", "GLM", "其他"]);

	// Multi-channel models are aggregated into single rows with channel count badges
	const modelNames = wrapper.findAll(".rcm-model-name").map((el) => el.text());
	assert.deepEqual(modelNames, ["GPT-6 Astra", "Claude Opus 5.5", "GLM-5.3", "internal-ocr-router"]);
	assert.equal(wrapper.findAll(".rcm-channel-badge").length, 2);

	// Right column lists both channels for GPT-6 Astra and clicking switches provider
	const channels = wrapper.findAll(".rcm-channel-item");
	assert.deepEqual(channels.map((el) => el.find(".rcm-channel-name").text()), ["OpenAI", "Parrot备用"]);
	await channels[1].trigger("click");
	assert.equal(wrapper.emitted("select-model")[0][0].key, "Parrot备用/gpt-6-astra");

	// Right bottom specs show context/compression, max output, and input modalities
	assert.equal(wrapper.find(".rcm-model-window").exists(), false);
	assert.equal(wrapper.find(".rcm-context").exists(), false);
	const specsText = wrapper.find(".rcm-specs").text();
	assert.match(specsText, /1\.05M \/ 300K/);
	assert.match(specsText, /128K/);
	assert.match(specsText, /文本 · 图片 · PDF/);

	// Clicking a family in rail filters the center list
	const otherRail = wrapper.findAll(".rcm-rail-item").find((el) => el.text().includes("其他"));
	await otherRail.trigger("click");
	assert.deepEqual(wrapper.findAll(".rcm-model-name").map((el) => el.text()), ["internal-ocr-router"]);
	wrapper.unmount();
});

test("bottom thinking slider dock puts strategy on left, slider in middle, reset + Fast on right, with ultra glow and keyboard control", async () => {
	const wrapper = mountMenu({ effectiveThinking: "high" });
	assert.ok(wrapper.find(".rcm-dock-left .rcm-strategy-btn").exists());
	assert.ok(wrapper.find(".rcm-dock-right .rcm-reset-btn").exists());
	assert.ok(wrapper.find(".rcm-dock-right .rcm-fast-btn").exists());
	assert.equal(wrapper.find(".rcm-think-title").text(), "高");
	assert.equal(wrapper.find(".rcm-slider").classes().includes("is-ultra"), false);

	// ArrowRight moves from high -> xhigh, End moves to max
	await wrapper.find(".rcm-slider").trigger("keydown", { key: "ArrowRight" });
	assert.deepEqual(wrapper.emitted("select-thinking")[0], ["xhigh"]);
	await wrapper.find(".rcm-slider").trigger("keydown", { key: "End" });
	assert.deepEqual(wrapper.emitted("select-thinking")[1], ["max"]);

	// Reset button returns to model default (xhigh)
	await wrapper.find(".rcm-reset-btn").trigger("click");
	assert.deepEqual(wrapper.emitted("select-thinking")[2], ["xhigh"]);

	// Ultra tier class activates at max
	await wrapper.setProps({ effectiveThinking: "max" });
	assert.equal(wrapper.find(".rcm-slider").classes().includes("is-ultra"), true);
	assert.match(wrapper.find(".rcm-think-sub").text(), /深度推理/);

	// Strategy and Fast actions emit expected events
	await wrapper.find(".rcm-strategy-btn").trigger("click");
	assert.deepEqual(wrapper.emitted("select-context-strategy")[0], ["model_summary"]);
	await wrapper.find(".rcm-fast-btn").trigger("click");
	assert.equal(wrapper.emitted("toggle-fast-mode").length, 1);
	wrapper.unmount();
});

test("unknown model without thinking or Fast degrades cleanly without breaking layout", async () => {
	const unknown = sampleModels[5];
	const wrapper = mountMenu({
		currentModel: unknown.key,
		currentModelInfo: unknown,
		currentThinkLevels: [],
		effectiveThinking: "off",
		supportsThinking: false,
		fastSupported: false,
		currentFast: false,
	});
	assert.equal(wrapper.find(".rcm-slider").classes().includes("is-disabled"), true);
	assert.match(wrapper.find(".rcm-slider-disabled-text").text(), /未声明思考强度/);
	assert.equal(wrapper.find(".rcm-fast-btn").attributes("disabled"), "");
	assert.match(wrapper.find(".rcm-specs").text(), /未声明 \/ 自动/);
	wrapper.unmount();
});

test("favorites toggle persists and filters via the Favorites rail item", async () => {
	const wrapper = mountMenu();
	const starBtns = wrapper.findAll(".rcm-star-btn");
	await starBtns[1].trigger("click"); // Claude Opus 5.5
	const favRail = wrapper.findAll(".rcm-rail-item")[0];
	await favRail.trigger("click");
	assert.deepEqual(wrapper.findAll(".rcm-model-name").map((el) => el.text()), ["Claude Opus 5.5"]);
	await wrapper.find(".rcm-star-btn").trigger("click");
	assert.match(wrapper.find(".rcm-empty").text(), /还没有收藏的模型/);
	wrapper.unmount();
});

test("Agent tab supports follow-main model, follow-main thinking slider step, tri-state Fast, and resets to main on reopen", async () => {
	const wrapper = mountMenu({ agentModel: "", agentThinkLevel: "", agentFastMode: null, agentEffectiveThinking: "low" });
	const tabs = wrapper.findAll(".rcm-scope-tab");
	await tabs[1].trigger("click");
	assert.equal(wrapper.find(".follow-model-row").attributes("aria-pressed"), "true");
	assert.match(wrapper.find(".rcm-channel-note").text(), /跟随主会话模型/);
	assert.equal(wrapper.find(".rcm-think-title").text(), "跟随主会话");
	assert.match(wrapper.find(".rcm-think-sub").text(), /同步主会话（低）/);
	assert.equal(wrapper.find(".rcm-fast-btn").text(), "Fast 跟随");

	// Fast cycles follow -> on -> off -> follow
	await wrapper.find(".rcm-fast-btn").trigger("click");
	assert.deepEqual(wrapper.emitted("select-agent-fast")[0], [true]);
	await wrapper.setProps({ agentFastMode: true });
	await wrapper.find(".rcm-fast-btn").trigger("click");
	assert.deepEqual(wrapper.emitted("select-agent-fast")[1], [false]);
	await wrapper.setProps({ agentFastMode: false });
	await wrapper.find(".rcm-fast-btn").trigger("click");
	assert.deepEqual(wrapper.emitted("select-agent-fast")[2], [null]);

	// Reopening resets tab back to main
	await wrapper.setProps({ open: false });
	await wrapper.setProps({ open: true });
	await nextTick();
	assert.equal(wrapper.findAll(".rcm-scope-tab")[0].attributes("aria-selected"), "true");
	wrapper.unmount();
});

test("stacked mobile/compact mode renders family pills, channel strip, and close button", async () => {
	const wrapper = mountMenu({ stacked: true, showClose: true });
	assert.equal(wrapper.find(".rcm-rail").exists(), false);
	assert.ok(wrapper.find(".rcm-family-pills").exists());
	assert.ok(wrapper.find(".rcm-stacked-channels").exists());
	assert.deepEqual(wrapper.findAll(".rcm-ch-pill").map((el) => el.text()), ["OpenAI", "Parrot备用"]);
	await wrapper.find(".rcm-close-btn").trigger("click");
	assert.equal(wrapper.emitted("close").length, 1);
	wrapper.unmount();
});

test("stacked picker shows channel-specific context windows and keeps main usage out of Agent settings", async () => {
	const alternate = { ...sampleModels[1], contextWindow: 800000 };
	const wrapper = mountMenu({ stacked: true, models: [sampleModels[0], alternate, sampleModels[5]] });
	const details = () => wrapper.get(".rcm-context").text();
	assert.deepEqual(wrapper.findAll(".rcm-window-value").map(el => el.text()), ["1.05M", "未声明"]);
	assert.equal(wrapper.get(".rcm-channel-count").text(), "2 渠道");
	assert.equal(wrapper.get(".model-select").attributes("aria-label"), "GPT-6 Astra（OpenAI/gpt-6-astra）");
	assert.equal(wrapper.get(".model-select").attributes("aria-description"), "上下文 1.05M");
	assert.match(details(), /上下文 1\.05M.*待实测.*压缩阈值 300K/);
	await wrapper.setProps({ modelQuery: "Parrot备用", contextUsedDisplay: "216K" });
	assert.equal(wrapper.get(".rcm-window-value").text(), "800K");
	assert.match(details(), /上下文 1\.05M.*已用 216K/);
	await wrapper.get(".model-select").trigger("click");
	await wrapper.setProps({ modelQuery: "", currentModel: wrapper.emitted("select-model")[0][0].key, agentEffectiveModel: alternate.key });
	assert.match(details(), /上下文 800K.*压缩阈值 500K/);
	await wrapper.findAll(".rcm-scope-tab")[1].trigger("click");
	assert.match(details(), /上下文 800K.*压缩阈值 500K/);
	assert.doesNotMatch(details(), /已用|216K/);
	await wrapper.setProps({ agentModel: sampleModels[5].key });
	assert.match(details(), /上下文 未声明.*压缩阈值 自动/);
	wrapper.unmount();
});

test("searching by provider name selects that matching channel when clicking a multi-channel model", async () => {
	const wrapper = mountMenu({ modelQuery: "Parrot备用", currentModel: "OpenAI/gpt-6-astra", currentModelInfo: sampleModels[0] });
	const rowBtn = wrapper.find(".model-select");
	await rowBtn.trigger("click");
	assert.equal(wrapper.emitted("select-model")[0][0].key, "Parrot备用/gpt-6-astra");
	wrapper.unmount();
});

test("single thinking level renders as a fixed filled slider rather than an empty draggable track", () => {
	const singleModel = { ...sampleModels[0], key: "Parrot/qwen-fixed", id: "qwen-fixed", label: "Qwen Fixed", thinkingLevels: ["high"], defaultThinkingLevel: "high" };
	const wrapper = mountMenu({
		models: [singleModel],
		currentModel: singleModel.key,
		currentModelInfo: singleModel,
		currentThinkLevels: ["high"],
		effectiveThinking: "high",
		supportsThinking: true,
	});
	const slider = wrapper.find(".rcm-slider");
	assert.equal(slider.classes().includes("is-fixed"), true);
	assert.equal(slider.classes().includes("is-disabled"), true);
	assert.equal(slider.classes().includes("is-level-zero"), false);
	assert.equal(slider.attributes("tabindex"), "-1");
	assert.match(wrapper.find(".rcm-think-sub").text(), /仅支持此档位/);
	wrapper.unmount();
});

test("slider holds committed level optimistically until props catch up", async () => {
	const wrapper = mountMenu({ effectiveThinking: "high" });
	await wrapper.find(".rcm-slider").trigger("keydown", { key: "End" });
	assert.deepEqual(wrapper.emitted("select-thinking")[0], ["max"]);
	assert.equal(wrapper.find(".rcm-think-title").text(), "最高");
	assert.equal(wrapper.find(".rcm-slider").classes().includes("is-ultra"), true);
	await wrapper.setProps({ effectiveThinking: "medium" });
	assert.equal(wrapper.find(".rcm-think-title").text(), "中");
	await wrapper.setProps({ effectiveThinking: "low" });
	assert.equal(wrapper.find(".rcm-think-title").text(), "低");
	wrapper.unmount();
});

test("model property icons use official local Lucide SVGs with their license and theme-safe rendering", async () => {
	const iconUrl = new URL("./ModelFeatureIcon.vue", import.meta.url);
	const iconSource = fs.readFileSync(iconUrl, "utf8");
	const { descriptor: icon } = parse(iconSource);
	const imports = [...icon.scriptSetup.content.matchAll(/import (\w+) from '([^']+\.svg)'/g)];
	const paths = Object.fromEntries(imports.map(([, name, path]) => [name, path]));
	assert.deepEqual(Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, path.split("/").at(-1)])), {
		brain: "brain.svg", zap: "zap.svg", compression: "file-archive.svg",
	});
	const icons = Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, "/assets/" + path.split("/").at(-1)]));
	const draw = compile(icon.template.content);
	for (const [name, path] of Object.entries(paths)) {
		const svg = fs.readFileSync(new URL(path, iconUrl), "utf8");
		assert.match(svg, /viewBox="0 0 24 24"/);
		assert.match(svg, /stroke="currentColor"/);
		assert.doesNotMatch(svg, /<script|foreignObject|\son\w+=|href=/i);
		const app = createSSRApp({ render() { return draw.call(this, { icons, name }, []); } });
		const html = await renderToString(app);
		assert.ok(html.includes(icons[name]));
		assert.match(html, /aria-hidden="true"/);
	}
	assert.match(iconSource, /background: currentColor/);
	assert.match(iconSource, /mask: var\(--feature-svg\)/);
	const license = fs.readFileSync(new URL("../../../public/assets/licenses/lucide.txt", import.meta.url), "utf8");
	assert.match(license, /ISC License[\s\S]*2026 Lucide Icons and Contributors/);
	assert.match(fs.readFileSync(new URL("../../assets/model-icons/README.md", import.meta.url), "utf8"), /5d592a96aaeb4a3a09ffd8134f8f5ed878c9a0c5/);
});

test("collapsed model button only labels summary mode visually, retaining accessible strategy, thinking, Fast and tokens", async () => {
	const ch = chipHarness({ modelMenuOpen: false, contextStrategy: "sliding_window", currentFast: true, contextDisplay: "216K / 300K" });
	let html = await ch.renderChip();
	assert.match(html, /class="run-config-chip-model">GPT-6 Astra</);
	assert.doesNotMatch(html, /run-config-chip-strategy|滑窗压缩/);
	const button = html.match(/^<button[^>]*>/)[0];
	assert.match(button, /aria-label="运行配置"/);
	assert.match(button, /aria-description="上下文压缩：滑动窗口，思考强度：极高，Fast 模式已开启"/);
	assert.equal(ch.bindings.runConfigMetaText, "极高 · Fast · 216K / 300K");
	ch.bindings.props.contextStrategy = "model_summary";
	html = await ch.renderChip();
	assert.match(html, /class="run-config-chip-strategy" aria-label="上下文压缩：模型摘要">摘要压缩</);
	assert.deepEqual(ch.calls, []);
});

test("collapsed status row follows effective thinking and Fast, omitting off states", async () => {
	const ch = chipHarness({ modelMenuOpen: false, currentFast: false, effectiveThinking: "low" });
	let html = await ch.renderChip();
	assert.match(html.match(/^<button[^>]*>/)[0], /aria-description="上下文压缩：滑动窗口，思考强度：低"/);
	assert.match(html, /class="run-config-status-thinking">低</);
	assert.doesNotMatch(html, /run-config-status-fast/);
	ch.bindings.props.effectiveThinking = "off";
	ch.bindings.props.currentFast = true;
	html = await ch.renderChip();
	assert.match(html.match(/^<button[^>]*>/)[0], /aria-description="上下文压缩：滑动窗口，Fast 模式已开启"/);
	assert.doesNotMatch(html, /run-config-status-thinking/);
	ch.bindings.props.currentFast = false;
	html = await ch.renderChip();
	assert.doesNotMatch(html, /run-config-chip-status/);
});

test("collapsed model selector leaves compaction counts to the usage summary for both strategies", async () => {
	const ch = chipHarness({ modelMenuOpen: false, contextStrategy: "sliding_window", contextUsage: { known: true, compactionCount: 0 } });
	let html = await ch.renderChip();
	assert.doesNotMatch(html, /run-config-chip-strategy|滑窗压缩/);
	ch.bindings.props.contextUsage = { known: true, compactionCount: 2 };
	assert.equal(await ch.renderChip(), html);
	ch.bindings.props.contextStrategy = "model_summary";
	html = await ch.renderChip();
	assert.match(html, /class="run-config-chip-strategy" aria-label="上下文压缩：模型摘要">摘要压缩</);
});

const viewSource = fs.readFileSync(new URL("./ConsoleView.vue", import.meta.url), "utf8");
function viewSection(start, end) {
	const from = viewSource.indexOf(start);
	const to = viewSource.indexOf(end, from);
	assert.ok(from >= 0 && to > from, `ConsoleView section: ${start}`);
	return viewSource.slice(from, to);
}

function localConfigHarness({ mainLevels = ["off", "low", "medium", "high"], agentLevels = ["low", "medium"] } = {}) {
	const context = vm.createContext({
		computed, ref, modelDefaultThinking, modelThinkingLevels, thinkingLabel,
		props: { conversationUuid: "local:new" }, isLocalConversation: ref(true),
		chatState: ref({ model: "old/model", effectiveThinkingLevel: "xhigh" }),
		localModel: ref(""), localThinking: ref(""), localFast: ref(false),
		localAgentModel: ref(""), localAgentThinking: ref(""), localAgentFast: ref(null),
		localContextStrategy: ref("sliding_window"), DEFAULT_NEW_CONVERSATION_THINKING: "high",
		localImageOneTurn: ref(normalizeImageOneTurn()), normalizeImageOneTurn,
		localPromptTemplate: ref(""), normalizePromptTemplate,
		currentPrimaryModelKey: ref("test/main"), primaryModelKey: ref("test/main"),
		modelOptions: ref([
			{ key: "test/main", thinkingLevels: mainLevels, defaultThinkingLevel: mainLevels.length ? "high" : "" },
			{ key: "test/agent", thinkingLevels: agentLevels, defaultThinkingLevel: agentLevels.length ? "low" : "" },
		]),
		pinnedActiveTurnIndex: null, readingAnchor: null, activeTurnIndex: ref(0),
		messages: ref([]), lastStats: ref(null), running: ref(false), foregroundRunning: ref(false),
		rootTurnRunning: ref(false), runStartedAt: ref(0), status: ref(""),
		closeWs() {}, clearUiCaches() {}, resetOperationStore() {}, clearActiveRun() {},
		normalizeLedgerUsageBaseline: (value) => value,
	});
	vm.runInContext([
		"const displayedRunConfig = computed(() => chatState.value);",
		viewSection("const currentModel = computed(", "const agentFastSupported = computed("),
		viewSection("function primaryModelInfo()", "async function loadLocalRunDefaults("),
		viewSection("function resetLocalConversationState(", "function detailKey("),
		viewSection("function buildLocalAgentRunConfig(", "async function saveAgentRunConfig("),
	].join("\n"), context);
	return vm.runInContext(`({chatState, localThinking, effectiveThinking, agentModel, agentThinkLevel,
		agentThinkLevels, agentSupportsThinking, agentEffectiveThinking, agentDefaultThinkingLabel,
		applyLocalRunDefaults, resetLocalConversationState, buildLocalAgentRunConfig, completeLocalRunConfig})`, context);
}

for (const [name, defaults, capabilities, expected, sourceLabel] of [
	["same model follows low instead of high default", { mainThinkingLevel: "low" }, {}, "low", "main"],
	["different model follows supported medium", { mainThinkingLevel: "medium", agentModel: "test/agent" }, {}, "medium", "main"],
	["off remains a valid inherited value", { mainThinkingLevel: "off" }, {}, "off", "main"],
	["unsupported high falls back to Agent model default", { mainThinkingLevel: "high", agentModel: "test/agent" }, {}, "low", "model_default"],
	["unsupported off also falls back to Agent model default", { mainThinkingLevel: "off", agentModel: "test/agent" }, {}, "low", "model_default"],
	["Agent with no thinking capability uses off", { mainThinkingLevel: "high", agentModel: "test/agent" }, { agentLevels: [] }, "off", "model_default"],
	["main with no thinking capability supplies off", { mainThinkingLevel: "high", agentModel: "test/agent" }, { mainLevels: [], agentLevels: ["off", "low"] }, "off", "main"],
	["unset main thinking uses its effective model default", { agentModel: "test/agent" }, { agentLevels: ["low", "high"] }, "high", "main"],
]) {
	test(`local Agent preview: ${name}`, () => {
		const local = localConfigHarness(capabilities);
		local.applyLocalRunDefaults(defaults);
		local.resetLocalConversationState();
		const config = local.chatState.value.agentRunConfig;
		assert.equal(config.thinkLevel, "");
		assert.equal(config.effective.thinkLevel, expected);
		assert.equal(config.effective.source.thinkLevel, sourceLabel);
		assert.equal(local.completeLocalRunConfig().agentThinkLevel, "");
	});
}

test("local Agent preview preserves explicit thinking, including off", () => {
	for (const explicit of ["high", "off"]) {
		const local = localConfigHarness();
		local.applyLocalRunDefaults({ mainThinkingLevel: "low", agentThinkLevel: explicit });
		local.resetLocalConversationState();
		const config = local.chatState.value.agentRunConfig;
		assert.equal(config.thinkLevel, explicit);
		assert.equal(config.effective.thinkLevel, explicit);
		assert.equal(config.effective.source.thinkLevel, "conversation");
	}
});

for (const running of [false, true]) {
	test(`selecting Agent follow confirms main conversation${running ? " for next new Agent" : ""}`, async () => {
		const notices = [];
		const patches = [];
		const context = vm.createContext({
			running: ref(running), activeConversationUuid: ref("conversation"), isLocalConversation: ref(false),
			runConfigSaves: { enqueue: async (_uuid, save) => { await save(); return { applied: true }; } },
			Api: { conversationSetAgentRunConfig: async (_uuid, patch) => patches.push(patch) },
			isRunConfigInteractionCurrent: () => true,
			ElMessage: { success: (text) => notices.push(text), error: (error) => { throw error; } },
			apiError: (error) => error,
		});
		vm.runInContext(viewSection("async function saveAgentRunConfig(", "async function selectAgentFast("), context);
		await vm.runInContext('selectAgentThinking("")', context);
		assert.equal(patches[0].thinkLevel, "");
		assert.deepEqual(notices, [`Agent 思考已跟随主会话${running ? "，下一次新 Agent 生效" : ""}`]);
	});
}
