import {siteUrl} from './sidebarShortcuts.js';
import {native} from '../native/index.js';

const lookups = new Map();
const defaults = ['favicon.ico', 'favicon.png', 'apple-touch-icon.png'];

// Only request the public entry document, never a saved query or a deep action URL.
export function iconPage(value) {
  const site = siteUrl(value);
  if (!site) return '';
  site.search = site.hash = '';
  if (!site.pathname.endsWith('/') && !/\.html?$/i.test(site.pathname)) return new URL('.', site).href;
  return site.href;
}

function resolve(href, base) {
  if (!href?.trim()) return null;
  try {
    const url = new URL(href, base);
    if (url.origin === base.origin && /^https?:$/.test(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Skip an invalid link without losing the remaining icons. */ }
  return null;
}

function declaredIcons(html, page) {
  // A detached template keeps scripts, styles and non-icon resources inert.
  const template = document.createElement('template');
  template.innerHTML = html;
  const root = template.content;
  const base = resolve(root.querySelector('base[href]')?.getAttribute('href'), page) || page;
  const icons = [];
  for (const link of root.querySelectorAll('link[rel][href]')) {
    const rel = link.rel.toLowerCase().split(/\s+/);
    const regular = rel.includes('icon');
    if (!regular && !rel.includes('apple-touch-icon') && !rel.includes('apple-touch-icon-precomposed')) continue;
    const href = link.getAttribute('href').trim();
    const url = /^data:image\/(?:svg\+xml|png|webp|gif|jpeg|x-icon|vnd\.microsoft\.icon)[;,]/i.test(href)
      ? new URL(href) : resolve(href, base);
    if (!url) continue;
    const sizes = (link.getAttribute('sizes') || '').toLowerCase().split(/\s+/);
    const rank = sizes.includes('32x32') || sizes.includes('any') ? 0 : sizes.includes('64x64') ? 1 : 2;
    icons.push({href:url.href, rank:regular ? rank : 3});
  }
  return icons.sort((a,b) => a.rank - b.rank).map(i => i.href).slice(0, 5);
}

async function discover(page) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(page, {credentials:'omit', referrerPolicy:'no-referrer', signal:controller.signal});
    const final = new URL(response.url);
    if (!response.ok || final.origin !== page.origin || !response.body || !/^text\/html\b/i.test(response.headers.get('content-type') || '')) return [];
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let text = '', remaining = 65536;
    while (remaining > 0) {
      const {done, value} = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, remaining), {stream:true});
      remaining -= value.length;
      if (/<\/head\s*>/i.test(text)) break;
    }
    return declaredIcons(text, final);
  } catch {
    // Many sites block cross-origin HTML reads but still serve public images.
    return [];
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

async function findIcons(page, key, getIcon) {
  const mixed = location.protocol === 'https:' && page.protocol === 'http:';
  const icons = mixed && getIcon ? [] : await discover(page);
  if (!icons.length && getIcon) {
    try {
      const png = await getIcon(key, page.href);
      if (png?.startsWith('data:image/png;base64,')) return [png];
    } catch { /* The desktop host may be closing. */ }
  }
  const local = defaults.map(file => new URL(file, page).href);
  return [...new Set([...icons, ...local, ...defaults.map(file => `${page.origin}/${file}`)])];
}

export function iconCandidates(address, key) {
  const getIcon = key && native().sites.icon;
  // An unsaved preview cannot discover a private site on behalf of a saved bookmark.
  const cacheKey = getIcon ? `${key}:${address}` : address;
  const cached = lookups.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = findIcons(new URL(address), key, getIcon);
  if (lookups.size >= 64) lookups.delete(lookups.keys().next().value);
  lookups.set(cacheKey, {result, expires:Date.now() + 5 * 60_000});
  return result;
}
