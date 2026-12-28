import {artifactFormat, formatFileSize, resourceFileIdentity} from '../../artifacts/artifactFiles.js';
import {contextResourceUrl} from '../../sessionBoundary.js';

export const resourceViews = [
	{key: 'files', label: '会话文件', search: '搜索全部资源'},
	{key: 'images', label: '图片', search: '搜索图片'},
	{key: 'uploaded', label: '上传', search: '搜索上传的文件'},
	{key: 'project', label: '项目', search: '搜索项目文件'},
	{key: 'tools', label: '工具', search: '搜索工具记录'},
];

const clock = new Intl.DateTimeFormat('zh-CN', {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const calendar = new Intl.DateTimeFormat('zh-CN', {month: 'long', day: 'numeric'});
const fullDate = new Intl.DateTimeFormat('zh-CN', {year: 'numeric', month: 'long', day: 'numeric'});

function dayLabel(date, today, yesterday) {
	if (!date) return '日期未知';
	if (date.toDateString() === today.toDateString()) return '今天';
	if (date.toDateString() === yesterday.toDateString()) return '昨天';
	return (date.getFullYear() === today.getFullYear() ? calendar : fullDate).format(date);
}

function folderHint(item, q) {
	const key = q.toLowerCase();
	if (!key || !item.path || item.fileName?.toLowerCase().includes(key)) return '';
	const folder = item.path.split(/[\\/]/).slice(0, -1).find(name => name.toLowerCase().includes(key));
	return folder ? `${folder}/` : '';
}

export function resourceItem(item, uuid, q, thumbnails) {
	const identity = resourceFileIdentity(uuid, item.id);
	const image = item.canOpen && (item.image ?? artifactFormat(item).kind === 'image');
	const date = item.createdAt > 0 ? new Date(item.createdAt * 1000) : null;
	const time = date ? clock.format(date) : '时间未知';
	const size = item.sizeBytes == null || item.sizeBytes === '' ? '大小未知' : formatFileSize(item.sizeBytes);
	return {...item, identity, image, date, time, size, hint: item.hint || folderHint(item, q),
		name: item.fileName || item.path || '未命名文件',
		stamp: date ? `${calendar.format(date)} ${time}` : time,
		thumbnail: image && thumbnails ? contextResourceUrl(`${identity.metadataUrl}/thumbnail`) : ''};
}

export function dateGroups(items, today = new Date()) {
	const yesterday = new Date(today);
	yesterday.setDate(today.getDate() - 1);
	const groups = new Map();
	for (const item of items) {
		const label = dayLabel(item.date, today, yesterday);
		if (!groups.has(label)) groups.set(label, []);
		groups.get(label).push(item);
	}
	return Array.from(groups, ([label, rows]) => ({label, rows}));
}

// Older controllers ignore view and page by source. Keep their results usable without fetching every page.
export function legacyVisible(item, view) {
	if (view === 'files') return item.group === 'generated' || item.group === 'uploaded';
	if (view === 'images') return item.image && item.kind !== 'cache';
	return view === 'all' || item.group === view;
}
