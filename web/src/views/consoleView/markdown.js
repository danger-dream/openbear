import MarkdownIt from "markdown-it";
import { contextResourceUrl, onSessionEnd } from '../../sessionBoundary.js';
import cjkFriendly from "markdown-it-cjk-friendly";
import texmath from "markdown-it-texmath";
import "highlight.js/styles/github.css";
import "markdown-it-texmath/css/texmath.css";
import { highlighterFor, lazyKatex, markdownLibsVersion, onMarkdownLibsLoaded } from "./markdownLibs.js";
import { referenceFromUrl, referenceKey, boundReference, preserveReferenceDestinations } from "../../references/codec.js";
import { referenceChipOpen, referenceChipClose, escapeReferenceHtml } from "../../references/presentation.js";

const MAX_HIGHLIGHT_CHARS = 8000;
// The server rewrites these to artifact URLs only once a segment is complete.
const PENDING_ARTIFACT_PATH_RE = /^(?:\.\/)?workspace\/artifacts\//;
const MARKDOWN_CACHE_LIMIT = 220;
const MARKDOWN_CACHE_MAX_SOURCE_CHARS = 120000;
const PLAIN_TEXT_CACHE_LIMIT = 500;
const PLAIN_TEXT_CACHE_MAX_SOURCE_CHARS = 80000;
const markdownCache = new Map();
const plainTextCache = new Map();
onSessionEnd(() => { markdownCache.clear(); plainTextCache.clear(); });
onMarkdownLibsLoaded(() => markdownCache.clear());

export function escapeHtmlText(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");
}

export function highlightCodeHtml(code, lang = "", {maxChars = MAX_HIGHLIGHT_CHARS} = {}) {
	const source = String(code ?? "");
	const language = String(lang || "").trim().split(/\s+/)[0];
	markdownLibsVersion();
	try {
		const hljs = source.length <= maxChars ? highlighterFor(language) : null;
		if (hljs) return hljs.highlight(source, {language}).value;
	} catch {
		// Safe escaped text is the reliable fallback for unknown grammars.
	}
	return escapeHtmlText(source);
}

function createMarkdownRenderer({highlightCode = true} = {}) {
	let renderer;
	renderer = new MarkdownIt({
		html: false,
		linkify: true,
		breaks: true,
		typographer: true,
		highlight(code, lang) {
			try {
				const language = String(lang || "").trim().split(/\s+/)[0];
				const hljs = highlightCode && String(code || "").length <= MAX_HIGHLIGHT_CHARS ? highlighterFor(language) : null;
				if (hljs) return hljs.highlight(code, {language}).value;
				return renderer.utils.escapeHtml(code);
			} catch {
				return renderer.utils.escapeHtml(code);
			}
		},
	});
	// CommonMark rejects closing ** after Chinese punctuation when followed by
	// text (e.g. **中文。**Vue). Apply the same CJK rules to live and final output.
	renderer.use(cjkFriendly);
	renderer.use(texmath, {
		engine: lazyKatex,
		delimiters: ["dollars", "brackets"],
		katexOptions: {throwOnError: false, strict: "ignore"},
	});

	function renderCodeBlock(code, lang = "") {
		const source = String(code || "");
		const language = String(lang || "").trim().split(/\s+/)[0];
		const hljs = highlightCode && source.length <= MAX_HIGHLIGHT_CHARS ? highlighterFor(language) : null;
		const label = language || "代码块";
		const escapedLabel = renderer.utils.escapeHtml(label);
		const className = language ? ` language-${renderer.utils.escapeHtml(language)}` : "";
		let highlighted;
		try {
			highlighted = hljs ? hljs.highlight(source, {language}).value : renderer.utils.escapeHtml(source);
		} catch {
			highlighted = renderer.utils.escapeHtml(source);
		}
		const muted = highlightCode && source.length > MAX_HIGHLIGHT_CHARS ? `<em>已跳过高亮，避免大代码块卡顿</em>` : "";
		return `<div class="md-code-block"><div class="md-code-head"><span>${escapedLabel}</span>${muted}<button type="button" class="md-code-copy" title="复制代码">复制</button></div><pre><code class="hljs${className}">${highlighted}</code></pre></div>`;
	}

	renderer.renderer.rules.fence = (tokens, idx) => renderCodeBlock(tokens[idx].content || "", tokens[idx].info || "");
	renderer.renderer.rules.code_block = (tokens, idx) => renderCodeBlock(tokens[idx].content || "", "");
	renderer.renderer.rules.link_open = (tokens, idx, options, env, self) => {
		const token = tokens[idx];
		const href = token.attrGet("href") || "";
		if (env.streaming && PENDING_ARTIFACT_PATH_RE.test(href)) {
			let end = idx + 1;
			while (end < tokens.length && tokens[end].type !== "link_close") end++;
			if (end < tokens.length) {
				tokens[end].meta = {...(tokens[end].meta || {}), pendingArtifact: true};
				return `<span class="md-artifact-pending" title="本段输出完成后可打开">`;
			}
		}
		if (href.startsWith("openbear://ref/")) {
			let end = idx + 1;
			while (end < tokens.length && tokens[end].type !== "link_close") end++;
			const label = tokens.slice(idx + 1, end).map(item => item.content || "").join("");
			let reference = referenceFromUrl(href, label);
			if (reference && end < tokens.length) {
				const binding = env.referenceBindings?.[env.referenceIndex++];
				// Frozen metadata is authoritative for old messages too. Do not
				// advertise mention-only when an older parser froze content.
				if (binding && referenceKey({...binding, mode: ''}) === referenceKey({...reference, mode: ''})) {
					reference = boundReference(reference,binding);
				}
				for (let index = idx + 1; index < end; index++) { tokens[index].type = "text"; tokens[index].content = ""; }
				tokens[end].meta = {...(tokens[end].meta || {}), referenceConsumed: true};
				return referenceChipOpen(reference) + escapeReferenceHtml(reference.label) + referenceChipClose(reference);
			}
		}
		token.attrSet('href', contextResourceUrl(href));
		token.attrSet("target", "_blank");
		token.attrSet("rel", "noopener noreferrer");
		return self.renderToken(tokens, idx, options);
	};
	const imageRule = renderer.renderer.rules.image;
	renderer.renderer.rules.image = (tokens, idx, options, env, self) => {
		if (env.streaming && PENDING_ARTIFACT_PATH_RE.test(tokens[idx].attrGet('src') || '')) {
			const alt = self.renderInlineAsText(tokens[idx].children || [], options, env).trim();
			return `<span class="md-artifact-pending is-image">图片准备中${alt ? `：${renderer.utils.escapeHtml(alt)}` : ""}</span>`;
		}
		tokens[idx].attrSet('src', contextResourceUrl(tokens[idx].attrGet('src')));
		tokens[idx].attrSet('referrerpolicy', 'no-referrer');
		return imageRule(tokens, idx, options, env, self);
	};
	renderer.renderer.rules.link_close = (tokens, idx, options, _env, self) => tokens[idx].meta?.referenceConsumed ? "" : tokens[idx].meta?.pendingArtifact ? "</span>" : self.renderToken(tokens, idx, options);
	// Keep the inline source only when rendering would lose Markdown (links,
	// code, emphasis, typography). Plain cells can be copied from textContent.
	function tableCell(tokens, idx, options, env, self) {
		const inline = tokens[idx + 1];
		if (!env.streaming && inline?.type === "inline" && inline.content) {
			const children = inline.children;
			if (children?.length !== 1 || children[0].type !== "text" || children[0].content !== inline.content) {
				tokens[idx].attrSet("data-md-source", inline.content);
			}
		}
		return self.renderToken(tokens, idx, options);
	}
	renderer.renderer.rules.th_open = tableCell;
	renderer.renderer.rules.td_open = tableCell;
	renderer.renderer.rules.table_open = () => `<div class="md-table-scroll"><table>`;
	renderer.renderer.rules.table_close = () => `</table></div>`;
	return renderer;
}

const md = createMarkdownRenderer({highlightCode: true});
const liveMd = createMarkdownRenderer({highlightCode: false});

function touchCache(cache, key, value, limit) {
	cache.delete(key);
	cache.set(key, value);
	while (cache.size > limit) cache.delete(cache.keys().next().value);
	return value;
}

export function decodeHtml(text) {
	if (!text || !/[&<]/.test(text)) return String(text || "");
	const el = document.createElement("textarea");
	el.innerHTML = String(text || "");
	return el.value;
}

function inlineCode(text) {
	const raw = decodeHtml(text).replace(/`/g, "ˋ");
	return `\`${raw}\``;
}

let markdownCodePlaceholderSeq = 0;
const FENCED_MARKDOWN_CODE_RE = /(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?)(?:\n[ \t]*\3[ \t]*(?=\n|$)|$)/g;
const INLINE_MARKDOWN_CODE_RE = /(`+)[^\n]*?\1/g;

function escapeRegExp(value) {
	return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function protectMarkdownCode(text) {
	const slots = [];
	const prefix = `\uE000OPENBEAR_MD_CODE_${markdownCodePlaceholderSeq++}_`;
	const suffix = "_\uE000";
	const stash = (raw) => {
		const key = `${prefix}${slots.length}${suffix}`;
		slots.push(raw);
		return key;
	};
	let s = String(text || "");
	s = s.replace(FENCED_MARKDOWN_CODE_RE, stash);
	s = s.replace(INLINE_MARKDOWN_CODE_RE, stash);
	const slotRe = new RegExp(`${escapeRegExp(prefix)}(\\d+)${escapeRegExp(suffix)}`, "g");
	return {
		text: s,
		restore(value) {
			return String(value || "").replace(slotRe, (_, index) => slots[Number(index)] ?? "");
		},
	};
}

export function richHtmlToMarkdown(text) {
	const protectedMarkdown = protectMarkdownCode(String(text || ""));
	let s = protectedMarkdown.text;
	s = s.replace(/<br\s*\/?\s*>/gi, "\n");
	s = s.replace(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/gi, (_, code) => `\n\n\`\`\`\n${decodeHtml(code)}\n\`\`\`\n\n`);
	s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => `\n\n\`\`\`\n${decodeHtml(code)}\n\`\`\`\n\n`);
	s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, code) => inlineCode(code));
	const protectedGeneratedCode = protectMarkdownCode(s);
	s = protectedGeneratedCode.text;
	s = s.replace(/<(b|strong)>([\s\S]*?)<\/\1>/gi, "**$2**");
	s = s.replace(/<(i|em)>([\s\S]*?)<\/\1>/gi, "*$2*");
	s = s.replace(/<(u|ins)>([\s\S]*?)<\/\1>/gi, "$2");
	s = s.replace(/<(s|strike|del)>([\s\S]*?)<\/\1>/gi, "~~$2~~");
	s = s.replace(/<a\s+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)");
	// Streaming can temporarily cut a link at `<a href="https://...`; show the URL
	// instead of leaking raw, half-open HTML into the live answer.
	s = s.replace(/<a\s+href=["']?([^"'\s>]+)[^>\n]*/gi, "$1");
	s = s.replace(/<blockquote(?:\s+expandable)?[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, body) => {
		const lines = decodeHtml(body).split(/\n+/).map((line) => `> ${line}`);
		return `\n${lines.join("\n")}\n`;
	});
	// Do not strip residual tags: markdown-it runs with html=false, so raw HTML/XML
	// is escaped safely. A broad tag strip would delete XML transcript/content tags.
	return protectedMarkdown.restore(protectedGeneratedCode.restore(decodeHtml(s)));
}

export function normalizeLegacyMathBlocks(text) {
	const protectedMarkdown = protectMarkdownCode(String(text || ""));
	const normalized = protectedMarkdown.text.replace(
		/(^|\n)[ \t]*\[[ \t]*\n([\s\S]*?)\n[ \t]*\][ \t]*(?=\n|$)/g,
		(_match, before, formula) => `${before}\\[\n${formula}\n\\]`,
	);
	return protectedMarkdown.restore(normalized);
}

export function renderMarkdownRaw(text, options = {}) {
	const renderer = options?.live || options?.highlight === false ? liveMd : md;
	const source = preserveReferenceDestinations(text, richHtmlToMarkdown);
	return renderer.render(normalizeLegacyMathBlocks(source), {referenceBindings: options.references, referenceIndex: 0, streaming: Boolean(options.streaming)});
}

export function renderMarkdown(text, options = {}) {
	const source = String(text || "");
	if (!source) return "";
	markdownLibsVersion();
	const live = Boolean(options?.live || options?.disableCache || options?.highlight === false);
	// A source-only cache key cannot represent different frozen bindings.
	// Server capsules also show whether the server still exists, which is not a property of the source.
	if (live || options.references?.length || source.length > MARKDOWN_CACHE_MAX_SOURCE_CHARS || source.includes("openbear://ref/server/")) return renderMarkdownRaw(source, {...options, live, streaming: Boolean(options?.live), highlight: live ? false : options?.highlight});
	const cached = markdownCache.get(source);
	if (cached !== undefined) return touchCache(markdownCache, source, cached, MARKDOWN_CACHE_LIMIT);
	return touchCache(markdownCache, source, renderMarkdownRaw(source, options), MARKDOWN_CACHE_LIMIT);
}

export function clearMarkdownCache() {
	markdownCache.clear();
	plainTextCache.clear();
}

export function plainText(text) {
	const source = String(text || "");
	if (!source) return "";
	if (source.length <= PLAIN_TEXT_CACHE_MAX_SOURCE_CHARS) {
		const cached = plainTextCache.get(source);
		if (cached !== undefined) return touchCache(plainTextCache, source, cached, PLAIN_TEXT_CACHE_LIMIT);
		return touchCache(plainTextCache, source, richHtmlToMarkdown(source).replace(/\s+/g, " ").trim(), PLAIN_TEXT_CACHE_LIMIT);
	}
	return richHtmlToMarkdown(source).replace(/\s+/g, " ").trim();
}

function isPlaceholderAnswerText(text) {
	const compact = plainText(text).replace(/\s+/g, "");
	return Boolean(compact) && /^[.…]+$/.test(compact);
}

export function hasMeaningfulAnswerText(text) {
	return Boolean(plainText(text).length) && !isPlaceholderAnswerText(text);
}

export function answerContent(text) {
	return hasMeaningfulAnswerText(text) ? String(text || "") : "";
}
