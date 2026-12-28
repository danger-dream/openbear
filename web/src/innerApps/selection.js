import {normalizeReference, referenceErrorText, referenceKey, referencesInText, referenceToken} from '../references/codec.js';

// Capture the event synchronously. No page-provided labels, records, operations
// or other references are forwarded; a page may only propose editable prose.
export async function selectionDraft(detail, request) {
  const {appId, version, snapshot} = detail.doc;
  const selection = detail.selection ?? {};
  const text = typeof detail.text === 'string' ? detail.text.trim() : '';
  if (text.length > 2000 || /openbear:\/\/ref\/|[\0\u202a-\u202e\u2066-\u2069]/i.test(text)) {
    throw new Error('应用提供的文字过长或包含其他引用，请直接输入问题');
  }
  if (typeof selection !== 'object' || Array.isArray(selection) ||
    !Array.isArray(selection.indices ?? []) || (selection.values != null &&
    (Array.isArray(selection.values) || typeof selection.values !== 'object'))) {
    throw new Error(referenceErrorText('invalid_selection'));
  }
  const params = {appId, version, snapshot, indices: [...(selection.indices ?? [])], values: {...selection.values}};
  const ref = normalizeReference(await request('selection', params));
  if (ref?.kind !== 'app_selection' || ref.id !== appId || ref.version !== version || ref.snapshot !== snapshot
    || JSON.stringify(ref.indices) !== JSON.stringify(params.indices)
    || Object.keys(ref.values).length !== Object.keys(params.values).length
    || Object.entries(ref.values).some(([key,value]) => params.values[key] !== value)) {
    throw new Error(referenceErrorText('selection_expired'));
  }
  return draft => {
    // Start on a separate line so even a draft ending inside a code fence
    // cannot silently turn this citation into an inert Markdown example.
    const exists = referencesInText(draft).some(item => referenceKey(item) === referenceKey(ref));
    const body = draft && text ? `${draft}\n${text}` : draft || text;
    return exists ? body : `${referenceToken(ref)}\n${body}`;
  };
}
