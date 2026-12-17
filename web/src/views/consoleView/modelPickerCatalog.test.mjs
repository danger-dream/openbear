import test from "node:test";
import assert from "node:assert/strict";
import {
	buildLogicalCatalog,
	canonicalModelId,
	detectModelFamily,
	filterLogicalCatalog,
	formatContextSummary,
	formatInputModalities,
	formatMaxTokens,
	isUltraThinkingLevel,
} from "./modelPickerCatalog.js";

test("detectModelFamily classifies major families and sends unknown custom models to other", () => {
	assert.equal(detectModelFamily({ key: "OpenAI/gpt-6-astra", id: "gpt-6-astra", label: "GPT-6 Astra" }), "openai");
	assert.equal(detectModelFamily({ key: "OpenAI/o3-mini", id: "o3-mini" }), "openai");
	assert.equal(detectModelFamily({ key: "Anthropic/claude-opus-5-5", id: "claude-opus-5-5" }), "anthropic");
	assert.equal(detectModelFamily({ key: "OpenAI/gemini-4-neon", id: "gemini-4-neon" }), "gemini");
	assert.equal(detectModelFamily({ key: "GLM/glm-5.3", id: "glm-5.3" }), "glm");
	assert.equal(detectModelFamily({ key: "OpenAI/deepseek-v4.1-flash", id: "deepseek-v4.1-flash" }), "deepseek");
	assert.equal(detectModelFamily({ key: "OpenAI/grok-4.7", id: "grok-4.7" }), "grok");
	assert.equal(detectModelFamily({ key: "Parrot/qwen3-coder", id: "qwen3-coder" }), "qwen");
	assert.equal(detectModelFamily({ key: "Parrot/kimi-k2", id: "kimi-k2" }), "kimi");
	assert.equal(detectModelFamily({ key: "公司内网/ms-agri-72b-v3", id: "ms-agri-72b-v3" }), "other");
	assert.equal(detectModelFamily({ key: "custom/internal-ocr-router", id: "internal-ocr-router" }), "other");
});

test("buildLogicalCatalog merges same model across providers case-insensitively and preserves channel list", () => {
	const models = [
		{ key: "OpenAI/GLM-5.3", id: "GLM-5.3", provider: "OpenAI", label: "GLM-5.3" },
		{ key: "GLM/glm-5.3", id: "glm-5.3", provider: "GLM", label: "GLM-5.3" },
		{ key: "Parrot备用/glm-5.3", id: "glm-5.3", provider: "Parrot备用", label: "GLM-5.3" },
		{ key: "公司内网/ms-agri-72b-v3", id: "ms-agri-72b-v3", provider: "公司内网", label: "ms-agri-72b-v3" },
		{ key: "备用节点/ms-agri-72b-v3", id: "ms-agri-72b-v3", provider: "备用节点", label: "ms-agri-72b-v3" },
	];
	const catalog = buildLogicalCatalog(models);
	assert.equal(catalog.logicalModels.length, 2);
	assert.equal(canonicalModelId(models[0]), "glm-5.3");
	assert.equal(catalog.byCid.get("glm-5.3").channels.length, 3);
	assert.deepEqual(
		catalog.byCid.get("glm-5.3").channels.map((c) => c.provider),
		["OpenAI", "GLM", "Parrot备用"],
	);
	assert.equal(catalog.byCid.get("ms-agri-72b-v3").family, "other");
	assert.equal(catalog.byCid.get("ms-agri-72b-v3").channels.length, 2);
	assert.deepEqual(
		catalog.activeFamilies.map((f) => `${f.id}:${f.count}`),
		["glm:1", "other:1"],
	);
});

test("filterLogicalCatalog supports all, favorites, single family, and cross-provider search", () => {
	const catalog = buildLogicalCatalog([
		{ key: "OpenAI/gpt-6-astra", id: "gpt-6-astra", provider: "OpenAI", label: "GPT-6 Astra" },
		{ key: "Anthropic/claude-opus-5-5", id: "claude-opus-5-5", provider: "Anthropic", label: "Claude Opus 5.5" },
		{ key: "公司内网/internal-ocr", id: "internal-ocr", provider: "公司内网", label: "internal-ocr" },
	]);
	const all = filterLogicalCatalog(catalog, { family: "__all__" });
	assert.deepEqual(all.sections.map((s) => s.title), ["OpenAI", "Anthropic", "其他"]);

	const favEmpty = filterLogicalCatalog(catalog, { family: "__fav__", favorites: new Set() });
	assert.equal(favEmpty.sections.length, 0);
	assert.match(favEmpty.emptyTitle, /收藏/);

	const favOne = filterLogicalCatalog(catalog, { family: "__fav__", favorites: new Set(["claude-opus-5-5"]) });
	assert.equal(favOne.sections[0].items.length, 1);
	assert.equal(favOne.sections[0].items[0].cid, "claude-opus-5-5");

	const byProviderSearch = filterLogicalCatalog(catalog, { family: "openai", query: "公司内网" });
	assert.equal(byProviderSearch.isSearch, true);
	assert.equal(byProviderSearch.sections.length, 1);
	assert.equal(byProviderSearch.sections[0].title, "其他");
	assert.equal(byProviderSearch.sections[0].items[0].cid, "internal-ocr");
});

test("ultra tier and spec formatters degrade cleanly for unknown models", () => {
	assert.equal(isUltraThinkingLevel("max", ["low", "medium", "high", "max"]), true);
	assert.equal(isUltraThinkingLevel("xhigh", ["low", "high", "xhigh"]), true);
	assert.equal(isUltraThinkingLevel("xhigh", ["low", "high", "xhigh", "max"]), false);
	assert.equal(isUltraThinkingLevel("high", ["low", "medium", "high"]), false);
	assert.equal(formatContextSummary({ contextWindow: 0, rolloverTriggerTokens: 0 }), "未声明 / 自动");
	assert.equal(formatMaxTokens({ maxTokens: 0 }), "未声明");
	assert.equal(formatInputModalities({ input: ["text", "image", "pdf"] }), "文本 · 图片 · PDF");
	assert.equal(formatInputModalities({}), "文本");
});
