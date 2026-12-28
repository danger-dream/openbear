import {contextFetch} from '../sessionBoundary.js';
import {artifactFormat, loadArtifactMetadata} from './artifactFiles.js';

const imageExtensions = {'image/jpeg':'jpg', 'image/png':'png', 'image/webp':'webp', 'image/gif':'gif', 'image/avif':'avif', 'image/bmp':'bmp'};

async function originalFile({record, href, kind}, signal) {
	const meta = record && (record.metadata || await loadArtifactMetadata(record));
	let response;
	try {
		// Only registered files use the authenticated resource path. Never send
		// session headers, cookies or the page URL to a remote image host.
		response = record
			? await contextFetch(record.identity.downloadUrl, {signal, credentials:'same-origin', redirect:'error'})
			: await fetch(href, {signal, credentials:'omit', referrerPolicy:'no-referrer', mode:'cors'});
	} catch {
		throw new Error(record ? '原文件读取失败，请重试' : '无法读取外站图片，请先保存到设备');
	}
	if (!response.ok) throw new Error(`原文件读取失败（HTTP ${response.status}）`);
	const blob = await response.blob();
	if (!blob.size || (Number.isSafeInteger(meta?.sizeBytes) && blob.size !== meta.sizeBytes)) {
		throw new Error('原文件不完整或已变化，请刷新后重试');
	}
	const type = blob.type.split(';')[0];
	const mimeType = type && type !== 'application/octet-stream' ? type : meta?.mimeType || type;
	const fileName = meta?.fileName || `image.${imageExtensions[mimeType] || 'bin'}`;
	if (artifactFormat({fileName, mimeType}).kind !== kind) throw new Error('原文件格式与预览不符，请刷新后重试');
	return new File([blob], fileName, {type:mimeType});
}

async function clipboardPng(source, signal) {
	const file = await originalFile(source, signal);
	if (file.type === 'image/png') return file;
	const url = URL.createObjectURL(file);
	try {
		const image = new Image();
		image.src = url;
		await image.decode();
		const canvas = document.createElement('canvas');
		if (image.naturalWidth * image.naturalHeight > 32 * 1024 * 1024) throw new Error('图片太大，请下载原图');
		canvas.width = image.naturalWidth;
		canvas.height = image.naturalHeight;
		canvas.getContext('2d').drawImage(image, 0, 0);
		const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
		if (!png) throw new Error('无法复制这张图片，请下载原图');
		return png;
	} finally { URL.revokeObjectURL(url); }
}

export async function copyMediaImage(source, signal) {
	if (!navigator.clipboard?.write || !globalThis.ClipboardItem) throw new Error('当前浏览器不支持复制图片，请下载原图');
	// Safari requires write() itself to run within the original click.
	const png = clipboardPng(source, signal);
	let failure;
	png.catch(error => { failure = error; });
	try { await navigator.clipboard.write([new ClipboardItem({'image/png':png})]); }
	catch { throw failure || new Error('复制图片失败，请检查剪贴板权限或下载原图'); }
}

export async function addMediaToDraft(root, source, signal) {
	const timeline = root.closest('[data-media-draft]');
	const key = timeline?.dataset.mediaDraft;
	if (!key) throw new Error('请在聊天中添加附件');
	const file = await originalFile(source, signal);
	if (signal.aborted || !root.isConnected || root.closest('[data-media-draft]') !== timeline || timeline.dataset.mediaDraft !== key) {
		throw new Error('已切换聊天，未添加附件');
	}
	// Markdown artifact roots mount separately from the console's Vue tree.
	// Bubble only to this timeline, not to another open console or assistant.
	const detail = {file, key, error:'当前聊天无法添加附件'};
	root.dispatchEvent(new CustomEvent('attach-media', {bubbles:true, detail}));
	if (detail.error) throw new Error(detail.error);
}
