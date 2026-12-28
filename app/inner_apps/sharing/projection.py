"""Build a guest document from scratch, never by hiding parts of an owner document."""
from __future__ import annotations

import math
import re

from ..present import validate_doc
from ..store import encode
from ..studio.manifest import LOCAL_ROOT, check_private

_PRIVATE = re.compile(
    r'(?i)password|passwd|token|api[_-]?key|private|secret|cookie|authorization|credential|binding|'
    r'path|directory|session|__proto__|constructor|prototype|files?|html|源码|私密|密码|令牌|密钥|凭证|绑定|路径')
_PATH = re.compile(r'(?:^|[\s="\'（(：:])(?:[/\\]|[a-zA-Z]:[/\\]|~[/\\])|://|[\x00-\x1f\u202a-\u202e\u2066-\u2069]')
_IDENTIFIER = re.compile(r'[\w.\-]{1,64}')
# Complete samples may contain nested records, long text and chart labels like
# /data. Reject host/credential fields, not arbitrary occurrences in scripts.
_RESERVED = re.compile(
    r'(?i)constructor|prototype|appId|displayId|snapshot|conversationUuid|turnUuid|'
    r'session(?:Id|Uuid|Token)?|ownerId|manifest|files|bindings?|permissions?|grants?|backend|'
    r'password|passwd|(?:access|refresh|auth|api)?token|(?:api|private|secret|access)key|secret|private|'
    r'auth|authorization|cookie|credentials?|密码|令牌|密钥|凭证|绑定|私密')
_LOCAL = re.compile(r'(?i)[a-z]:[/\\]+users[/\\]|\.ssh[/\\]|/etc/(?:shadow|passwd)\b|/private(?:/|\b)')
_ROLES = {
    'breakdown': ('id', 'label', 'value', 'parent', 'previous', 'total'),
    'compare': ('id', 'label', 'columns', 'metrics'),
    'trend': ('id', 'time', 'timeZone', 'series', 'value'),
    'relation': ('id', 'label', 'source', 'target'),
}


def public_name(name):
    return (isinstance(name, str) and _IDENTIFIER.fullmatch(name) is not None
            and not name.startswith('_') and not _PRIVATE.search(name))


def _safe(value):
    if isinstance(value, str):
        if len(value) > 512 or _PATH.search(value):
            return False
        try:
            check_private({'value': value})
        except ValueError:
            return False
        return True
    return value is None or isinstance(value, bool) or (type(value) in (float, int) and abs(value) < 2**53 and math.isfinite(value))


def _groups(doc):
    data = doc.get('data', {})
    if doc['view'] == 'relation':
        return {'nodes.': data['nodes'], 'edges.': data['edges']}
    return {'': data if isinstance(data, list) else [data]}


def columns(doc):
    """Any row with a compound or sensitive value disqualifies that entire column."""
    result = []
    for prefix, rows in _groups(doc).items():
        if not rows or not all(isinstance(row, dict) for row in rows):
            continue
        names = dict.fromkeys(name for row in rows for name in row)
        excluded = {name for row in rows for name, value in row.items() if not _safe(value)}
        for name in names:
            if len(result) == 128:
                break
            if name not in excluded and public_name(name) and _safe(name):
                result.append(prefix + name)
    return result


def _unit(value):
    return isinstance(value, str) and len(value) <= 24 and _safe(value)


def _mapping(doc, selected, data, include_total):
    view, f = doc['view'], doc['fields']
    if view == 'relation':
        fields = {key: f.get(key, key) for key in ('id', 'label', 'source', 'target')}
        required = {'nodes.' + fields[k] for k in ('id', 'label')}
        if data['edges']:
            required.update('edges.' + fields[k] for k in ('source', 'target'))
        else:
            fields.pop('source')
            fields.pop('target')
        if required != selected:
            raise ValueError('share_fields')
        return fields
    roles = {'breakdown': ('label', 'value', 'id', 'parent', 'previous'),
             'compare': ('label', 'id'), 'trend': ('time', 'series', 'value')}[view]
    fields = {k: f[k] for k in roles if f.get(k) in selected}
    if view == 'breakdown' and f.get('parent') and 'parent' not in fields:
        # Removing hierarchy would add subtotals and their children twice.
        raise ValueError('share_fields')
    metrics = [key for key in f.get('metrics', []) if key in selected] if view == 'compare' else []
    if selected != set(fields.values()) | set(metrics):
        raise ValueError('share_fields')
    if view == 'compare':
        fields['metrics'] = metrics
    if view == 'trend':
        fields['timeZone'] = f.get('timeZone', 'Asia/Shanghai')
    if include_total:
        if view != 'breakdown' or 'total' not in f:
            raise ValueError('share_fields')
        fields['total'] = f['total']
    units = f.get('units') or f.get('unit')
    if _unit(units):
        fields['unit'] = units
    elif isinstance(units, dict):
        keys = {str(row[fields['series']]) for row in data} if 'series' in fields else metrics
        if view == 'trend' and 'series' not in fields:
            keys = [fields.get('value')]
        fields['units'] = {k: units[k] for k in keys if _unit(units.get(k))}
    return fields


_HOST_PATH = re.compile(rf'^(?:{LOCAL_ROOT}|[A-Za-z]:[/\\]Users[/\\])', re.I)


def mask_paths(data):
    """Replace standalone local paths in the copy, not code, keys or free text."""
    count = 0
    aliases = {}

    def visit(value, depth):
        nonlocal count
        if depth > 32:
            raise ValueError('too_large')
        if isinstance(value, dict):
            return {k: visit(v, depth + 1) for k, v in value.items()}
        if isinstance(value, list):
            return [visit(v, depth + 1) for v in value]
        if isinstance(value, str) and _HOST_PATH.match(value):
            count += 1
            return aliases.setdefault(value, f'（已隐藏路径 {len(aliases) + 1}）')
        return value

    return visit(data, 0), count


def _check_sample(value):
    if isinstance(value, dict):
        for name, item in value.items():
            key = name.strip().replace(' ', '').replace('_', '').replace('-', '')
            if key == 'files' and type(item) is int and item >= 0:
                continue
            if name == '__proto__' or _RESERVED.fullmatch(key):
                raise ValueError('private_material')
            _check_sample(item)
    elif isinstance(value, list):
        for item in value:
            _check_sample(item)


def _guest_fields(doc):
    view, f = doc['view'], doc['fields']
    if not isinstance(f, dict):
        raise ValueError('share_fields')
    fields = {k: f[k] for k in _ROLES[view] if k in f}
    if f.get('simulated') is True:
        fields['simulated'] = True
    if view == 'relation':
        if not doc['data']['edges']:
            fields.pop('source', None)
            fields.pop('target', None)
        return fields
    # Do not forward free-form scope, source, or unrelated unit annotations.
    units = f.get('units') or f.get('unit')
    if isinstance(units, str):
        fields['unit'] = units
    elif isinstance(units, dict) and view != 'breakdown':
        keys = fields.get('metrics', [fields.get('value')])
        if 'series' in fields:
            keys = {str(row[fields['series']]) for row in doc['data']}
        fields['units'] = {k: units[k] for k in keys if isinstance(units.get(k), str)}
    return fields


def _interactive(doc, title):
    # Build a new document even for a complete share. The HTML frame consumes
    # only html/data; the trusted flag allows mounting, not owner capabilities.
    result = {'interactive': True, 'title': title, 'version': doc['version'], 'view': doc['view'],
              'fields': {}, 'data': doc['data'], 'operations': []}
    try:
        if doc['view'] == 'html':
            result.update(html=doc['html'], trusted=True)
        else:
            result.update(fields=_guest_fields(doc), sampledAt=doc.get('sampledAt'))
        validate_doc(dict(result, summary='分享快照', libs=doc.get('libs')))
    except ValueError as exc:
        if str(exc) == 'permission_required':
            raise ValueError('private_material') from None
        if str(exc) in ('too_large', 'dependency_missing'):
            raise
        raise ValueError('share_fields') from None
    except (KeyError, TypeError):
        raise ValueError('share_fields') from None
    _check_sample(result['data'])
    if 'html' in result:
        # Check the unescaped page too: JSON quoting can hide literal secrets.
        check_private({'html': result['html']})
    return result


def check_projection(doc, projection):
    # Bound the entire snapshot, including the page and its data.
    text = encode(projection)
    if len(text.encode()) > 1 << 20:
        raise ValueError('too_large')
    check_private({'doc': text})
    if projection.get('interactive') and _LOCAL.search(text):
        raise ValueError('private_material')
    if any(doc.get(k) and doc[k] in text for k in ('appId', 'displayId', 'snapshot')):
        raise ValueError('private_material')


def project(doc, config):
    title, chosen = config['title'], config['columns']
    if not isinstance(title, str) or not title.strip() or len(title) > 80 or not _safe(title):
        raise ValueError('share_title')
    if not isinstance(chosen, list) or not all(isinstance(k, str) for k in chosen):
        raise ValueError('share_fields')
    if config.get('interactive') is True:
        if chosen or config['table'] or config['total']:
            raise ValueError('share_fields')
        return _interactive(doc, title.strip())
    selected = set(chosen)
    if len(chosen) != len(selected) or selected - set(columns(doc)) or not selected:
        raise ValueError('share_fields')
    groups = {}
    for prefix, rows in _groups(doc).items():
        names = [key[len(prefix):] for key in chosen if key.startswith(prefix)]
        groups[prefix.rstrip('.')] = [{k: row.get(k) for k in names} for row in rows] if names else []
    data = groups.get('', groups) if selected else []
    # A hidden grouping key cannot be reconstructed from positions or timestamps.
    # Keep the rows separate and do not leak the excluded series names in units.
    f = doc.get('fields', {})
    trend = doc['view'] == 'trend' and {f.get('time'), f.get('value')} <= selected
    no_series = trend and 'series' in f and f['series'] not in selected
    table = not selected or config['table'] or no_series
    if table and (config['total'] or (selected and doc['view'] == 'relation')):
        raise ValueError('share_fields')
    if doc['view'] == 'html' and not table:
        raise ValueError('share_fields')
    # Legacy projections never include authored HTML, even when the underlying
    # app is interactive and every listed column has been selected.
    result = {'title': title.strip(), 'version': doc['version'], 'data': data,
              'view': 'table' if table else doc['view'], 'fields': {}, 'operations': []}
    if selected:
        result['sampledAt'] = doc.get('sampledAt')
        if doc.get('fields', {}).get('simulated') is True:
            result['fields']['simulated'] = True
    try:
        if table and trend:
            fields = result['fields']
            fields.update(time=f['time'], value=f['value'], timeZone=f.get('timeZone', 'Asia/Shanghai'))
            if no_series:
                fields['seriesOmitted'] = True
            elif 'series' in f:
                fields['series'] = f['series']
            units = f.get('units') or f.get('unit')
            if isinstance(units, dict):
                keys = [str(row[f['series']]) if 'series' in f else f['value'] for row in doc['data']]
                allowed = {k: units[k] for k in set(keys) if _unit(units.get(k))}
                values = [allowed.get(k) for k in keys]
                if len(set(values)) > 1:
                    result['rowUnits'] = values
                else:
                    units = values[0]
            if _unit(units):
                fields['unit'] = units
        elif not table:
            result['fields'].update(_mapping(doc, selected, data, config['total']))
        # Reuse the native renderer's validation contract (a table has no script).
        validation = dict(result, summary='分享快照')
        if table:
            validation.update(view='html', html='<table></table>')
        validate_doc(validation)
        check_private({'projection': encode(result)})
    except (ValueError, KeyError, TypeError):
        raise ValueError('share_fields') from None
    return result
