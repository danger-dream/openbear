"""Canonical chart mappings shared by Present and saved message tables."""
from __future__ import annotations

import math
import re
from datetime import date, datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_ROWS = 10000


class Problem(ValueError):
    def __init__(self, code, field='', hint='', **details):
        super().__init__(code)
        self.field, self.hint, self.details = field, hint, details


def _key(value, field='data.links'):
    if (isinstance(value, str) and value.strip()) or (type(value) is int and abs(value) < 2**53):
        return value
    raise Problem('invalid_fields', field, '标识或名称必须是非空文本或安全整数。')


def _numeric(value):
    return (type(value) is float and math.isfinite(value)) or (type(value) is int and abs(value) < 2**53)


def _expand_links(sample):
    links = sample['links']
    if not isinstance(links, dict) or not links or not all(isinstance(v, list) for v in links.values()):
        raise Problem('invalid_fields', 'data.links', 'links 的每一项都应是下游节点名数组。')
    if len(links) > _ROWS or sum(map(len, links.values())) > _ROWS:
        raise Problem('too_large', 'data')
    names, edges = {}, []
    for source, targets in links.items():
        names[_key(source)] = None
        for target in targets:
            if not isinstance(target, str):
                raise Problem('invalid_fields', 'data.links', '下游节点名必须是非空文本。')
            names[_key(target)] = None
            edges.append({'source': source, 'target': target})
    return {'nodes': [{'id': name, 'label': name} for name in names], 'edges': edges}


# Never infer host metadata, credentials or executable material as table cells.
_INTERNAL = re.compile(r'(?:__proto__|constructor|prototype|html|files|script|code|manifest|bindings?|resources|'
                       r'permissions?|grants?|trusted|auth|identity|owner(?:Id)?|userId|appId|displayId|snapshot|'
                       r'conversationUuid|session(?:Id|Uuid)?|turnUuid|requestId|toolCallId|command|actions?|'
                       r'password|passwd|token|(?:api|private)[_-]?key|authorization|cookie|secret|'
                       r'(?:access|refresh)[_-]?token|credentials?|密码|密钥|凭证)', re.I)


def _records(rows):
    if not isinstance(rows, list) or not rows or not all(isinstance(r, dict) for r in rows):
        raise Problem('missing_data', 'data', '请传非空对象数组，每行一个对象。')
    if len(rows) > _ROWS:
        raise Problem('too_large', 'data')
    return dict.fromkeys(key for row in rows for key in row)


def _column(name, available, field):
    if not isinstance(name, str) or not name.strip() or len(name) > 160 or name not in available:
        names = [k[:64] for k in available if isinstance(k, str) and not _INTERNAL.fullmatch(k)][:24]
        raise Problem('invalid_fields', field, '请映射到实际存在的列名（最多 160 字）。', available=names)
    return name


def _columns(names, available, field, limit):
    if not isinstance(names, list) or len(names) > limit:
        raise Problem('invalid_fields', field, f'请传不超过 {limit} 个列名的数组。')
    for name in names:
        _column(name, available, field)
    if len(set(names)) != len(names):
        raise Problem('invalid_fields', field, '列名不能重复。')


def _relation(data, f):
    if not isinstance(data, dict) or not isinstance(data.get('edges'), list):
        raise Problem('missing_data', 'data', 'relation 需要 links，或 nodes 和 edges 数组。')
    nodes, edges = data.get('nodes'), data['edges']
    available = _records(nodes)
    identity = _column(f.get('id', 'id'), available, 'fields.id')
    label = _column(f.get('label', 'label'), available, 'fields.label')
    ids = {_key(n.get(identity), 'fields.id') for n in nodes}
    if len(ids) != len(nodes):
        raise Problem('invalid_fields', 'fields.id', '节点标识重复。')
    for node in nodes:
        _key(node.get(label), 'fields.label')
    if edges:
        available = _records(edges)
        for role in ('source', 'target'):
            field = 'fields.' + role
            name = _column(f.get(role, role), available, field)
            if any(_key(e.get(name), field) not in ids for e in edges):
                raise Problem('invalid_fields', field, '边必须指向已有节点。')


def _check_time(text):
    # A day is not an instant at midnight UTC. Never guess an instant's
    # offset from the requested display zone or the host's local time.
    if isinstance(text, str):
        try:
            if re.fullmatch(r'\d{4}-\d{2}-\d{2}', text):
                date.fromisoformat(text)
                return
            if re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?[0-5]\d)', text, re.ASCII):
                datetime.fromisoformat(text)
                return
        except ValueError:
            pass
    raise Problem('invalid_fields', 'fields.time', '用 YYYY-MM-DD 或带时区的 ISO 时刻，如 2026-01-01T09:00:00+08:00。')


def _trend(rows, f, available):
    time = _column(f.get('time'), available, 'fields.time')
    for row in rows:
        _check_time(row.get(time))
    if any((len(row[time]) == 10) != (len(rows[0][time]) == 10) for row in rows):
        raise Problem('invalid_fields', 'fields.time', '请勿混用日粒度日期和精确时刻。')
    if 'series' in f:
        series = _column(f['series'], available, 'fields.series')
        for row in rows:
            _key(row.get(series), 'fields.series')
    zone = f.get('timeZone', 'Asia/Shanghai')
    try:
        if not isinstance(zone, str) or not re.fullmatch(r'[A-Za-z0-9_+/-]{1,96}', zone):
            raise ValueError
        ZoneInfo(zone)
    except (ValueError, ZoneInfoNotFoundError, OSError):
        raise Problem('invalid_fields', 'fields.timeZone', '请传 IANA 时区名，例如 Asia/Shanghai。') from None


def _breakdown(rows, f, available):
    if 'total' in f and (not _numeric(f['total']) or f['total'] < 0):
        raise Problem('invalid_fields', 'fields.total', '总量必须是非负数。')
    if 'previous' in f:
        key = _column(f['previous'], available, 'fields.previous')
        if any(row.get(key) is not None and not _numeric(row[key]) for row in rows):
            raise Problem('invalid_fields', 'fields.previous', '对照值请传数值或 null。')
    if 'parent' not in f:
        return
    if 'id' not in f:
        raise Problem('invalid_fields', 'fields.id', '层级数据需要唯一 id 和 parent 映射。')
    parent = _column(f['parent'], available, 'fields.parent')
    tree = {r[f['id']]: _key(r[parent], 'fields.parent') if r.get(parent) not in ('', None) else None
            for r in rows}
    seen = set()
    for node in tree:
        path = set()
        while node is not None and node not in seen:
            if node in path or node not in tree:
                raise Problem('invalid_fields', 'fields.parent', '父节点缺失或成环。')
            path.add(node)
            node = tree[node]
        seen.update(path)


def _compare(view, rows, f, available):
    metrics = f.get('metrics', [])
    _columns(metrics, available, 'fields.metrics', 64)
    columns = f.get('columns')
    if 'columns' in f:
        _columns(columns, available, 'fields.columns', 66)
    # Preserve numeric comparisons. A textual metric changes the renderer,
    # not the set of columns requested for display.
    if view == 'compare' and columns is None and metrics:
        if 'label' not in f:
            f['label'] = 'label' if 'label' in available else next(
                (k for k in available if k not in metrics and not _INTERNAL.fullmatch(k)), 'label')
        if all(r.get(name) is None or _numeric(r[name]) for r in rows for name in metrics):
            return rows
        _column(f['label'], available, 'fields.label')
        requested = {f['label'], *metrics}
        columns = [k for k in available if k in requested]
    if columns is None:
        columns = [k for k in available if isinstance(k, str) and not _INTERNAL.fullmatch(k)]
    _columns(columns, available, 'fields.columns', 66)
    if not columns or any(_INTERNAL.fullmatch(c) for c in columns):
        raise Problem('invalid_fields', 'fields.columns', '请只声明普通展示列，不含代码、凭证或宿主信息。')
    label = f.setdefault('label', columns[0])
    _column(label, columns, 'fields.label')
    if any(c not in columns for c in metrics):
        raise Problem('invalid_fields', 'fields.metrics', '指标需包含在展示列中。')
    # A separately mapped key can stabilize selection in the renderer. It is
    # never added to visible columns or to the selection by implication.
    keep = set(columns)
    if 'id' in f:
        key = _column(f['id'], available, 'fields.id')
        if _INTERNAL.fullmatch(key):
            raise Problem('invalid_fields', 'fields.id')
        keep.add(key)
    f['columns'] = columns
    f['metrics'] = [c for c in columns if c != label and c != f.get('id')
                    and any(r.get(c) is not None for r in rows)
                    and all(r.get(c) is None or _numeric(r[c]) for r in rows)][:64]
    return [{k: v for k, v in row.items() if k in keep} for row in rows]


def validate_mapping(view, data, f):
    """Validate an existing projection, never infer columns on import or share."""
    if view == 'relation':
        return _relation(data, f)
    available = _records(data)
    table = view == 'compare' and 'columns' in f
    if 'id' in f:
        key = _column(f['id'], available, 'fields.id')
        ids = {_key(row.get(key), 'fields.id') for row in data}
        if view != 'trend' and len(ids) != len(data):
            raise Problem('invalid_fields', 'fields.id', '标识重复。')
    if view == 'trend':
        _trend(data, f, available)
    else:
        label = _column(f.get('label'), available, 'fields.label')
        for row in data:
            value = row.get(label)
            if not (table and (isinstance(value, bool) or _numeric(value))):
                _key(value, 'fields.label')
    if table:
        columns = f['columns']
        _columns(columns, available, 'fields.columns', 66)
        if label not in columns or any(_INTERNAL.fullmatch(c) for c in columns):
            raise Problem('invalid_fields', 'fields.columns', '展示列必须包含标题列，不含代码、凭证或宿主信息。')
        for row in data:
            for key in columns:
                value = row.get(key)
                if value is not None and not (isinstance(value, (str, bool)) or _numeric(value)):
                    raise Problem('invalid_fields', 'fields.columns', '表格单元格仅支持文本、数值、布尔值或 null。')
    if view == 'compare':
        field, metrics = 'fields.metrics', f.get('metrics')
        _columns(metrics, columns if table else available, field, 64)
        if not table and not metrics:
            raise Problem('invalid_fields', field)
    else:
        field, metrics = 'fields.value', [_column(f.get('value'), available, 'fields.value')]
    for key in metrics:
        for row in data:
            value = row.get(key)
            if value is not None and (not _numeric(value) or (view == 'breakdown' and value < 0)):
                raise Problem('invalid_fields', field, '指标请传数值或 null；构成不能为负。')
        if all(r.get(key) is None for r in data):
            raise Problem('missing_data', field, '指定指标没有任何有效样本。')
    if view == 'breakdown':
        _breakdown(data, f, available)


def normalize_view(view, data, fields):
    """Return a validated canonical view without changing caller-owned rows or fields."""
    if not isinstance(fields, dict):
        raise Problem('invalid_fields', 'fields')
    f = dict(fields)
    if view == 'html':
        return view, data, f
    if view == 'relation':
        if isinstance(data, dict) and data.keys() == {'links'}:
            data = _expand_links(data)
        validate_mapping(view, data, f)
        return view, data, f
    available = _records(data)
    if view in ('compare', 'table'):
        data = _compare(view, data, f, available)
        view = 'compare'
        sparse = f.get('columns', f['metrics'])
    elif view in ('trend', 'breakdown'):
        f.setdefault('value', 'value')
        sparse = [f['value']]
        if view == 'trend':
            f.setdefault('time', 'time')
            f.setdefault('timeZone', 'Asia/Shanghai')
            if 'series' in available:
                f.setdefault('series', 'series')
        else:
            f.setdefault('label', 'label')
            # Parent and child amounts are not additive. Standard relation
            # columns have the same meaning with or without an explicit map.
            for role in ('parent', 'previous'):
                if role in available:
                    f.setdefault(role, role)
            if 'parent' in f and 'id' in available:
                f.setdefault('id', 'id')
            for attr in ('unit', 'total'):
                if attr in f or attr not in available or attr in (f['label'], f['value']):
                    continue
                hints = [row[attr] for row in data if row.get(attr) is not None]
                if hints and all(v == hints[0] for v in hints):
                    if attr == 'total' and _numeric(hints[0]) or attr == 'unit' and isinstance(hints[0], str):
                        f[attr] = hints[0]
                elif attr == 'unit' and hints:
                    raise Problem('invalid_fields', 'fields.unit', '请先统一构成的单位。')
            if 'previous' in f:
                sparse.append(f['previous'])
    else:
        raise Problem('unsupported', 'view')
    validate_mapping(view, data, f)
    # Append only missing cells, preserving order, explicit nulls, zeros and
    # the encoding of already complete references. Never fill identity roles.
    # Bound the expansion before materializing a sparse, wide table. The
    # complete projection (including the input) is size-checked in validate_doc.
    costs = {k: len(k.encode()) + 7 for k in sparse}
    if sum(cost for row in data for k, cost in costs.items() if k not in row) > 2 << 20:
        raise Problem('too_large', 'data')
    data = [row | {k: None for k in sparse if k not in row} for row in data]
    return view, data, f
