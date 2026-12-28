// No browser API on native: use display names already present in tool results.
const settings = new Map();
const servers = new Map();
export const settingNamesVersion = {value: 0};
export function rememberSettingNames(specs) {
  const entries = Array.isArray(specs) ? specs.map(s => [s?.path, s?.title]) : Object.entries(specs || {});
  for (const [path, value] of entries) {
    const title = value?.title || value;
    if (path && typeof title === 'string' && title && settings.get(path) !== title) {
      settings.set(path, title);
      settingNamesVersion.value++;
    }
  }
}
export function rememberServerNames(items) {
  for (const item of items || []) if (item?.id && item.name) servers.set(item.id, item.name);
}
export const settingName = path => settings.get(path) || '';
export const serverName = id => servers.get(id) || (id === 'local' ? '本机' : '');
