import test, {after, afterEach} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {register} from "node:module";
import {compileScript, parse} from "@vue/compiler-sfc";
import {createRenderer, h, nextTick} from "vue";
import {artifactFromUrl, artifactRecord, clearArtifactCache} from "./artifactFiles.js";

const compiled = filename => compileScript(parse(readFileSync(new URL(filename, import.meta.url), "utf8"), {filename}).descriptor, {id: filename, inlineTemplate: true}).content;
const source = {card: compiled("ArtifactCard.vue"), audio: compiled("AudioPlayer.vue"), surface: compiled("MediaSurface.vue")};
register(`data:text/javascript,${encodeURIComponent(`
 let component;
 export function initialize(source) { component = source; }
 export function resolve(specifier, context, next) {
  if (specifier === 'element-plus') return {url:'data:text/javascript,export const ElMessage = {success(){}, error(){}};',shortCircuit:true};
  return next(specifier, context);
 }
 export function load(url, context, next) {
  if (url.endsWith('/MediaSurface.vue')) return {format:'module',source:component.surface,shortCircuit:true};
  if (url.endsWith('/MediaActionMenu.vue')) return {format:'module',source:'export default {render(){return null}}',shortCircuit:true};
  if (url.endsWith('/ArtifactCard.vue')) return {format:'module', source:component.card,shortCircuit:true};
  if (url.endsWith('/AudioPlayer.vue')) return {format:'module', source:component.audio,shortCircuit:true};
  return next(url, context);
 }
`)}`, {parentURL: import.meta.url, data: source});
const Component = (await import("./ArtifactCard.vue")).default;

const originals = Object.fromEntries(["location", "window", "IntersectionObserver", "navigator", "isSecureContext", "fetch"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
after(() => { for (const [key, descriptor] of Object.entries(originals)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
afterEach(clearArtifactCache);
const dispatched = [], copied = [];
let observer;
Object.defineProperty(globalThis, "location", {configurable: true, value: {origin: "https://openbear.test"}});
Object.defineProperty(globalThis, "window", {configurable: true, value: {dispatchEvent: event => { dispatched.push(event); }}});
Object.defineProperty(globalThis, "navigator", {configurable: true, value: {clipboard: {writeText: async text => { copied.push(text); }}}});
Object.defineProperty(globalThis, "isSecureContext", {configurable: true, value: true});
Object.defineProperty(globalThis, "IntersectionObserver", {configurable: true, value: class { constructor(callback) { this.callback = callback; observer = this; } observe() {} disconnect() { this.disconnected = true; } }});

const node = (type, text = "") => ({type, text, props: {}, children: [], parent: null});
const renderer = createRenderer({
 createElement: type => node(type), createText: text => node("#text", text), createComment: text => node("#comment", text),
 setText(n, text) { n.text = text; }, setElementText(n, text) { n.text = text; n.children = []; },
 patchProp(n, key, old, value) { n.props[key] = value; },
 insert(n, parent, anchor = null) { if (n.parent) this.remove(n); n.parent = parent; const i = parent.children.indexOf(anchor); parent.children.splice(i < 0 ? parent.children.length : i, 0, n); },
 remove(n) { const i = n.parent?.children.indexOf(n) ?? -1; if (i >= 0) n.parent.children.splice(i, 1); n.parent = null; },
 parentNode: n => n.parent, nextSibling: n => n.parent?.children[n.parent.children.indexOf(n) + 1] || null,
});
const walk = n => [n, ...n.children.flatMap(walk)];
const find = (n, cls) => walk(n).find(item => String(item.props.class || "").split(/\s+/).includes(cls));
const text = n => [n.type === "#comment" ? "" : n.text, ...n.children.map(text)].join("");
const href = "/api/conversations/39a541d4-4d9c-4a58-87d6-1b276779954a/artifacts/adfead18-e6d1-40df-8475-391e1245aa0d/content";
const identity = artifactFromUrl(href);
const metadata = extra => ({conversationUuid: identity.conversationUuid, artifactUuid: identity.artifactUuid, fileName: "report.md", mimeType: "text/markdown", sizeBytes: 2048, workspacePath: "workspace/artifacts/report.md", ...extra});
function mount(t, meta, summary = {title: "", excerpt: ""}) {
 const record = artifactRecord(identity);
 record.metadata = meta; record.summary = summary; record.checkedAt = Date.now();
 const root = node("root"), app = renderer.createApp({render: () => h(Component, {href, label: "测试附件"})});
 app.mount(root); t.after(() => app.unmount()); return {root, record};
}
function click(target) { let stopped = false; target.props.onClick({currentTarget: target, stopPropagation() { stopped = true; }}); return stopped; }

test("Markdown shows actual document summary and preserves independent preview, copy and download", async t => {
 const {root} = mount(t, metadata(), {title: "真实文档标题", excerpt: "真实内容摘要"});
 assert.ok(find(root, "artifact-card--markdown")); assert.match(text(root), /真实文档标题.*report.md.*真实内容摘要.*Markdown.*2.0 KB.*阅读文档/);
 const open = find(root, "artifact-card-open"), download = find(root, "artifact-card-download");
 assert.equal(click(open), true); assert.equal(dispatched.at(-1).detail.href, href); assert.equal(dispatched.at(-1).detail.opener, open);
 assert.equal(download.props.href, `${href}?download=1`); assert.equal(download.props.download, "");
 const before = dispatched.length;
 assert.equal(click(find(root, "artifact-card-copy-path")), true); await nextTick();
 assert.equal(copied.at(-1), "workspace/artifacts/report.md"); assert.equal(dispatched.length, before);
});

test("real file-card download keeps desktop native click but routes iPhone home-screen tap without leaving the conversation", t => {
 const {root} = mount(t, metadata());
 const link = find(root, "artifact-card-download");
 const nav = globalThis.navigator;
 window.navigator = nav;
 const event = () => ({stopPropagation() {}, preventDefault() { this.prevented = true; }});
 try {
  const desktop = event(); link.props.onClick(desktop);
  assert.equal(desktop.prevented, undefined);
  nav.userAgent = "iPhone"; nav.standalone = true;
  const pwa = event(); link.props.onClick(pwa);
  assert.equal(pwa.prevented, true);
  assert.equal(dispatched.at(-1).type, "openbear:download-artifact");
  assert.equal(dispatched.at(-1).detail.href, href);
 } finally { delete nav.userAgent; delete nav.standalone; delete window.navigator; }
});

test("image card uses canonical lazy thumbnail, opens only one viewer, and remains usable on image failure", async t => {
 const {root} = mount(t, metadata({fileName: "photo.png", mimeType: "image/png", contentUrl: "https://unrelated.test/file"}));
 assert.ok(find(root, "artifact-card--image"));
 const img = walk(root).find(n => n.type === "img");
 assert.equal(img.props.src, href); assert.equal(img.props.loading, "lazy");
 const before = dispatched.length; assert.equal(click(find(root, "artifact-card-open")), true); assert.equal(dispatched.length, before + 1);
 img.props.onError(); await nextTick();
 assert.equal(walk(root).some(n => n.type === "img"), false); assert.match(text(root), /缩略图未能加载/);
 assert.ok(find(root, "artifact-card-download")); assert.ok(find(root, "artifact-card-copy-path"));
 click(find(root, "artifact-card-open")); assert.equal(dispatched.at(-1).detail.href, href);
});

for (const [ext, category] of [["pdf", "pdf"], ["docx", "document"], ["xlsx", "spreadsheet"], ["pptx", "presentation"], ["zip", "archive"], ["wma", "audio"], ["mkv", "video"], ["woff2", "font"], ["bin", "file"]]) test(`${ext} renders distinct type and honest download-only capability`, t => {
 const {root} = mount(t, metadata({fileName: `file.${ext}`, mimeType: "application/octet-stream", workspacePath: undefined}));
 assert.ok(find(root, `artifact-card--${category}`)); assert.equal(text(find(root, "artifact-card-extension")), ext.toUpperCase());
 assert.match(text(root), /下载查看/); assert.match(find(root, "artifact-card-open").props["aria-label"], /查看附件详情/);
 assert.equal(find(root, "artifact-card-excerpt"), undefined); assert.equal(find(root, "artifact-card-copy-path"), undefined);
 assert.equal(find(root, "artifact-card-download").props.href, `${href}?download=1`);
});

test("playable audio plays in place outside the open button and falls back to download when the browser cannot decode it", async t => {
 const {root} = mount(t, metadata({fileName: "voice.mp3", mimeType: "audio/mpeg"}));
 assert.ok(find(root, "artifact-card--audio")); assert.ok(find(root, "has-player"));
 assert.equal(find(root, "artifact-card-copy"), undefined);
 assert.match(find(root, "media-more").props["aria-label"], /音频操作：测试附件/);
 const audio = walk(root).find(n => n.type === "audio");
 assert.equal(audio.props.src, href); assert.equal(audio.props.controls, undefined); assert.equal(audio.props.preload, "metadata");
 assert.match(find(root, "audio-player-toggle").props["aria-label"], /播放：测试附件/);
 assert.equal(walk(find(root, "artifact-card-open")).slice(1).some(n => n.type === "audio" || n.type === "button"), false);
 audio.props.onError(); await nextTick();
 assert.equal(walk(root).some(n => n.type === "audio"), false); assert.match(text(root), /浏览器无法播放这个音频/);
 assert.equal(find(root, "artifact-card-download").props.href, `${href}?download=1`);
});

test("playable video renders an inline player with controls outside the open button and still opens the preview from the card header", async t => {
 const {root} = mount(t, metadata({fileName: "clip.mp4", mimeType: "video/mp4"}));
 assert.ok(find(root, "artifact-card--video")); assert.ok(find(root, "has-thumbnail")); assert.ok(find(root, "has-player"));
 assert.equal(find(root, "artifact-card-actions"), undefined);
 assert.match(find(root, "media-more").props["aria-label"], /视频操作：测试附件/);
 const video = walk(root).find(n => n.type === "video");
 assert.equal(video.props.src, `${href}#t=0.1`); assert.equal(video.props.preload, "metadata");
 assert.equal(video.props.controls, ""); assert.equal(video.props.playsinline, "");
 assert.equal(walk(find(root, "artifact-card-open")).includes(video), false, "interactive video player is not nested inside the open button");
 const before = dispatched.length; click(find(root, "artifact-card-open"));
 assert.equal(dispatched.length, before + 1); assert.equal(dispatched.at(-1).detail.href, href);
 video.props.onError(); await nextTick();
 assert.equal(walk(root).some(n => n.type === "video"), false); assert.match(text(root), /视频未能直接播放/);
 click(find(root, "artifact-card-video-fallback")); assert.equal(dispatched.at(-1).detail.href, href);
});

test("HTML has page/source affordance but does not embed executable content in the card", t => {
 const {root} = mount(t, metadata({fileName: "page.html", mimeType: "text/html"}));
 assert.ok(find(root, "artifact-card--html")); assert.match(text(root), /页面 \/ 源码/);
 assert.equal(walk(root).some(n => ["img", "iframe", "script"].includes(n.type)), false);
});

test("desktop HTML opens an isolated window, keeping source, download and a fallback on the card", async t => {
 const calls = [];
 const content = '<!doctype html><button>试用</button>';
 window.obd = {previewHtml: async (...args) => { calls.push(args); return calls.length === 1; }};
 t.after(() => { delete window.obd; });
 globalThis.fetch = async url => { assert.equal(url, identity.contentUrl); return new Response(content); };
 const {root} = mount(t, metadata({fileName: 'demo.htm', mimeType: 'text/html'}));
 assert.match(text(root), /新窗口打开/);
 assert.equal(find(root, 'artifact-card-download').props.href, href+'?download=1');
 const count = dispatched.length;
 click(find(root, 'artifact-card-open'));
 await new Promise(resolve => setImmediate(resolve));
 assert.deepEqual(calls, [['demo.htm',content]]);
 assert.equal(dispatched.length, count);
 click(find(root, 'artifact-card-source'));
 assert.equal(dispatched.at(-1).detail.source, true);
 click(find(root, 'artifact-card-open'));
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(calls.length, 2);
 assert.equal(dispatched.length, count + 2);
 assert.equal(dispatched.at(-1).detail.href, identity.contentUrl);
});

test("offscreen cards stay lazy; metadata arrival updates the real type without remounting", async t => {
 const {root} = mount(t, null);
 let calls = 0;
 globalThis.fetch = async url => { calls++; assert.equal(url, identity.metadataUrl); return Response.json({ok: true, artifact: metadata({fileName: "deck.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation"})}); };
 assert.ok(find(root, "artifact-card--file")); assert.equal(calls, 0);
 observer.callback([{isIntersecting: true}]);
 await new Promise(resolve => setImmediate(resolve)); await nextTick();
 assert.equal(calls, 1); assert.ok(find(root, "artifact-card--presentation")); assert.equal(observer.disconnected, true);
});

test("unavailable metadata still exposes the original download and details retry path", async t => {
 const {root, record} = mount(t, null); record.metadataError = "missing"; await nextTick();
 assert.ok(find(root, "is-unavailable")); assert.match(text(root), /暂时无法读取附件信息/);
 assert.ok(find(root, "artifact-card-download")); click(find(root, "artifact-card-open"));
 assert.equal(dispatched.at(-1).detail.href, href);
});
