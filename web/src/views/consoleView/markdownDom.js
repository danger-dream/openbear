import {clearInk, proseTail, revealInk} from "./streamInk.js";
import morphdom from "morphdom";
import {appendLiveParagraph} from "./liveParagraph.js";
import {prepareArtifactCards, indexArtifactCards, isArtifactSlot, syncArtifactCards, unmountArtifactCards} from "../../artifacts/artifactCards.js";
import {syncEnhancedTables, teardownEnhancedTables, unmountEnhancedTables} from "./markdownTableEnhance.js";

function indexImages(root, keys) {
	const occurrences = new Map();
	for (const image of root.querySelectorAll("img")) {
		if (image.closest("[data-artifact-slot]")) continue;
		// Resource + occurrence is stable while text/markup around an image grows.
		// Repeated uses of the same URL must still be separate DOM nodes.
		const resource = JSON.stringify([image.getAttribute("src"), image.getAttribute("srcset")]);
		const occurrence = occurrences.get(resource) || 0;
		occurrences.set(resource, occurrence + 1);
		keys.set(image, `image:${resource}:${occurrence}`);
	}
}

/** Patch only renderer-produced HTML; this is not an HTML sanitizer. */
export function patchMarkdownDom(root, html, {artifactCards = false, enhanceTables = false, appContext} = {}) {
	teardownEnhancedTables(root);
	// A detached div in the active document can still start image requests.
	// Parse and assemble the comparison tree in template's inert document instead.
	const template = root.ownerDocument.createElement("template");
	template.innerHTML = String(html || "");
	const target = template.content.ownerDocument.createElement("div");
	target.appendChild(template.content);
	const runs = artifactCards ? prepareArtifactCards(target) : null;

	const keys = new WeakMap();
	indexImages(root, keys);
	indexImages(target, keys);
	indexArtifactCards(root, keys);
	indexArtifactCards(target, keys);
	morphdom(root, target, {
		childrenOnly: true, // Vue owns the root's tag, attributes and event handlers.
		getNodeKey: (node) => keys.get(node),
		onBeforeElUpdated: (from, to) => !from.isEqualNode(to),
		// Vue owns each mounted card's contents; streaming only updates its slot.
		onBeforeElChildrenUpdated: (from) => !isArtifactSlot(from),
	});
	syncArtifactCards(root, appContext, runs);
	syncEnhancedTables(root, {enabled: enhanceTables});
}

// v-html replaces all children. This directive leaves unchanged nodes (including
// in-flight images, code blocks and table scroll containers) mounted in place.
function bindingOptions(binding) {
	const value = typeof binding.value === "string" ? {html: binding.value} : (binding.value || {});
	return {...value, appContext: binding.instance?.$?.appContext};
}
export const vMarkdownHtml = {
	beforeMount(el, binding) {
		const options = bindingOptions(binding);
		patchMarkdownDom(el, options.html, {...options, enhanceTables: false});
	},
	mounted(el, binding) {
		const options = bindingOptions(binding);
		syncEnhancedTables(el, {enabled: options.enhanceTables});
	},
	updated(el, binding) {
		const options = bindingOptions(binding);
		const old = typeof binding.oldValue === "string" ? {html: binding.oldValue} : (binding.oldValue || {});
		if (old.live && !options.live) clearInk(el);
		const sameMode = options.artifactCards === old.artifactCards && options.enhanceTables === old.enhanceTables;
		if (sameMode && options.html === old.html) return;
		const streaming = options.live && old.live;
		const tail = streaming ? proseTail(el) : null;
		const before = tail?.data || "";
		if (!sameMode || !appendLiveParagraph(el, old.html, options.html)) patchMarkdownDom(el, options.html, options);
		if (streaming) revealInk(el, tail, before);
	},
	beforeUnmount(el) {
		clearInk(el);
		unmountEnhancedTables(el);
		unmountArtifactCards(el);
	},
};
