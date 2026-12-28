// Only locator fields travel in a draft. The server derives the capsule label
// from the selected records and checks this locator again on every send.
const ID = /^[A-Za-z0-9_-]{1,160}$/;
const privateKey = /token|api[_-]?key|authorization|password|secret|cookie|session|credential|private.?key|access.?key|passwd|密码|密钥|凭证|^(html|files|code|script|bindings?|__proto__|constructor|prototype)$/i;
const unsafe = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069<>]|openbear:\/\/|-----BEGIN |\bbearer\s+|\bgh[pousr]_|\bsk-[A-Za-z0-9_-]{16,}/i;

function validValues(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return false;
  const entries = Object.entries(values);
  return entries.length <= 12 && entries.every(([key, value]) =>
    /^[\p{L}\p{N}_.-]{1,40}$/u.test(key) && !privateKey.test(key) &&
    (typeof value === 'boolean' || (typeof value === 'number' && Math.abs(value) <= Number.MAX_SAFE_INTEGER)
      || (typeof value === 'string' && [...value].length <= 80 && !unsafe.test(value))))
    && new URLSearchParams({v: JSON.stringify(values)}).toString().length <= 6002;
}

export function normalizeAppSelection(input) {
  const {id, itemId, version, snapshot, indices = [], values = {}} = input;
  if (typeof id !== 'string' || !ID.test(id) || typeof itemId !== 'string' || !/^sel_[0-9a-f]{32}$/.test(itemId)
    || typeof snapshot !== 'string' || !ID.test(snapshot) || !Number.isSafeInteger(version) || version < 1
    || !Array.isArray(indices) || indices.length > 100 || new Set(indices).size !== indices.length
    || !indices.every(i => Number.isInteger(i) && i >= 0 && i < 2 ** 31) || !validValues(values)
    || input.mode === 'mention' || (input.scope && input.scope !== 'full')) return null;
  const label = String(input.label || '内应用').replace(/[\r\n]/g, ' ').slice(0, 300);
  return {kind: 'app_selection', id, itemId, version, snapshot, indices, values, label, scope: 'full'};
}

export function appSelectionFromUrl(url, [, id, itemId], label) {
  const query = url.searchParams, keys = [...query.keys()];
  if (url.hash || url.search.length > 8193 || new Set(keys).size !== keys.length ||
    !keys.every(k => ['v', 'snapshot', 'rows', 'inputs'].includes(k)) || !/^[1-9]\d{0,15}$/.test(query.get('v'))) return null;
  const rows = query.has('rows') ? query.get('rows').split(',') : [];
  if (rows.some(i => !/^(0|[1-9]\d{0,9})$/.test(i))) return null;
  return normalizeAppSelection({id, itemId, label, version: Number(query.get('v')), snapshot: query.get('snapshot'),
    indices: rows.map(Number), values: JSON.parse(query.get('inputs') ?? '{}')});
}

export function appSelectionParams(ref) {
  const params = new URLSearchParams({v: ref.version, snapshot: ref.snapshot});
  if (ref.indices.length) params.set('rows', ref.indices.join(','));
  if (Object.keys(ref.values).length) params.set('inputs', JSON.stringify(ref.values));
  return params;
}
