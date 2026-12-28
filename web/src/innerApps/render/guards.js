const reserved = /^(?:__proto__|constructor|prototype|html|files|script|password|secret|token|authorization|cookie|credentials?|bindings?|private[_-]?key|api[_-]?key|密码|密钥|凭证)$/i;
const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]|-----BEGIN |\bbearer\s+|openbear:\/\//i;

export const STATE_LIMIT = 65536;

export function chartIdentity(doc) {
  const fields = doc.fields || {};
  // Duplicate table rows can only be identified within their original sample.
  return doc.view === 'compare' && Array.isArray(fields.columns) ?
    JSON.stringify([doc.view, fields.columns, doc.version, doc.snapshot]) :
    JSON.stringify([doc.view, fields.id || fields.label, fields.time, fields.series]);
}

export function plain(value) {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

// MessagePort carries structured clones, not just JSON: reject cycles, sparse
// arrays, buffers, access to special properties and unbounded/deep structures.
export function objectIssue(value, limit) {
  let left = limit;
  const seen = new Set();
  function visit(v, depth) {
    if (depth > 8 || --left < 0) return false;
    if (typeof v === 'string') return (left -= v.length) >= 0 && !unsafe.test(v);
    if (v === null || typeof v === 'boolean' || Number.isFinite(v)) return true;
    if (seen.has(v) || (!plain(v) && !Array.isArray(v))) return false;
    seen.add(v);
    if (Array.isArray(v) && v.length > 1000) return false;
    const keys = Object.keys(v);
    if (keys.length > 1000 || (Array.isArray(v) && keys.length !== v.length)) return false;
    return keys.every(key => key.length <= 100 && !reserved.test(key) && !unsafe.test(key) && visit(v[key], depth + 1));
  }
  if (!plain(value) || !visit(value, 0)) return left < 0 ? 'too_large' : 'invalid';
  return JSON.stringify(value).length > limit ? 'too_large' : '';
}

export function validObject(value, limit = 16384) {
  return !objectIssue(value, limit);
}

export function selectionFor(doc, payload) {
  if (!validObject(payload, 4096)) return null;
  const {label = '', indices = [], values, ...params} = payload;
  if (typeof label !== 'string' || label.length > 160 || /[<>\n\t]/.test(label)) return null;
  const size = Array.isArray(doc.data) ? doc.data.length : 0;
  if (!Array.isArray(indices) || indices.length > 100 || new Set(indices).size !== indices.length ||
    !indices.every(i => Number.isSafeInteger(i) && i >= 0 && i < size)) return null;
  if (values !== undefined && Object.keys(params).length) return null;
  const inputs = values ?? params;
  if (!plain(inputs)) return null;
  const keys = Object.keys(inputs);
  const types = doc.fields?.inputs ?? {};
  if (keys.length > 12 || keys.some(key => {
    const value = inputs[key];
    return !/^[\p{L}\p{N}_.-]{1,40}$/u.test(key) || !['number', 'string', 'boolean'].includes(typeof value) ||
      (typeof value === 'string' && (value.length > 80 || /[<>\n\t]/.test(value))) ||
      (typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER) ||
      (Object.keys(types).length ? types[key] !== typeof value : typeof value === 'string');
  })) return null;
  const text = label.trim() || keys.map(k => `${k} ${inputs[k]}`).join(' · ') || `已选 ${indices.length} 条`;
  return indices.length || keys.length ? {label: text.slice(0, 160), indices, values: inputs} : null;
}

export function acceptMessage(data, mountId, last) {
  return plain(data) && data.mountId === mountId && Number.isSafeInteger(data.seq) && data.seq > last &&
    typeof data.type === 'string' && data.type.length <= 20;
}

export function askRequest(payload, selection) {
  const {text = '', mode = 'fill'} = payload;
  if (typeof text !== 'string' || text.length > 2000 || unsafe.test(text) || !['fill', 'submit'].includes(mode) ||
    (!text.trim() && !selection)) return null;
  // Older pages still request submit. Host approval only creates a draft.
  return {text, mode: 'fill', selection};
}
