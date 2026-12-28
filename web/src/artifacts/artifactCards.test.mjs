import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import "../domTestEnv.mjs";
import {artifactFromUrl, artifactRecord} from "./artifactFiles.js";
import {imageWidths} from "./chatImages.js";

const source = readFileSync(new URL("./artifactCards.js", import.meta.url), "utf8")
	.replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
const rendered = [];
const context = {
	artifactFromUrl, artifactRecord, ArtifactRun: "run",
	createVNode: (component, props) => ({component, props}),
	render: (vnode, slot) => rendered.push({vnode, slot}),
};
vm.runInNewContext(source, context);
const href = "/api/conversations/39a541d4-4d9c-4a58-87d6-1b276779954a/artifacts/adfead18-e6d1-40df-8475-391e1245aa0d/content";
function prepare(html) {
	const template = document.createElement('template');
	template.innerHTML = html;
	const root = document.createElement('div');
	root.appendChild(template.content);
	const runs = context.prepareArtifactCards(root);
	context.syncArtifactCards(root, null, runs);
	return {root, runs};
}

test("only model images gain artifact actions; uploads, linked pictures, tables and downloads retain their markup", () => {
	const {root, runs} = prepare(`<p><img src="${href}?preview=1" alt="预览"></p><img src="/api/uploads/123/content"><a href="x"><img src="${href}"></a><table><tbody><tr><td><a href="${href}">表格</a></td></tr></tbody></table><a href="${href}?download=1">原图</a>`);
	assert.equal(runs.size, 1);
	assert.equal(root.querySelectorAll('img').length, 2);
	assert.equal(root.querySelectorAll('a').length, 3);
	const [entry] = rendered.at(-1).vnode.props.entries;
	assert.equal(entry.href, href);
	assert.equal(entry.label, '预览');
	assert.equal(entry.record.identity.downloadUrl, href + '?download=1');
	context.unmountArtifactCards(root);
	assert.equal(rendered.at(-1).vnode, null);
});

test("adjacency consumes only separators and line breaks, not prose, dividers or list boundaries", () => {
	const link = `<a href="${href}">链接</a>`, img = `<img alt="图片" src="${href}">`;
	const {root, runs} = prepare(`<p>${link} · ${link}<br>${img}</p>\n<p>${img}</p><p>中间说明</p><p>${link}</p><hr><p>${img}</p><ul><li>${img}</li><li>${link}</li></ul>`);
	assert.deepEqual([...runs.values()].map(entries => entries.length), [4, 1, 1, 1, 1]);
	assert.equal(root.querySelector('p').textContent, '中间说明');
	assert.equal(root.querySelectorAll('li .md-artifact-slot').length, 2);
	assert.equal(context.messagePictures(root).length, 8);
	assert.equal(new Set(context.messagePictures(root).map(entry => entry.key)).size, 8);
	context.unmountArtifactCards(root);
});

test('gallery bounds single images and packs two screenshots with a portrait without cropping or overlap', () => {
	const ratios = [905/564, 815/568, 390/844];
	const items = imageWidths(ratios, 752, false);
	assert.deepEqual(items.map(item => item.row), [0,0,0]);
	assert.ok(items.reduce((sum, item) => sum + item.width, 16) <= 752);
	assert.ok(items.every(item => item.width >= 148 && item.height <= 184));
	assert.ok(imageWidths([.46], 752, false)[0].height <= 260);
	assert.ok(imageWidths([3], 752, false)[0].width <= 480);
	assert.deepEqual(imageWidths([.5,.5,.5], 620, false).map(item => item.row), [0,0,0]);
	assert.deepEqual(imageWidths([.1,3], 620, false).map(item => item.row), [0,1]);
	const mobile = imageWidths(ratios, 362, true);
	assert.deepEqual(mobile.map(item => item.row), [0,1,2]);
	assert.ok(mobile.every(item => item.width <= 362 && item.height <= 220));
});
