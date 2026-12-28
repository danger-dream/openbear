import {shallowReactive} from "vue";
import {Api} from '../api.js';
import {native} from '../native/index.js';
import { contextFetch, contextResourceUrl, onSessionEnd } from '../sessionBoundary.js';
import MarkdownIt from "markdown-it";
import cjkFriendly from "markdown-it-cjk-friendly";

export const SUMMARY_LIMIT = 96 * 1024;
export const TEXT_PREVIEW_LIMIT = 2 * 1024 * 1024;
const DESKTOP_HTML_LIMIT = 16 * 1024 * 1024;
const TEXT_CACHE_LIMIT = 8 * 1024 * 1024;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ARTIFACT_PATH = new RegExp(`^/api/conversations/(${UUID})/artifacts/(${UUID})/content$`, "i");
const TOOL_FILE_PATH = new RegExp(`^/api/conversations/(${UUID})/operations/([^/]+)/file/content$`, "i");
const RESOURCE_FILE_PATH = new RegExp(`^/api/conversations/(${UUID})/resources/([^/]+)/content$`, "i");
const WORK_ITEM_FILE_PATH = new RegExp(`^/api/conversations/(${UUID})/work-items/([0-9.]+)/file/content$`, "i");
const records = new Map(), texts = new Map(), readingStates = new Map();
let cachedBytes = 0, cacheGeneration = 0;
const summaryMarkdown = new MarkdownIt({html: false}).use(cjkFriendly);
const CODE_EXTENSIONS = {
	js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript",
	json: "json", jsonl: "json", ndjson: "json", yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini", conf: "ini",
	py: "python", sh: "bash", bash: "bash", zsh: "bash", ps1: "powershell", sql: "sql", css: "css", scss: "scss",
	html: "xml", htm: "xml", svg: "xml", xml: "xml", vue: "xml", svelte: "xml", go: "go", rs: "rust", java: "java",
	c: "c", h: "c", cpp: "cpp", hpp: "cpp", cs: "csharp", rb: "ruby", php: "php", swift: "swift", kt: "kotlin",
	diff: "diff", patch: "diff", dockerfile: "dockerfile", makefile: "makefile",
};
const CODE_MIMES = {"application/json": "json", "application/x-jsonlines": "json", "application/yaml": "yaml", "application/x-yaml": "yaml", "application/xml": "xml", "application/javascript": "javascript", "application/typescript": "typescript", "application/sql": "sql"};
const SAFE_IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"]);
const SAFE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon", "image/vnd.microsoft.icon"]);
// Only containers that mainstream browsers play natively; others stay download-only.
const PLAYABLE_AUDIO = new Set(["mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac"]);
const PLAYABLE_AUDIO_MIMES = new Set(["audio/mpeg", "audio/mp3", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/wav", "audio/x-wav", "audio/wave", "audio/ogg", "audio/opus", "audio/flac", "audio/x-flac", "audio/webm"]);
const PLAYABLE_VIDEO = new Set(["mp4", "m4v", "webm", "mov", "ogv"]);
const PLAYABLE_VIDEO_MIMES = new Set(["video/mp4", "video/x-m4v", "video/webm", "video/quicktime", "video/ogg"]);

export function artifactFromUrl(value, origin = globalThis.location?.origin) {
	if (!origin || typeof value !== "string" || !contextResourceUrl(value)) return null;
	try {
		const url = new URL(value, origin);
		if (url.origin !== origin || url.username || url.password || !["http:", "https:"].includes(url.protocol)) return null;
		const tool = url.pathname.match(TOOL_FILE_PATH);
		if (tool) return toolFileIdentity(tool[1], decodeURIComponent(tool[2]));
		const resource = url.pathname.match(RESOURCE_FILE_PATH);
		if (resource) return resourceFileIdentity(resource[1], decodeURIComponent(resource[2]));
		const workItem = url.pathname.match(WORK_ITEM_FILE_PATH);
		if (workItem && url.searchParams.get("ref")) return workItemFileIdentity(workItem[1], workItem[2], url.searchParams.get("ref"));
		const match = url.pathname.match(ARTIFACT_PATH);
		if (!match) return null;
		const [, conversationUuid, artifactUuid] = match;
		const contentUrl = `/api/conversations/${conversationUuid}/artifacts/${artifactUuid}/content`;
		return {conversationUuid, artifactUuid, key: `${conversationUuid}:${artifactUuid}`, contentUrl: contextResourceUrl(contentUrl), metadataUrl: contentUrl.slice(0, -8), downloadUrl: contextResourceUrl(`${contentUrl}?download=1`), download: ["1", "true", "yes", "on"].includes((url.searchParams.get("download") || "").toLowerCase())};
	} catch { return null; }
}

// The file a recorded Read/Write/Edit call operated on, read live from disk; the
// server resolves the path from that call, so the identity carries only its id.
export function toolFileIdentity(conversationUuid, operationId) {
	const contentUrl = `/api/conversations/${conversationUuid}/operations/${encodeURIComponent(operationId)}/file/content`;
	return {conversationUuid, artifactUuid: operationId, toolFile: true, key: `${conversationUuid}:op:${operationId}`, contentUrl: contextResourceUrl(contentUrl), metadataUrl: contentUrl.slice(0, -8), downloadUrl: contextResourceUrl(`${contentUrl}?download=1`), download: false};
}

// Resource ids are opaque. Keep preview, download and the mobile share sheet
// bound to the same conversation endpoint, never to a display path.
export function resourceFileIdentity(conversationUuid, id) {
	const base = `/api/conversations/${encodeURIComponent(conversationUuid)}/resources/${encodeURIComponent(id)}`;
	return {conversationUuid, artifactUuid: id, toolFile: true, resource: true, key: `${conversationUuid}:resource:${id}`,
		contentUrl: contextResourceUrl(`${base}/content`), metadataUrl: base, downloadUrl: contextResourceUrl(`${base}/content?download=1`), download: false};
}

// A file named in a work item's record. The server resolves the path from that
// record; the identity carries only the item number and which entry it is.
export function workItemFileIdentity(conversationUuid, number, ref) {
	const base = `/api/conversations/${conversationUuid}/work-items/${number}/file`;
	const query = `?ref=${encodeURIComponent(ref)}`;
	return {conversationUuid, artifactUuid: `work-item:${number}:${ref}`, toolFile: true, workItem: true, key: `${conversationUuid}:wi:${number}:${ref}`,
		contentUrl: contextResourceUrl(`${base}/content${query}`), metadataUrl: `${base}${query}`, diffUrl: `${base}/diff${query}`,
		downloadUrl: contextResourceUrl(`${base}/content${query}&download=1`), download: false};
}

// What the work item changed in the file: its commit, or the snapshot taken at completion.
export async function loadWorkItemDiff(identity) {
	return request(identity.diffUrl, response => response.json(), true);
}

// Only the server-validated workspace path is shareable with another conversation.
// In particular, never copy a content URL or a blob storage path as a substitute.
export function artifactSharedPath(metadata) {
	const path = metadata?.workspacePath;
	if (typeof path !== "string" || !path.startsWith("workspace/artifacts/")) return "";
	const parts = path.slice("workspace/artifacts/".length).split("/");
	return parts.every(part => part && part !== "." && part !== ".." && !/[\\\x00-\x1f\x7f]/.test(part)) ? path : "";
}

export function artifactFormat(metadata = {}) {
	metadata = metadata || {};
	const name = String(metadata.fileName || "").toLowerCase();
	const ext = name.includes(".") ? name.split(".").pop() : name;
	const mime = String(metadata.mimeType || "").split(";")[0].trim().toLowerCase();
	// Never send active formats to the ordinary image renderer, even if mislabeled.
	if (ext === "svg" || mime === "image/svg+xml") return {kind: "code", label: "SVG 源码", language: "xml", sourceOnly: true};
	if (["html", "htm"].includes(ext) || ["text/html", "application/xhtml+xml"].includes(mime)) return {kind: "html", label: "HTML", language: "xml"};
	const generic = !mime || mime === "application/octet-stream";
	const textMime = generic || mime.startsWith("text/") || Boolean(CODE_MIMES[mime]) || mime === "application/toml";
	if ((SAFE_IMAGES.has(ext) && (generic || SAFE_IMAGE_MIMES.has(mime))) || SAFE_IMAGE_MIMES.has(mime) && !CODE_EXTENSIONS[ext] && !["md", "markdown", "txt"].includes(ext)) return {kind: "image", label: "图片", language: ""};
	const mediaMimeOnly = !CODE_EXTENSIONS[ext] && !["md", "markdown", "txt"].includes(ext);
	if ((PLAYABLE_AUDIO.has(ext) && (generic || mime.startsWith("audio/"))) || PLAYABLE_AUDIO_MIMES.has(mime) && mediaMimeOnly) return {kind: "audio", label: "音频", language: ""};
	if ((PLAYABLE_VIDEO.has(ext) && (generic || mime.startsWith("video/"))) || PLAYABLE_VIDEO_MIMES.has(mime) && mediaMimeOnly) return {kind: "video", label: "视频", language: ""};
	if ((["md", "markdown", "mdown"].includes(ext) && textMime) || ["text/markdown", "text/x-markdown"].includes(mime)) return {kind: "markdown", label: "Markdown", language: "markdown"};
	if (CODE_EXTENSIONS[ext] && textMime) return {kind: "code", label: ext.toUpperCase(), language: CODE_EXTENSIONS[ext]};
	if (CODE_MIMES[mime]) return {kind: "code", label: CODE_MIMES[mime].toUpperCase(), language: CODE_MIMES[mime]};
	if (mime.startsWith("text/") || generic && ["txt", "log", "csv", "tsv", "rst"].includes(ext)) return {kind: "text", label: ext ? ext.toUpperCase() : "文本", language: ""};
	return {kind: "unsupported", label: ext && ext.length < 12 ? ext.toUpperCase() : "文件", language: ""};
}

export function formatFileSize(bytes) {
	const value = Number(bytes);
	if (!Number.isFinite(value) || value < 0) return "大小未知";
	if (value < 1024) return `${value} B`;
	if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
	return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function extractArtifactSummary(text, kind) {
	if (kind !== "markdown") return {title: "", excerpt: String(text).split(/\r?\n/).filter(line => line.trim()).slice(0, 3).join(" ").slice(0, 180)};
	const tokens = summaryMarkdown.parse(String(text), {});
	const plain = token => (token?.children || []).map(child => ["text", "code_inline", "image"].includes(child.type) ? child.content : ["softbreak", "hardbreak"].includes(child.type) ? " " : "").join("").trim();
	let title = "", excerpt = "";
	for (let i = 0; i < tokens.length; i++) {
		if (!title && tokens[i].type === "heading_open" && tokens[i].tag === "h1") title = plain(tokens[i + 1]);
		if (!excerpt && tokens[i].type === "paragraph_open") excerpt = plain(tokens[i + 1]);
		if (title && excerpt) break;
	}
	return {title: title.slice(0, 160), excerpt: excerpt.slice(0, 180)};
}

function touch(map, key, value, limit = 128) {
	map.delete(key); map.set(key, value);
	while (map.size > limit) map.delete(map.keys().next().value);
	return value;
}
export function artifactRecord(identity) {
	if (records.has(identity.key)) return touch(records, identity.key, records.get(identity.key));
	return touch(records, identity.key, shallowReactive({identity, cacheGeneration, metadata: null, summary: null, metadataError: "", busy: false, checkedAt: 0, metadataRequest: null, textRequest: null}));
}
export function readingState(key, initialMode = "preview") {
	return touch(readingStates, key, readingStates.get(key) || {mode: initialMode, previewTop: 0, sourceTop: 0, wrap: true});
}
export function clearArtifactCache() { cacheGeneration++; records.clear(); texts.clear(); readingStates.clear(); cachedBytes = 0; }
onSessionEnd(clearArtifactCache);

export function artifactErrorMessage(error) {
	if (error?.name === "AbortError") return "读取超时，请重试或下载原文件。";
	return error?.message || "附件暂时无法读取，请重试。";
}
function responseError(status, toolFile) {
	if (status === 401) return new Error("登录已失效，请刷新页面后重试。");
	if (toolFile && status === 404) return new Error("文件已经不存在，可能被移动、改名或删除。");
	if (status === 403 || status === 404) return new Error("附件不存在、已删除，或当前无权访问。");
	return new Error(`${toolFile ? "读取文件" : "读取附件"}失败（HTTP ${status}），请重试。`);
}
async function request(url, consume, toolFile = false) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 30000);
	try {
		const response = await contextFetch(url, {credentials: "same-origin", signal: controller.signal, redirect: "error"});
		if (!response.ok) throw responseError(response.status, toolFile);
		return await consume(response);
	} finally { clearTimeout(timer); }
}

function assertCurrentRecord(record) {
	if (record.cacheGeneration !== cacheGeneration) throw new Error("附件读取已取消。");
}
export async function loadArtifactMetadata(record, {force = false} = {}) {
	assertCurrentRecord(record);
	if (record.metadataRequest) return record.metadataRequest;
	if (!force && record.metadata && Date.now() - record.checkedAt < 60000) return record.metadata;
	record.busy = true; record.metadataError = "";
	const identity = record.identity;
	const pending = identity.resource
		? Api.conversationResource(identity.conversationUuid, identity.artifactUuid).catch(error => {
			if (!error.response) throw new Error('连接失败，暂时无法读取文件，请重试。');
			throw responseError(error.response.status, true);
		})
		: request(identity.metadataUrl, response => response.json(), identity.toolFile);
	const promise = pending.then(result => {
		assertCurrentRecord(record);
		const meta = result?.artifact;
		const matches = identity.resource ? meta?.source === 'resource' : meta?.artifactUuid === identity.artifactUuid;
		const missing = identity.resource && meta?.missing;
		if (!meta || !matches || meta.conversationUuid !== identity.conversationUuid || !missing && (!Number.isSafeInteger(meta.sizeBytes) || meta.sizeBytes < 0)) throw new Error("附件信息不完整，暂时无法预览。");
		if (record.metadata?.sha256 !== meta.sha256) record.summary = null;
		record.metadata = meta; record.checkedAt = Date.now(); return meta;
	}).catch(error => { record.checkedAt = 0; record.metadata = null; record.summary = null; record.metadataError = artifactErrorMessage(error); throw error; }).finally(() => { record.busy = false; record.metadataRequest = null; });
	record.metadataRequest = promise;
	return promise;
}

export function decodeArtifactText(bytes) {
	let encoding = "utf-8";
	if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
	if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
	let text;
	try { text = new TextDecoder(encoding, {fatal: true}).decode(bytes); }
	catch { throw new Error("无法识别文件的文本编码，请下载原文件查看。"); }
	if (/\x00/.test(text) || (text.match(/[\x01-\x08\x0b\x0e-\x1f]/g)?.length || 0) > Math.max(2, text.length / 100)) throw new Error("文件内容不像可读文本，请下载原文件查看。");
	return text;
}
async function readTextResponse(response, limit = TEXT_PREVIEW_LIMIT) {
	const tooLarge = `文件超过 ${limit / 1024 / 1024} MB 的文本预览上限，请下载查看。`;
	if (Number(response.headers.get("content-length")) > limit) { await response.body?.cancel(); throw new Error(tooLarge); }
	const reader = response.body.getReader();
	const chunks = []; let total = 0;
	try {
		while (true) {
			const {done, value} = await reader.read(); if (done) break;
			total += value.byteLength;
			if (total > limit) { await reader.cancel(); throw new Error(tooLarge); }
			chunks.push(value);
		}
	} finally { reader.releaseLock(); }
	const bytes = new Uint8Array(total); let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
	return {text: decodeArtifactText(bytes), bytes: total};
}
export async function loadArtifactText(record) {
	const meta = await loadArtifactMetadata(record);
	assertCurrentRecord(record);
	const format = artifactFormat(meta);
	if (!["markdown", "html", "text", "code"].includes(format.kind)) throw new Error("此格式暂不支持文本预览，请下载原文件。");
	if (meta.sizeBytes > TEXT_PREVIEW_LIMIT) {
		if (!record.identity.toolFile && desktopHtml(meta)) {
			const page = await request(record.identity.contentUrl, response => readTextResponse(response, DESKTOP_HTML_LIMIT));
			assertCurrentRecord(record);
			return page.text;
		}
		throw new Error("文件超过 2 MB 的文本预览上限，请下载查看。");
	}
	if (record.identity.resource && !meta.sha256) return (await request(record.identity.contentUrl, readTextResponse, true)).text;
	const key = `${record.identity.key}:${meta.sha256 || ""}`;
	if (texts.has(key)) { const cached = texts.get(key); texts.delete(key); texts.set(key, cached); return cached.text; }
	if (record.textRequest) return record.textRequest;
	const currentGeneration = cacheGeneration;
	const promise = request(record.identity.contentUrl, readTextResponse, record.identity.toolFile).then(value => {
		if (currentGeneration !== cacheGeneration) return value.text;
		texts.set(key, value); cachedBytes += value.bytes;
		while (cachedBytes > TEXT_CACHE_LIMIT || texts.size > 64) { const oldest = texts.keys().next().value; cachedBytes -= texts.get(oldest).bytes; texts.delete(oldest); }
		if (format.kind !== "html") record.summary = extractArtifactSummary(value.text, format.kind);
		return value.text;
	}).finally(() => { record.textRequest = null; });
	record.textRequest = promise;
	return promise;
}
export async function loadArtifactCard(record) {
	const meta = await loadArtifactMetadata(record);
	if (["markdown", "text", "code"].includes(artifactFormat(meta).kind) && meta.sizeBytes <= SUMMARY_LIMIT && !record.summary) {
		// A missing excerpt must never make an otherwise downloadable attachment unusable.
		await loadArtifactText(record).catch(() => {});
	}
	return meta;
}

export function desktopHtml(meta) {
	return native().supports('preview.reserveHtml') && meta && artifactFormat(meta).kind === 'html' && meta.sizeBytes <= DESKTOP_HTML_LIMIT;
}
async function openDesktopHtml(record) {
	// Reserve during the click: reading a large file can outlive transient activation.
	const open = native().preview.reserveHtml?.();
	if (!open) return false;
	const meta = await loadArtifactMetadata(record);
	if (!desktopHtml(meta)) return false;
	const source = await loadArtifactText(record);
	assertCurrentRecord(record);
	return open({title: meta.fileName, html: source});
}
export function openArtifactPreview(identity, label = "", opener = null, resource = null, source = false) {
	const show = () => window.dispatchEvent(new CustomEvent("openbear:preview-artifact", {detail: {href: identity.contentUrl, label, opener, ...(source ? {source} : {}), ...(identity.resource ? {snapshot: identity.snapshot, resource} : {})}}));
	// Only conversation artifacts open directly. Live files still need their change history and source view.
	if (!source && !identity.toolFile && !identity.download && native().supports('preview.reserveHtml')) {
		const record = artifactRecord(identity);
		if (!record.metadata || desktopHtml(record.metadata)) {
			return openDesktopHtml(record).catch(() => false).then(opened => {
				if (!opened && record.cacheGeneration === cacheGeneration && opener?.isConnected !== false) show();
			});
		}
	}
	show();
}
