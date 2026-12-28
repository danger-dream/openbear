"""Read-only selection locators. Only ReferenceMaterials.save persists a snapshot.

The app's page supplies indices into an immutable sample, never records, code,
permissions or a computed answer. Rebuild the same projection for preview and
again at send time. itemId identifies that projection; it grants no access.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
from urllib.parse import parse_qsl, quote_plus

from app.mcp.output import is_secret_key, redact_text_secrets

_ID = re.compile(r'[a-zA-Z0-9_-]{1,160}')
_PRIVATE = re.compile(r'credential|private.?key|access.?key|passwd|密码|密钥|凭证|^(html|files|code|script|bindings?|__proto__|constructor|prototype)$', re.I)
_UNSAFE = re.compile(r'[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069<>]|openbear://|-----BEGIN |\bbearer\s+|\bgh[pousr]_', re.I)
_INVALID = 'invalid_selection'
_STALE = 'selection_expired'


def _check(condition):
    if not condition:
        raise ValueError(_INVALID)


def _scalar(value):
    if isinstance(value, str):
        _check(len(value) <= 512 and not _UNSAFE.search(value) and redact_text_secrets(value) == value)
        _check(not re.search(r'[\ud800-\udfff]', value))
    elif type(value) in (float, int):
        _check(abs(value) <= 2**53 - 1 and math.isfinite(value))
    else:
        _check(value is None or isinstance(value, bool))
    return value


def _name(key, limit=80):
    _check(isinstance(key, str) and 0 < len(key) <= limit and not is_secret_key(key) and not _PRIVATE.search(key))
    return _scalar(key)


def _selector(app, version, snapshot, indices, values):
    _check(all(isinstance(s, str) and _ID.fullmatch(s) for s in (app, snapshot)))
    _check(type(version) is int and 0 < version <= 2**53 - 1)
    _check(isinstance(indices, list) and len(indices) <= 100)
    _check(all(type(i) is int and 0 <= i < 2**31 for i in indices) and len(set(indices)) == len(indices))
    _check(isinstance(values, dict) and len(values) <= 12)
    inputs = {}
    for k, v in values.items():
        _check(isinstance(k, str) and re.fullmatch(r'[\w.-]{1,40}', k))
        _check(v is not None and (not isinstance(v, str) or len(v) <= 80))
        number = _scalar(v)
        inputs[_name(k)] = int(number) if type(number) is float and number.is_integer() else number
    _check(len(quote_plus(_encode(inputs))) <= 6000)
    return {'kind': 'app_selection', 'id': app, 'version': version, 'snapshot': snapshot,
            'indices': list(indices), 'values': inputs, 'scope': 'full'}


def from_url(parts, query, label):
    """The same closed URL grammar as web/src/references/codec.js."""
    _check(len(parts) == 3 and re.fullmatch(r'sel_[0-9a-f]{32}', parts[2]) and len(query) <= 8192)
    pairs = parse_qsl(query, keep_blank_values=True, strict_parsing=True, max_num_fields=4)
    args = dict(pairs)
    _check(len(args) == len(pairs) and not args.keys() - {'v', 'snapshot', 'rows', 'inputs'})
    _check(re.fullmatch(r'[1-9][0-9]{0,15}', args.get('v', '')))
    rows = args['rows'].split(',') if 'rows' in args else []
    _check(all(re.fullmatch(r'0|[1-9][0-9]{0,9}', i) for i in rows))
    try:
        values = json.loads(args.get('inputs', '{}'))
    except RecursionError:
        raise ValueError(_INVALID) from None
    ref = _selector(parts[1], int(args['v']), args.get('snapshot'), list(map(int, rows)), values)
    return {**ref, 'itemId': parts[2], 'label': label[:300]}


def _records(doc, indices):
    if not indices:
        return []
    view, fields, rows = doc['view'], doc['fields'], doc['data']
    if view == 'relation':
        rows = rows.get('nodes') if isinstance(rows, dict) else None
    _check(isinstance(rows, list) and max(indices) < len(rows))
    # Only chart-mapped columns, not other fields present in the same row.
    roles = {'breakdown': ('id', 'parent', 'label', 'value', 'previous'),
             'trend': ('id', 'time', 'series', 'value'), 'compare': ('id', 'label'),
             'relation': ('id', 'label'), 'html': ('id', 'label', 'value')}
    _check(view in roles)
    columns = [fields.get(role, role) for role in roles[view] if role in fields or view in ('relation', 'html')]
    if view == 'compare':
        if 'columns' in fields:
            # A table has one explicit display allowlist. Hidden stable keys,
            # metrics metadata and draft-supplied fields never widen it.
            columns = fields['columns']
            _check(isinstance(columns, list) and fields.get('label') in columns)
        else:
            _check(isinstance(fields.get('metrics'), list))
            columns.extend(fields['metrics'])
    _check(len(columns) <= 66)
    limit = 160 if view == 'compare' and 'columns' in fields else 80
    columns = [_name(k, limit) for k in columns]
    records = []
    for i in indices:
        row = rows[i]
        _check(isinstance(row, dict))
        record = {key: _scalar(row[key]) for key in columns if key in row}
        _check(record)
        records.append(record)
    return records


def _encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(',', ':'))


def _project(store, selector):
    try:
        doc = store.get(selector['id'], selector['version'])
    except ValueError:
        raise ValueError(_STALE) from None
    if (doc.get('deleted') or doc['appId'] != selector['id'] or doc['version'] != selector['version']
            or doc['snapshot'] != selector['snapshot']):
        raise ValueError(_STALE)
    fields = doc['fields']
    _check(isinstance(fields, dict))
    # A style edit of a built-in sheet changes its renderer to HTML. Reuse the
    # visible-column projection only with an immutable matching sheet revision,
    # never on the strength of a page's own fields or selection payload.
    sheet = doc['view'] == 'html' and 'columns' in fields and store.from_table(doc)
    records = _records(dict(doc, view='compare') if sheet else doc, selector['indices'])
    title = _scalar(doc['title'])
    data = {'title': title, 'records': records}
    if records:
        for key in ('scope', 'sampledAt', 'simulated', 'unit'):
            if key in fields and not isinstance(fields[key], dict):
                data[key] = _scalar(fields[key])
        if 'sampledAt' not in data and 'sampledAt' in doc:
            data['sampledAt'] = doc['sampledAt']
        if doc['view'] == 'trend' and 'timeZone' in fields:
            data['timeZone'] = _scalar(fields['timeZone'])
        units = fields.get('units', fields.get('unit'))
        if isinstance(units, dict):
            names = records[0]
            if doc['view'] == 'trend' and 'series' in fields:
                names = [str(row[fields['series']]) for row in records if fields['series'] in row]
            data['units'] = {k: _scalar(units[k]) for k in names if k in units}
    values = selector['values']
    if values:
        # Only custom forms have non-data inputs. With no declared input types
        # accept numeric and toggle controls, never arbitrary page text.
        types = fields.get('inputs', {})
        _check(doc['view'] == 'html' and isinstance(types, dict))
        for key, value in values.items():
            actual = 'boolean' if isinstance(value, bool) else 'string' if isinstance(value, str) else 'number'
            _check(types.get(key) == actual if types else actual != 'string')
        data['userInputs'] = values
    content = _encode(data)
    _check(len(content) <= 24000)
    # Bind the version, row positions and actual visible record keys/values.
    # Even for data without an id column, (snapshot, index) is immutable.
    digest = hashlib.sha256(_encode([selector, records]).encode()).hexdigest()[:32]
    label = title
    if records:
        first = records[0]
        key = fields.get('label', fields.get('time', 'label'))
        name = first.get(key) if isinstance(key, str) else None
        label = f'{title[:60]} · {str(name)[:60]}' if name is not None else title[:60]
        if len(records) > 1:
            label += f' 等 {len(records)} 条'
        elif doc['view'] == 'breakdown' and first.get(fields.get('value')) is not None:
            label += f" · {first[fields['value']]} {data.get('unit', '')}"
    elif values:
        label += ' · 试算输入'
    return {**selector, 'label': label.strip()[:160], 'itemId': 'sel_' + digest}, content


def freeze(store, params) -> dict:
    """POST selection: issue only a portable draft locator, without saving data."""
    _check(isinstance(params, dict))
    selector = _selector(params.get('appId'), params.get('version'), params.get('snapshot'),
                         params.get('indices', []), params.get('values', {}))
    return _project(store, selector)[0]


def resolve_selection(db, ref):
    from app.inner_apps import store_for_db

    selector = _selector(ref['id'], ref['version'], ref['snapshot'], ref['indices'], ref['values'])
    current, content = _project(store_for_db(db), selector)
    if current['itemId'] != ref['itemId']:
        raise ValueError(_STALE)
    return current['label'], content
