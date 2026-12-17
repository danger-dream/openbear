import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import dos from "highlight.js/lib/languages/dos";
import go from "highlight.js/lib/languages/go";
import http from "highlight.js/lib/languages/http";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import nginx from "highlight.js/lib/languages/nginx";
import plaintext from "highlight.js/lib/languages/plaintext";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

// The page ships the grammars replies and tool output use most; the full set
// and KaTeX load the first time some content needs them. Rendering reads the
// version; the app makes it a Vue ref (markdownLibsVue.js), so whatever showed
// a plain fallback renders again once they arrive. This module stays free of
// Vue, whose DOM runtime touches document on import.
let version = {value: 0};
const loadedListeners = new Set();

export function markdownLibsVersion() {
	return version.value;
}

export function useReactiveVersion(cell) {
	cell.value = version.value;
	version = cell;
}

for (const [name, grammar] of Object.entries({
	bash, c, cpp, css, diff, dockerfile, dos, go, http, ini, java, javascript, json, kotlin, markdown,
	nginx, plaintext, powershell, python, rust, shell, sql, typescript, xml, yaml,
})) hljs.registerLanguage(name, grammar);

const PLAIN_LANGUAGES = new Set(["text", "txt", "plain", "log", "output"]);

function announceLoaded() {
	for (const listener of loadedListeners) listener();
	version.value += 1;
}

export function onMarkdownLibsLoaded(listener) {
	loadedListeners.add(listener);
}

let allGrammars = null;
function loadAllGrammars() {
	// The full build registers every grammar on this same instance.
	allGrammars ||= import("highlight.js").then(announceLoaded, () => { allGrammars = null; });
	return allGrammars;
}

/** The highlighter when it knows `language` now; otherwise null, and the rest are fetched. */
export function highlighterFor(language) {
	if (!language) return null;
	if (hljs.getLanguage(language)) return hljs;
	if (!PLAIN_LANGUAGES.has(language.toLowerCase())) void loadAllGrammars();
	return null;
}

let katex = null;
let katexLoading = null;
function loadKatex() {
	katexLoading ||= import("./katexEngine.js").then((module) => {
		katex = module.default;
		announceLoaded();
	}, () => { katexLoading = null; });
	return katexLoading;
}

function escapeTex(value) {
	return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const lazyKatex = {
	renderToString(tex, options) {
		if (katex) return katex.renderToString(tex, options);
		void loadKatex();
		return `<span class="md-math-pending">${escapeTex(tex)}</span>`;
	},
};

/** Everything rendering may fetch later, loaded now (tests, print). */
export function loadMarkdownLibs() {
	return Promise.all([loadAllGrammars(), loadKatex()]);
}
