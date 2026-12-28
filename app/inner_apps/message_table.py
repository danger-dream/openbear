"""Save visible text, never the Markdown DOM, source links or executable markup."""
from __future__ import annotations

from .normalization import normalize_view
from .store import digest, encode


def save_table(store, params):
    names, rows = params.get('headers'), params.get('rows')
    if (not isinstance(names, list) or not 1 <= len(names) <= 66
            or any(not isinstance(k, str) or not k.strip() or len(k) > 160 for k in names)
            or len(set(names)) != len(names) or not isinstance(rows, list) or not rows
            or any(not isinstance(r, list) or len(r) != len(names) or not all(isinstance(c, str) for c in r)
                   for r in rows)):
        raise ValueError('invalid_table')
    conversation = params.get('conversationUuid', '')
    if not isinstance(conversation, str) or len(conversation) > 160:
        raise ValueError('invalid_conversation')
    # Literal Markdown headings are labels, not action or executable metadata.
    aliases = {'action', 'actions', 'command', 'files', 'html', 'script', 'code', 'resources'}
    names = [f'{k}（原文）' if k.casefold() in aliases else k for k in names]
    if len(names) != len(set(names)):
        raise ValueError('invalid_table')
    records = [dict(zip(names, row)) for row in rows]
    if len(encode(records).encode()) > 2 << 20:
        raise ValueError('too_large')
    label = next((key for key in names if all(row[key].strip() for row in records)), None)
    if not label:
        label = '行号'
        while label in names:
            label += '列'
        names = [label, *names]
        records = [{label: i, **row} for i, row in enumerate(records, 1)]
    view, data, fields = normalize_view('table', records, {'columns': names, 'label': label})
    title = ' · '.join(names[:3])[:150]
    doc = dict(title=title, summary=f'对话表格 · {len(rows)} 行，{len(names)} 列', view=view, data=data, fields=fields)
    return store.save(doc, data_source='json', conversation=conversation, request_id='table:' + digest([conversation, doc]))
