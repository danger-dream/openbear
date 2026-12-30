<script setup>
import {computed, onBeforeUnmount, onMounted, ref} from "vue";
import {CodeXml, Globe, Image, FileText, FileCode, FileArchive, FileSpreadsheet, Presentation, FileAudio, FileVideo, File, Braces, Type, ArrowUpRight, Maximize2, Copy, Download, Play} from "@lucide/vue";
import {artifactPresentation} from "./artifactPresentation.js";
import MediaSurface from "./MediaSurface.vue";
import AudioPlayer from "./AudioPlayer.vue";
import {onArtifactDownload} from "./artifactDownload.js";
import {copyArtifactPath} from "./copyArtifactPath.js";
import {artifactFromUrl, artifactRecord, artifactSharedPath, desktopHtml, formatFileSize, loadArtifactCard, openArtifactPreview} from "./artifactFiles.js";

const props = defineProps({resolvedRecord: Object, href: {type: String, required: true}, label: {type: String, default: ""}});
const identity = artifactFromUrl(props.href);
const record = props.resolvedRecord || (identity ? artifactRecord(identity) : null);
const root = ref(null);
const nativePage = computed(() => !identity?.toolFile && desktopHtml(record?.metadata));
const opening = ref(false);
const presentation = computed(() => artifactPresentation(record?.metadata));
const icons = {html: Globe, image: Image, markdown: FileText, pdf: FileText, document: FileText, spreadsheet: FileSpreadsheet, presentation: Presentation, archive: FileArchive, audio: FileAudio, video: FileVideo, font: Type, code: FileCode, data: Braces, text: FileText, file: File};
const imageFailed = ref(false), mediaFailed = ref(false);
const playableAudio = computed(() => presentation.value.category === "audio" && presentation.value.previewable);
const playableVideo = computed(() => presentation.value.category === "video" && presentation.value.previewable);
const inlineMedia = computed(() => (playableAudio.value || playableVideo.value) && !mediaFailed.value);
const sharedPath = computed(() => artifactSharedPath(record?.metadata));
const title = computed(() => record?.summary?.title || props.label || record?.metadata?.fileName || "附件");
const excerpt = computed(() => {
	if (record?.metadataError) return "暂时无法读取附件信息，点击查看详情。";
	if (record?.metadata?.sizeBytes === 0) return "空文件";
	return record?.summary?.excerpt || "";
});
let observer;
function load() { observer?.disconnect(); if (record) void loadArtifactCard(record).catch(() => {}); }
async function open(event) {
	if (!identity || opening.value) return;
	opening.value = true;
	try { await openArtifactPreview(identity, title.value, event.currentTarget); }
	finally { opening.value = false; }
}
function source(event) { openArtifactPreview(identity, title.value, event.currentTarget, null, true); }
const openLabel = computed(() => `${record?.metadata && !presentation.value.previewable ? '查看附件详情' : '预览附件'}：${title.value}`);
function copyPath() { return copyArtifactPath(record?.metadata); }
onMounted(() => {
	if (props.resolvedRecord?.metadataError) return;
	if (typeof IntersectionObserver === "undefined") return load();
	observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) load(); }, {rootMargin: "160px"});
	observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
	<div ref="root" class="artifact-card" :class="[`artifact-card--${presentation.category}`, {'has-thumbnail': presentation.category === 'image' || playableVideo, 'has-player': playableAudio || playableVideo, 'media-inline': inlineMedia, 'is-unavailable': record?.metadataError, 'has-shared-path': sharedPath, 'opens-window': nativePage}]" :data-artifact-id="identity?.artifactUuid">
		<MediaSurface v-if="inlineMedia" :kind="presentation.category" :record="record" :href="identity.contentUrl" :label="title">
			<div v-if="playableVideo" class="artifact-card-thumbnail is-video">
				<!-- The media fragment makes iOS Safari paint the first frame instead of a blank box. -->
				<video class="artifact-card-video" :src="`${identity.contentUrl}#t=0.1`" :aria-label="title"
				       controls preload="metadata" playsinline @error="mediaFailed = true"></video>
			</div>
			<div v-else class="artifact-card-player">
				<AudioPlayer :src="identity.contentUrl" :label="title" @error="mediaFailed = true"/>
			</div>
			<button type="button" class="artifact-card-open media-enlarge" :aria-label="openLabel" :title="openLabel" @click.stop="open">
				<Maximize2 :size="16" aria-hidden="true"/>
			</button>
		</MediaSurface>
		<template v-else>
			<div v-if="playableVideo" class="artifact-card-thumbnail is-video is-failed">
				<button type="button" class="artifact-card-video-fallback" :aria-label="openLabel" @click.stop="open"><FileVideo :stroke-width="1.5"/><span>视频未能直接播放 · 点击打开或下载原文件</span></button>
			</div>
			<button type="button" class="artifact-card-open" :aria-label="openLabel" @click.stop="open">
				<span v-if="presentation.category === 'image'" class="artifact-card-thumbnail" :class="{'is-failed': imageFailed}" aria-hidden="true">
					<img v-if="!imageFailed" :src="identity?.contentUrl" alt="" loading="lazy" decoding="async" @error="imageFailed = true"/>
					<template v-else><Image :stroke-width="1.5"/><span>缩略图未能加载 · 点击重试查看</span></template>
					<span v-if="!imageFailed" class="artifact-card-image-hint"><Maximize2 :size="14"/>查看大图</span>
				</span>
				<span v-else-if="!playableVideo" class="artifact-card-icon" aria-hidden="true">
					<component :is="icons[presentation.category]" :size="23" :stroke-width="1.6"/>
					<span class="artifact-card-extension">{{ presentation.badge }}</span>
				</span>
				<span class="artifact-card-copy">
					<span class="artifact-card-title" :title="record?.metadata?.fileName || title">{{ title }}</span>
					<span v-if="record?.metadata?.fileName && record.metadata.fileName !== title" class="artifact-card-filename" :title="record.metadata.fileName">{{ record.metadata.fileName }}</span>
					<span v-if="excerpt" class="artifact-card-excerpt" :class="{'is-code': ['code', 'data'].includes(presentation.category)}">{{ excerpt }}</span>
					<span class="artifact-card-meta"><span class="artifact-card-type">{{ presentation.label }}</span><span aria-hidden="true">·</span><span>{{ record?.metadata ? formatFileSize(record.metadata.sizeBytes) : (record?.busy ? '读取信息中…' : '等待读取') }}</span><span v-if="record?.metadata" class="artifact-card-intent">{{ nativePage ? (opening ? '正在打开…' : '新窗口打开') : presentation.action }}<ArrowUpRight v-if="presentation.previewable" :size="12" aria-hidden="true"/></span></span>
				</span>
			</button>
			<div class="artifact-card-actions">
				<button v-if="nativePage" type="button" class="artifact-card-source" aria-label="查看 HTML 源码" title="查看 HTML 源码" @click.stop="source"><CodeXml :size="17" :stroke-width="1.7" aria-hidden="true"/></button>
				<button v-if="sharedPath" type="button" class="artifact-card-copy-path" :aria-label="`复制工作区路径：${sharedPath}`" title="复制工作区路径" @click.stop="copyPath"><Copy :size="16" :stroke-width="1.7" aria-hidden="true"/></button>
				<a class="artifact-card-download" :href="identity?.downloadUrl || href" download :aria-label="`下载原文件：${record?.metadata?.fileName || title}`" title="下载原文件" @click.stop="onArtifactDownload($event, identity)"><Download :size="17" :stroke-width="1.7" aria-hidden="true"/></a>
			</div>
			<div v-if="playableAudio" class="artifact-card-player">
				<span class="artifact-card-player-failed">浏览器无法播放这个音频，可以下载原文件查看。</span>
			</div>
		</template>
	</div>
</template>

<style>
.md-artifact-slot { margin: 12px 0; max-width: 620px; min-width: 0; }
.artifact-card { --artifact-accent: var(--ob-text-subtle); --artifact-tint: var(--ob-surface-soft); position: relative; display: grid; grid-template-columns: minmax(0, 1fr) auto; width: 100%; overflow: hidden; border: 1px solid var(--ob-border); border-radius: 12px; background: var(--ob-surface); color: var(--ob-text); transition: border-color .15s; }
.artifact-card--html, .artifact-card--document { --artifact-accent: var(--ob-blue); --artifact-tint: var(--ob-blue-soft); }
.artifact-card--pdf { --artifact-accent: var(--ob-danger); --artifact-tint: var(--ob-danger-soft); }
.artifact-card--spreadsheet, .artifact-card--data { --artifact-accent: var(--ob-success); --artifact-tint: var(--ob-success-soft); }
.artifact-card--presentation { --artifact-accent: var(--ob-orange); --artifact-tint: var(--ob-orange-soft); }
.artifact-card--archive { --artifact-accent: var(--ob-warning); --artifact-tint: var(--ob-warning-soft); }
.artifact-card--audio, .artifact-card--video { --artifact-accent: var(--ob-violet); --artifact-tint: var(--ob-violet-soft); }
.artifact-card:hover { border-color: var(--ob-border-strong); box-shadow: var(--ob-shadow-panel); }
@media (prefers-reduced-motion: no-preference) {
  .artifact-card { transition: border-color .15s, box-shadow .15s; }
}
.artifact-card-open { display: grid; grid-template-columns: 46px minmax(0, 1fr); align-items: start; gap: 12px; min-width: 0; width: 100%; padding: 14px; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.artifact-card-icon { display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 5px; width: 46px; min-height: 56px; padding: 7px 2px; border-radius: 8px; color: var(--artifact-accent); background: var(--artifact-tint); }
.artifact-card-extension { max-width: 100%; font: 600 10px/1.2 var(--ob-font-mono); overflow-wrap: anywhere; }
.artifact-card-copy { display: flex; min-width: 0; flex-direction: column; gap: 3px; }
.artifact-card-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ob-text-strong); font-size: 14px; font-weight: 600; line-height: 1.6; }
.artifact-card-filename { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ob-text-subtle); font-size: 11px; line-height: 1.5; }
.artifact-card-excerpt { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; margin: 3px 0; color: var(--ob-text-subtle); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.artifact-card-excerpt.is-code { font-family: var(--ob-font-mono); font-size: 11px; }
.artifact-card-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 3px 7px; margin-top: 3px; color: var(--ob-text-subtle); font-size: 12px; line-height: 1.5; }
.artifact-card-type { color: var(--ob-text-subtle); }
.artifact-card-intent { display: inline-flex; align-items: center; gap: 3px; margin-left: auto; color: var(--artifact-accent); }
.artifact-card-actions { display: flex; align-self: start; gap: 2px; padding: 12px 10px 0 0; }
/* Let the metadata row span the card; only the text above it needs to clear the actions. */
.artifact-card.opens-window .artifact-card-open { grid-area: 1 / 1 / 2 / -1; }
.artifact-card.opens-window .artifact-card-actions { grid-area: 1 / 2; }
.artifact-card.opens-window .artifact-card-copy { align-self: stretch; justify-content: space-between; }
.artifact-card.opens-window .artifact-card-copy > :not(.artifact-card-meta) { margin-right: 62px; }
.artifact-card.opens-window.has-shared-path .artifact-card-copy > :not(.artifact-card-meta) { margin-right: 94px; }
.artifact-card.opens-window .artifact-card-meta { flex-wrap: nowrap; align-items: flex-end; }
.artifact-card.opens-window .artifact-card-intent { margin: 0 2px 0 auto; white-space: nowrap; }
.artifact-card-source, .artifact-card-copy-path, .artifact-card-download { display: grid; place-items: center; flex: none; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 7px; background: transparent; color: var(--ob-text-subtle); text-decoration: none !important; cursor: pointer; }
.artifact-card-source:hover, .artifact-card-copy-path:hover, .artifact-card-download:hover { background: var(--ob-surface-soft); color: var(--ob-text-strong); }
.artifact-card-open:focus-visible, .artifact-card-source:focus-visible, .artifact-card-copy-path:focus-visible, .artifact-card-download:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: -3px; }
.artifact-card.is-unavailable .artifact-card-excerpt { color: var(--ob-text-muted); }
.artifact-card.has-thumbnail { display: block; }
.artifact-card.has-thumbnail:not(.media-inline) .artifact-card-open { display: block; padding: 0; }
.artifact-card.has-thumbnail .artifact-card-copy { padding: 12px 54px 12px 14px; }
.artifact-card.has-thumbnail.has-shared-path .artifact-card-copy { padding-right: 86px; }
.artifact-card.has-thumbnail .artifact-card-actions { position: absolute; bottom: 12px; right: 10px; padding: 0; }
.artifact-card-thumbnail { position: relative; display: flex; align-items: center; justify-content: center; height: 180px; padding: 10px; overflow: hidden; border-bottom: 1px solid var(--ob-border-soft); background: var(--ob-surface-soft); }
.artifact-card.artifact-card--image .artifact-card-thumbnail img { display: block; width: 100%; height: 100%; max-width: 100%; max-height: 100%; margin: 0; border-radius: 0; box-shadow: none; object-fit: contain; cursor: zoom-in; }
.artifact-card-image-hint { position: absolute; bottom: 10px; right: 10px; display: inline-flex; align-items: center; gap: 5px; padding: 5px 8px; border: 1px solid var(--ob-border-soft); border-radius: 6px; background: var(--ob-surface); color: var(--ob-text-subtle); font-size: 11px; line-height: 1.4; }
.artifact-card-thumbnail.is-failed { flex-direction: column; gap: 10px; color: var(--ob-text-muted); font-size: 12px; }
.artifact-card-thumbnail.is-failed > svg { width: 28px; height: 28px; }
.artifact-card-thumbnail.is-video { height: auto; min-height: 160px; max-height: min(56vh, 340px); padding: 0; background: #000; }
.artifact-card-thumbnail.is-video.is-failed { min-height: 132px; padding: 14px; background: var(--ob-surface-soft); }
.artifact-card.artifact-card--video .artifact-card-thumbnail video { display: block; width: 100%; height: auto; max-width: 100%; max-height: min(56vh, 340px); margin: 0; border-radius: 0; background: #000; object-fit: contain; }
.artifact-card-video-fallback { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; width: 100%; min-height: 104px; padding: 12px; border: 0; background: transparent; color: var(--ob-text-muted); font: inherit; font-size: 12px; cursor: pointer; }
.artifact-card-video-fallback > svg { width: 28px; height: 28px; }
.artifact-card-player { grid-column: 1 / -1; min-width: 0; padding: 0 14px 12px; }
.artifact-card.media-inline { display: block; width: min(100%, 560px); border: 0; border-radius: 14px; background: transparent; }
.artifact-card.media-inline:hover { box-shadow: none; }
.media-inline .artifact-card-thumbnail { border: 0; }
.media-inline .media-enlarge { grid-template-columns: none; gap: 0; }
.artifact-card--audio.media-inline { width: min(100%, 490px); border-radius: 26px; }
.artifact-card--audio.media-inline .artifact-card-player { padding: 0; min-width: 0; flex: 1; }
.media-audio .audio-player { padding-right: 0; gap: 8px; }
.media-audio .audio-player-seek { min-width: 24px; }
@container (max-width: 340px) {
  .media-audio .audio-player { gap: 5px; }
  .media-audio .audio-player-rate { min-width: 32px; padding: 0 3px; }
  .media-audio .audio-player-time { font-size: 11px; }
}
@container (max-width: 310px) {
  .media-audio .audio-player {
    display: grid; grid-template-columns: 36px minmax(0, 1fr) auto;
    grid-template-rows: 18px 20px; gap: 0 5px; align-content: center;
  }
  .media-audio .audio-player-toggle { grid-area: 1 / 1 / 3; }
  .media-audio .audio-player-rate { grid-area: 1 / 3 / 3; }
  .media-audio .audio-player-time { grid-area: 1 / 2; align-self: end; justify-self: center; }
  .media-audio .audio-player-seek { grid-area: 2 / 2; width: 100%; }
}
.artifact-card-player-failed { display: block; padding: 8px 10px; border-radius: 8px; background: var(--ob-surface-soft); color: var(--ob-text-muted); font-size: 12px; line-height: 1.5; }
@media (max-width: 600px) { .artifact-card-open { padding: 12px 10px; gap: 9px; grid-template-columns: 40px minmax(0, 1fr); } .artifact-card-icon { width: 40px; min-height: 52px; } .artifact-card-title { font-size: 13px; } .artifact-card-actions { padding: 10px 6px 0 0; gap: 0; } .artifact-card-intent { margin-left: 0; } .artifact-card-thumbnail { height: 150px; } .artifact-card-player { padding: 0 10px 10px; } }
@media (prefers-reduced-motion: reduce) { .artifact-card, .artifact-card-play { transition: none; } }
</style>
