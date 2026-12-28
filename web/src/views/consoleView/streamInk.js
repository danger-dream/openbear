// Static ranges leave selection, line breaking and the single-text-node fast
// path intact. One short clock for all live answers, never one timer per word.
const inks = ['ob-ink-new', 'ob-ink-soft', 'ob-ink-clear', 'ob-ink-set'];
const patches = new Set();
let clock;

export function proseTail(el) {
	const paragraph = el.lastElementChild;
	if (paragraph?.tagName !== 'P' || !paragraph.lastChild?.classList?.contains('md-live-caret')) return null;
	const text = paragraph.lastChild.previousSibling;
	return text?.nodeType === 3 ? text : null;
}

function unpaint(patch) {
	const name = inks[patch.step];
	const ink = CSS.highlights.get(name);
	if (ink?.delete(patch.range) && !ink.size) CSS.highlights.delete(name);
}

export function clearInk(root) {
	if (!patches.size) return;
	for (const patch of patches) {
		if (patch.root !== root) continue;
		unpaint(patch);
		patches.delete(patch);
	}
	if (!patches.size) {
		clearTimeout(clock);
		clock = undefined;
	}
}

function paint(patch, step) {
	patch.step = step;
	const name = inks[step];
	if (!CSS.highlights.has(name)) CSS.highlights.set(name, new Highlight());
	CSS.highlights.get(name).add(patch.range);
}

function advance() {
	const now = performance.now();
	for (const patch of patches) {
		const step = Math.floor((now - patch.start) / 45);
		if (step === patch.step) continue;
		const {startContainer, endOffset} = patch.range;
		const keep = step < inks.length && !document.hidden && startContainer.isConnected && startContainer.length >= endOffset;
		unpaint(patch);
		if (keep) paint(patch, step);
		else patches.delete(patch);
	}
	clock = patches.size ? setTimeout(advance, 45) : undefined;
}

export function revealInk(root, previous, before) {
	if (!globalThis.CSS?.highlights || !globalThis.StaticRange || !globalThis.Highlight || document.hidden) return;
	const node = proseTail(root);
	if (!node || (previous && previous !== node) || !node.data.startsWith(before)) {
		clearInk(root);
		return;
	}
	const count = node.length - before.length;
	if (count < 1 || count > 24 || patches.size >= 12 || window.matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)').matches) return;
	const range = new StaticRange({startContainer: node, startOffset: before.length, endContainer: node, endOffset: node.length});
	const patch = {root, range, start: performance.now()};
	patches.add(patch);
	paint(patch, 0);
	clock ??= setTimeout(advance, 45);
}
