// A standalone last paragraph with no inline syntax cannot change earlier
// blocks as plain letters arrive. Never splice text containing markup, entity,
// link, typographer or block delimiters into rendered HTML.
const PLAIN = /^[A-Za-z0-9\p{Script=Han} ，。！？、；：（）]+$/u;
const END = "</p>\n";
export const LIVE_CARET = '<span class="md-live-caret" aria-hidden="true"></span>';

export function renderLiveParagraph(previous, source, references, version, render) {
	const eligible = !references?.length && !source.includes("openbear://ref/");
	if (eligible && previous?.prefix != null && previous.version === version && source.startsWith(previous.source)
		&& PLAIN.test(source.slice(previous.source.length))) {
		const {prefix, start} = previous;
		return {source, version, prefix, start, html: prefix + source.slice(start).trimEnd() + END};
	}
	const html = render(source, {live: true, references});
	if (!eligible || !html.endsWith(END)) return {html};
	const split = source.lastIndexOf("\n\n");
	const start = split < 0 ? 0 : split + 2;
	const paragraph = source.slice(start);
	const text = paragraph.trimEnd();
	if (!PLAIN.test(paragraph) || paragraph.startsWith(" ") || !html.endsWith(`<p>${text}${END}`)) return {html};
	return {source, version, start, prefix: html.slice(0, -text.length - END.length), html};
}

// Vue may coalesce multiple paints. Compare with the last DOM binding, not
// just the previous renderer call, and require a single untouched text node.
export function appendLiveParagraph(root, oldHtml, html) {
	const suffix = LIVE_CARET + END;
	if (!oldHtml?.endsWith(suffix) || !html?.endsWith(suffix) || html.length <= oldHtml.length) return false;
	const before = oldHtml.slice(0, -suffix.length);
	if (!html.startsWith(before)) return false;
	const extra = html.slice(before.length, -suffix.length);
	if (!PLAIN.test(extra)) return false;
	const paragraph = root.lastElementChild;
	const text = paragraph?.firstChild;
	if (paragraph?.tagName !== "P" || text?.nodeType !== 3 || text.nextSibling !== paragraph.lastChild
		|| !paragraph.lastChild.classList?.contains("md-live-caret") || !before.endsWith(`<p>${text.data}`)) return false;
	text.appendData(extra);
	return true;
}
