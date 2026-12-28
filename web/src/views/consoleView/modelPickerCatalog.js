export const MODEL_FAMILIES = [
	{ id: "openai", label: "OpenAI" },
	{ id: "anthropic", label: "Anthropic" },
	{ id: "gemini", label: "Gemini" },
	{ id: "glm", label: "GLM" },
	{ id: "deepseek", label: "DeepSeek" },
	{ id: "grok", label: "Grok" },
	{ id: "qwen", label: "Qwen" },
	{ id: "kimi", label: "Kimi" },
	{ id: "other", label: "其他" },
];

export const FAMILY_LABEL_MAP = Object.fromEntries(MODEL_FAMILIES.map((f) => [f.id, f.label]));

const DEFAULT_WINDOW_TRIGGER_RATIO = 0.7;

export const THINKING_LEVEL_LABELS = {
	"": "跟随主会话",
	off: "关闭",
	minimal: "极简",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "极高",
	max: "最高",
};

export const COMPACT_THINKING_LABELS = {
	off: "关闭",
	minimal: "极简",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "极高",
	max: "最高",
};

export function compactThinkingLabel(level) {
	return COMPACT_THINKING_LABELS[level] || level || "默认";
}

export function sliderThinkingLabel(level) {
	if (level === "") return "跟随主会话";
	return THINKING_LEVEL_LABELS[level] || level || "默认";
}

export function modelIdPart(model) {
	if (!model) return "";
	const explicit = String(model.id || "").trim();
	if (explicit) return explicit;
	const key = String(model.key || "").trim();
	if (!key) return String(model.label || model.name || "").trim();
	const slash = key.indexOf("/");
	return slash >= 0 ? key.slice(slash + 1).trim() : key;
}

export function modelProviderPart(model) {
	if (!model) return "";
	const explicit = String(model.provider || "").trim();
	if (explicit) return explicit;
	const key = String(model.key || "").trim();
	const slash = key.indexOf("/");
	return slash > 0 ? key.slice(0, slash).trim() : "default";
}

export function detectModelFamily(model) {
	const id = modelIdPart(model);
	const label = String(model?.label || model?.name || "").trim();
	const text = `${id} ${label}`.toLowerCase();
	if (/(^|[\s/_.-])(gpt|o[134](?:$|[\s/_.-])|codex|chatgpt)/.test(text)) return "openai";
	if (/claude/.test(text)) return "anthropic";
	if (/gemini|gemma/.test(text)) return "gemini";
	if (/deepseek/.test(text)) return "deepseek";
	if (/(^|[\s/_.-])(glm|chatglm)/.test(text)) return "glm";
	if (/grok/.test(text)) return "grok";
	if (/qwen|qwq/.test(text)) return "qwen";
	if (/kimi|moonshot/.test(text)) return "kimi";
	return "other";
}

export function canonicalModelId(model) {
	const id = modelIdPart(model);
	if (id) return id.toLowerCase();
	const label = String(model?.label || model?.name || model?.key || "").trim();
	return label.toLowerCase();
}

function fmtTokensLite(n) {
	const value = Number(n || 0);
	if (!Number.isFinite(value) || value <= 0) return "0";
	if (value >= 1000000) {
		const m = value / 1000000;
		return `${m >= 10 ? m.toFixed(1) : m.toFixed(2).replace(/\.?0+$/, "")}M`;
	}
	if (value >= 1000) {
		const k = value / 1000;
		return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
	}
	return String(Math.round(value));
}

function modelDisplayLabel(model) {
	if (!model) return "";
	return String(model.label || model.name || modelIdPart(model) || model.key || "").trim();
}

export function buildLogicalCatalog(models = []) {
	const logicalModels = [];
	const byCid = new Map();
	const byKey = new Map();

	for (const raw of models || []) {
		if (!raw || !raw.key) continue;
		byKey.set(raw.key, raw);
		const cid = canonicalModelId(raw) || String(raw.key).toLowerCase();
		let group = byCid.get(cid);
		if (!group) {
			group = {
				cid,
				name: modelDisplayLabel(raw),
				family: detectModelFamily(raw),
				channels: [],
			};
			byCid.set(cid, group);
			logicalModels.push(group);
		}
		if (!group.channels.some((entry) => entry.key === raw.key)) {
			group.channels.push(raw);
		}
	}

	const familyCounts = new Map();
	for (const item of logicalModels) {
		familyCounts.set(item.family, (familyCounts.get(item.family) || 0) + 1);
	}
	const activeFamilies = MODEL_FAMILIES
		.filter((f) => familyCounts.has(f.id))
		.map((f) => ({ ...f, count: familyCounts.get(f.id) }));

	return { logicalModels, byCid, byKey, activeFamilies };
}

export function filterLogicalCatalog(catalog, { family = "__all__", query = "", favorites = new Set() } = {}) {
	const q = String(query || "").trim().toLowerCase();
	if (q) {
		const hits = catalog.logicalModels.filter((group) => {
			const channelText = group.channels
				.map((ch) => `${ch.key || ""} ${ch.provider || ""} ${ch.label || ""} ${ch.id || ""} ${ch.protocol || ""}`)
				.join(" ");
			const hay = `${group.name} ${group.cid} ${group.family} ${FAMILY_LABEL_MAP[group.family] || ""} ${channelText}`.toLowerCase();
			return hay.includes(q);
		});
		const byFamily = new Map();
		for (const item of hits) {
			const label = FAMILY_LABEL_MAP[item.family] || "其他";
			if (!byFamily.has(label)) byFamily.set(label, []);
			byFamily.get(label).push(item);
		}
		return {
			isSearch: true,
			sections: Array.from(byFamily.entries()).map(([title, items]) => ({ title, items })),
		};
	}

	if (family === "__fav__") {
		const items = catalog.logicalModels.filter((g) => favorites.has(g.cid));
		return {
			isSearch: false,
			emptyTitle: "还没有收藏的模型",
			emptySub: "将鼠标移到模型行，点击右侧星标即可收藏",
			sections: items.length ? [{ title: "", items }] : [],
		};
	}

	if (family === "__all__") {
		const sections = catalog.activeFamilies
			.map((f) => ({
				title: f.label,
				items: catalog.logicalModels.filter((g) => g.family === f.id),
			}))
			.filter((sec) => sec.items.length > 0);
		return { isSearch: false, sections };
	}

	const items = catalog.logicalModels.filter((g) => g.family === family);
	return {
		isSearch: false,
		sections: items.length ? [{ title: "", items }] : [],
	};
}

export function rolloverTriggerForModel(model) {
	const explicit = Number(model?.rolloverTriggerTokens || 0);
	if (explicit > 0) return explicit;
	const cw = Number(model?.contextWindow || 0);
	if (!cw) return 0;
	const ratio = Number(model?.windowTriggerRatio || DEFAULT_WINDOW_TRIGGER_RATIO);
	return Math.round(cw * ratio);
}

export function formatContextSummary(model) {
	const cw = Number(model?.contextWindow || 0);
	const trigger = rolloverTriggerForModel(model);
	const cwText = cw > 0 ? fmtTokensLite(cw) : "未声明";
	const trText = trigger > 0 ? fmtTokensLite(trigger) : "自动";
	return `${cwText} / ${trText}`;
}

export function formatMaxTokens(model) {
	const max = Number(model?.maxTokens || 0);
	return max > 0 ? fmtTokensLite(max) : "未声明";
}

export function formatInputModalities(model) {
	const raw = Array.isArray(model?.input) ? model.input : [];
	if (!raw.length) return "文本";
	const map = { text: "文本", image: "图片", pdf: "PDF", audio: "音频", video: "视频" };
	return raw.map((item) => map[String(item).toLowerCase()] || item).join(" · ");
}

export function isUltraThinkingLevel(level, steps = []) {
	if (!level || !Array.isArray(steps) || steps.length < 2) return false;
	const idx = steps.indexOf(level);
	return (level === "max" || level === "xhigh") && idx === steps.length - 1;
}
