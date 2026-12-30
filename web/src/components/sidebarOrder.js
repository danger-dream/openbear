import {userStorage} from '../sessionBoundary.js';

const ORDER = 'openbear.sidebar.order';

function read(key) {
  try {
    const keys = JSON.parse(userStorage(localStorage).getItem(key));
    if (Array.isArray(keys)) return keys.filter(k => typeof k === 'string');
  } catch { /* Storage can be unavailable. */ }
  return null;
}

export function sidebarOrder(keys, retain) {
  const saved = read(ORDER);
  if (saved) return [...new Set([...saved.filter(key => keys.includes(key) || retain?.(key)), ...keys])];
  // The old rail rendered both halves in source order, not in the order they were pinned.
  const first = read('openbear.sidebar.pinned') ?? ['memory', 'secrets', 'docs', 'notes', 'servers'];
  const rank = key => key === 'console' ? 0 : first.includes(key) ? 1 : 2;
  return [...keys].sort((a, b) => rank(a) - rank(b));
}

export function moveInSidebar(order, visible, from, to, save = true) {
  if (from === to || !visible[from] || !visible[to]) return order;
  const next = [...visible];
  next.splice(to, 0, ...next.splice(from, 1));
  // Temporarily disabled pages retain their slots when the remaining icons move.
  let index = 0;
  const result = order.map(key => visible.includes(key) ? next[index++] : key);
  if (save) try { userStorage(localStorage).setItem(ORDER, JSON.stringify(result)); } catch { /* Keep the order for this tab. */ }
  return result;
}
