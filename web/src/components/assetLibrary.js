import { ElMessage } from 'element-plus';
import { copyTextToClipboard } from '../utils/clipboard.js';
import { formatAssetTime } from '../utils/assetTime.js';

export const libraries = {
  mem: { title: '记忆管理', label: '记忆', sort: 'entries', search: '搜索名称、正文或引用' },
  secret: { title: '凭证库', label: '凭证', sort: 'secrets', search: '搜索名称、用途或标签' },
  doc: { title: '文档库', label: '文档', sort: 'docs', search: '搜索标题、正文或项目' },
};
export const statuses = {
  always: '始终携带', index: '按需读取', enabled: '已启用', off: '已停用', archived: '已归档',
  recent: '最近使用', stale: '90 天未用', never: '无记录', all: '全部',
};
export function status(kind, row) {
  if (row.archived) return 'archived';
  if (!row.enabled) return 'off';
  if (kind === 'mem') return row.expanded ? 'always' : 'index';
  return 'enabled';
}
export function statusPatch(mode) {
  switch (mode) {
    case 'archived': return { archived: 1, enabled: 0 };
    case 'restore': return { archived: 0 };
    case 'off': return { enabled: 0 };
    case 'index': case 'always': return { enabled: 1, expanded: mode === 'always' ? 1 : 0 };
    default: return { enabled: 1, archived: 0 };
  }
}
export function matchesTab(kind, row, tab) {
  const seconds = Number(row.last_used_at || 0);
  const days = (Date.now() / 1000 - seconds) / 86400;
  if (tab === 'recent') return seconds && days <= 7;
  if (tab === 'stale') return !seconds || days > 90;
  if (tab === 'never') return !seconds;
  return tab === 'all' || tab === status(kind, row);
}
export function usedAt(row, compact = false) {
  if (!row.last_used_at) return '无使用记录';
  const text = formatAssetTime(row.last_used_at);
  if (!compact) return `最近使用：${text}`;
  const today = formatAssetTime(Date.now() / 1000);
  return text.slice(0, 10) === today.slice(0, 10) ? '今天' : text.slice(0, 4) === today.slice(0, 4) ? text.slice(5, 10) : text.slice(0, 10);
}
export function splitList(value) {
  return Array.isArray(value) ? value : String(value || '').split(/[,，\n]/).map(s => s.trim()).filter(Boolean);
}
export const assetTitle = row => row.title || row.name || '未命名';
export function reference(kind, row) {
  const key = kind === 'mem' ? row.ref : row.name;
  return key ? `@${kind}/${key}` : '';
}
export function searchable(kind, row, body = '') {
  // Search only public metadata on credentials, even when a detail has been read.
  const values = [row.note || row.summary, reference(kind, row), row.grp, row.tags, row.project];
  if (kind !== 'secret') values.push(kind === 'mem' ? row.body : body);
  return values.filter(Boolean).map(value => String(value).replace(/\s+/g, ' ').trim());
}
export function matchSummary(title, fields, query) {
  if (query) {
    const needle = query.toLowerCase();
    const match = fields.find(value => value.toLowerCase().includes(needle));
    if (!match && !title.toLowerCase().includes(needle)) return null;
    if (match) {
      const start = Math.max(0, match.toLowerCase().indexOf(needle) - 8);
      return (start ? '…' : '') + match.slice(start, start + 180);
    }
  }
  return '';
}
export function excerpt(text) {
  return (text || '').slice(0, 600).replace(/^#+\s*/gm, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 180);
}
const byTitle = new Intl.Collator('zh-CN', {numeric: true, sensitivity: 'base'});
export function orderedAssets(items, order) {
  if (order === 'manual') return items;
  if (order === 'name' || order === 'reverse') {
    const direction = order === 'name' ? 1 : -1;
    return [...items].sort((a, b) => direction * byTitle.compare(assetTitle(a), assetTitle(b)));
  }
  const stamp = order === 'used' ? row => row.last_used_at
    : order === 'created' ? row => row.createdAt ?? row.created_at : row => row.updatedAt ?? row.updated_at;
  return [...items].sort((a, b) => (Number(stamp(b)) || 0) - (Number(stamp(a)) || 0));
}
export function grouped(items, kind, order = 'manual') {
  const groups = new Map(), pinned = [];
  for (const item of items) {
    if (kind === 'mem' && status(kind, item) === 'always') {
      pinned.push(item);
      continue;
    }
    const name = item.grp || '';
    if (!groups.has(name)) groups.set(name, { key: `group:${name}`, name, items: [] });
    groups.get(name).items.push(item);
  }
  const sections = [...groups.values()];
  if (pinned.length) sections.unshift({ key: 'pinned', pinned: true, name: statuses.always, items: pinned });
  for (const section of sections) section.items = orderedAssets(section.items, order);
  return sections;
}
export function reorderPayload(kind, groups) {
  // The existing reorder endpoint also writes expanded; never infer it from a drop target.
  return groups.flatMap(group => group.items.map(item => ({ id: item.id, grp: group.pinned ? (item.grp || '') : group.name,
    ...(kind === 'mem' ? { expanded: Number(!!item.expanded) } : {}),
  }))).map((row, i) => ({ ...row, sort: (i + 1) * 10 }));
}
export async function copyAssetText(text, label) {
  try {
    if (await copyTextToClipboard(text)) ElMessage.success(`已复制${label}`);
    else ElMessage.info('没有可复制的内容');
  } catch { ElMessage.error('复制失败，请手动复制'); }
}
