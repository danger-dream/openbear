import {createVNode, render} from "vue";
import ArtifactRun from "./ArtifactRun.vue";
import {artifactFromUrl, artifactRecord} from "./artifactFiles.js";

const mountedRoots = new WeakMap();
const SLOT = "[data-artifact-slot]";

// Split phrasing ancestors rather than inserting a block inside <p>/<strong>/<h2>.
// List items and blockquotes remain the card's container, preserving their order.
function liftCard(slot, target) {
	while (slot.parentElement !== target && !slot.parentElement.matches("li, blockquote, div")) {
		const parent = slot.parentElement;
		const before = parent.cloneNode(false), after = parent.cloneNode(false);
		while (parent.firstChild !== slot) before.appendChild(parent.firstChild);
		while (slot.nextSibling) after.appendChild(slot.nextSibling);
		after.removeAttribute("id");
		const meaningful = node => node.textContent.trim() || node.querySelector("img, br, input, .md-live-caret");
		parent.replaceWith(...(meaningful(before) ? [before] : []), slot, ...(meaningful(after) ? [after] : []));
	}
}

// Only consume plain separators. A heading, list boundary, live caret or other
// meaningful markup must stay in the Markdown tree, even without text.
function separatorBetween(first, next) {
	if (first.parentNode !== next.parentNode) return null;
	let text = "";
	for (let node = first.nextSibling; node && node !== next; node = node.nextSibling) {
		if (node.nodeType !== 3 && !(node.matches?.("br, p") && !node.querySelector(":not(br)"))) return null;
		text += node.textContent;
	}
	return /^[\s·、，,|｜/／•;；]*$/u.test(text) ? text.trim() : null;
}

export function prepareArtifactCards(target) {
	const runs = new Map(), occurrences = new Map();
	let first;
	for (const node of target.querySelectorAll("a[href], img[src]")) {
		const image = node.tagName === "IMG";
		if (node.closest("pre, code, table") || node.querySelector("img") || node.hasAttribute("download") || (image && node.closest("a"))) continue;
		const url = node.getAttribute(image ? "src" : "href");
		const identity = artifactFromUrl(url);
		if (!identity && !(image && /^https?:\/\//i.test(url))) continue;
		if (!image && identity.download) continue;
		const resource = identity?.key || url;
		const occurrence = occurrences.get(resource) || 0;
		occurrences.set(resource, occurrence + 1);
		const key = `${resource}:${occurrence}`;
		const slot = target.ownerDocument.createElement("div");
		slot.className = "md-artifact-slot";
		slot.dataset.artifactSlot = key;
		const label = (image ? node.getAttribute("alt") || "" : node.textContent).trim();
		const paragraph = node.closest("p");
		let standalone = false;
		if (!image && paragraph && !paragraph.querySelector("img") && paragraph.querySelectorAll("a").length === 1) {
			const rest = paragraph.cloneNode(true);
			rest.querySelector("a").remove();
			for (const caret of rest.querySelectorAll(".md-live-caret")) caret.remove();
			standalone = /^[\s\p{Extended_Pictographic}\uFE0F\u200D]*$/u.test(rest.textContent);
		}
		if (standalone) paragraph.replaceWith(slot);
		else { node.replaceWith(slot); liftCard(slot, target); }
		const separator = first ? separatorBetween(first, slot) : null;
		if (separator === null) {
			first = slot;
			runs.set(key, []);
		} else {
			while (first.nextSibling !== slot) first.nextSibling.remove();
			slot.remove();
		}
		runs.get(first.dataset.artifactSlot).push({key, href: identity?.contentUrl || url, label, separator, image});
	}
	return runs;
}

export function indexArtifactCards(root, keys) {
	for (const slot of root.querySelectorAll(SLOT)) keys.set(slot, `artifact:${slot.dataset.artifactSlot}`);
}
export function isArtifactSlot(node) { return node.nodeType === 1 && node.hasAttribute("data-artifact-slot"); }

export function syncArtifactCards(root, appContext, runs) {
	const mounted = mountedRoots.get(root) || new Map();
	const slots = new Set(root.querySelectorAll(SLOT));
	for (const slot of mounted.keys()) if (!slots.has(slot)) { render(null, slot); mounted.delete(slot); }
	for (const slot of slots) {
		const entries = runs?.get(slot.dataset.artifactSlot);
		if (!entries) continue;
		const signature = JSON.stringify(entries);
		if (mounted.get(slot)?.signature === signature) continue;
		for (const entry of entries) {
			const identity = artifactFromUrl(entry.href);
			entry.record = identity ? artifactRecord(identity) : null;
		}
		const vnode = createVNode(ArtifactRun, {entries});
		if (appContext) vnode.appContext = appContext;
		render(vnode, slot);
		mounted.set(slot, {signature, entries});
	}
	mountedRoots.set(root, mounted);
}
export function unmountArtifactCards(root) {
	for (const slot of (mountedRoots.get(root) || new Map()).keys()) render(null, slot);
	mountedRoots.delete(root);
}

// Include collapsed pictures and offscreen rows, not just mounted <img>s.
export function messagePictures(root) {
	const mounted = mountedRoots.get(root);
	const pictures = [];
	for (const node of root.querySelectorAll(`${SLOT}, img`)) {
		if (isArtifactSlot(node)) pictures.push(...(mounted?.get(node)?.entries || []));
		else if (!node.closest(SLOT) && (node.currentSrc || node.src)) pictures.push({node, href: node.currentSrc || node.src, label: node.alt});
	}
	return pictures;
}
