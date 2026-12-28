"""The manifest describes code and resource *types*, not local grants or bindings."""
from __future__ import annotations

import re
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path

from jsonschema import Draft202012Validator, SchemaError

from ..execution.process import budget
from ..present import validate_doc
from ..store import encode
from .files import CASES, DATA, ENTRY, MANIFEST, SAMPLE, decode

PYTHON = 'python:backend/main.py:run'
BUILTINS = {
    'ob:storage.capacity': ('server', 'storage.capacity.read'),
    'ob:storage.usage': ('server', 'storage.usage.read'),
    'ob:document.read': ('document', 'document.read'),
    'ob:memory.read': ('memory', 'memory.read'),
}
_NAME = re.compile(r'[A-Za-z][A-Za-z0-9_.-]{0,63}')
_MANIFEST = {'format', 'sdkVersion', 'dataVersion', 'title', 'entry', 'resources', 'actions', 'libs', 'description'}
_ACTION = {'name', 'title', 'description', 'handler', 'input', 'output', 'requires', 'effect', 'mode',
           'runtime', 'dependencies', 'network', 'limits', 'checkpoint', 'resume'}
_INPUT = {'type': 'object', 'additionalProperties': False}
LOCAL_ROOT = r'/(?:root|home|Users|opt/[\w.-]+-space)/'
_PRIVATE = re.compile(
    r'''(?ix)\b(?:token|access[_-]?token|api[_-]?key|secret|password|private[_-]?key|cookie|authorization|passwd)\b['"]?\s*[:=]\s*['"`][^'"`\n]+['"`]'''
    r'''|\bBearer\s+[\w.+/=-]{6,}|-----BEGIN\s+[\w ]*PRIVATE\s+KEY|\b(?:sk-[\w-]{16,}|gh[pousr]_[\w-]{16,}|AKIA[A-Z0-9]{16})\b'''
    r'''|\b(?:api[_-]?key|password|passwd|access[_-]?token|token|secret)=[a-z0-9_+/=-]{8,}|https?://[^:/@\s]+:[^/@\s]+@'''
    r'''|openbear://|@secret/|\b(?:app|run|sel|s|d)_[a-f0-9]{32}\b|''' + LOCAL_ROOT)


class Problem(ValueError):
    def __init__(self, code, field=MANIFEST):
        super().__init__(code)
        self.field = field


def _name(value):
    return isinstance(value, str) and _NAME.fullmatch(value) and value not in ('prototype', 'constructor')


def _text(value, limit):
    return isinstance(value, str) and 0 < len(value.strip()) <= len(value) <= limit


def _schema(schema, value, code):
    if not isinstance(schema, dict):
        raise Problem('invalid_schema')
    text = encode(schema)
    forbidden = ('"$ref"', '"$dynamicRef"', '"$recursiveRef"', '"$schema"', '"pattern"', '"patternProperties"')
    if len(text.encode()) > 16384 or any(word in text for word in forbidden):
        raise Problem('invalid_schema')
    try:
        Draft202012Validator.check_schema(schema)
        if code and not Draft202012Validator(schema).is_valid(value):
            raise Problem(code, CASES)
    except (SchemaError, RecursionError, TypeError, ArithmeticError):
        raise Problem('invalid_schema') from None


def validate_args(action, args):
    if not isinstance(args, dict) or len(encode(args)) > 131072 or (args and action['handler'] in BUILTINS):
        raise Problem('invalid_input', CASES)
    _schema(action.get('input', _INPUT), args, 'invalid_input')


def _action(item, slots, case):
    if not isinstance(item, dict) or item.keys() - _ACTION or not _name(item.get('name')):
        raise Problem('invalid_action')
    if not _text(item.get('title', item['name']), 160) or not _text(item.get('description', '-'), 1000):
        raise Problem('invalid_action')
    handler, mode, effect = item.get('handler'), item.get('mode', 'call'), item.get('effect', 'read')
    req = item.get('requires', [])
    if not isinstance(req, list) or len(req) > 32:
        raise Problem('invalid_resource')
    required = set()
    for entry in req:
        if (not isinstance(entry, dict) or entry.keys() != {'slot', 'ability'} or not _name(entry['slot'])
                or entry['slot'] not in slots or not _name(entry['ability']) or entry['slot'] in required):
            raise Problem('invalid_resource')
        required.add(entry['slot'])
    if handler == PYTHON:
        if mode not in ('call', 'task', 'service', 'resident') or (mode in ('service', 'resident') and req):
            raise Problem('unsupported_mode')
        if effect not in ('compute', 'none', 'pure', 'read', 'write', 'external', 'unknown', 'delete'):
            raise Problem('invalid_action')
        if item.get('dependencies') or item.get('runtime', 'python') not in ('python', 'python3'):
            raise Problem('dependency_missing')
        if not isinstance(item.get('network', []), list) or any(not _text(x, 256) for x in item.get('network', [])):
            raise Problem('invalid_action')
        if type(item.get('checkpoint', False)) is not bool or item.get('resume', 'checkpoint') != 'checkpoint':
            raise Problem('invalid_action')
        limits = budget(item, False)
        if item.get('limits', {}).keys() - limits.keys():
            raise Problem('invalid_limits')
    elif isinstance(handler, str) and handler in BUILTINS:
        kind, ability = BUILTINS[handler]
        if (mode != 'call' or effect != 'read' or len(req) != 1 or slots[req[0]['slot']]['kind'] != kind
                or req[0]['ability'] != ability or item.keys() & {'runtime', 'dependencies', 'network', 'limits', 'checkpoint', 'resume'}):
            raise Problem('invalid_resource')
    else:
        raise Problem('invalid_handler')
    if not isinstance(case, dict) or case.keys() - {'args', 'result'}:
        raise Problem('invalid_sample', CASES)
    validate_args(item, case.get('args', {}))
    result = case.get('result')
    if handler in BUILTINS and 'result' not in case:
        result = {'content': '示例'} if handler in ('ob:document.read', 'ob:memory.read') else {'totalBytes': 100, 'usedBytes': 40}
        case['result'] = result
    _schema(item.get('output', {}), result, 'invalid_output' if 'result' in case else '')


class _Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.content = False

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        src = attrs.get('src') or ''
        if ((tag == 'script' and 'src' in attrs) or (tag == 'link' and attrs.get('rel') == 'stylesheet')
                or (tag in ('video', 'audio', 'img', 'source', 'iframe') and src and not src.startswith('data:'))):
            raise Problem('dependency_missing', ENTRY)
        if tag in ('script', 'input', 'select', 'textarea', 'img', 'svg', 'canvas', 'video', 'audio', 'button'):
            self.content = True

    def handle_data(self, data):
        if data.strip() and not self.cdata_elem:
            self.content = True


def _check_source(page, backend):
    parser = _Page()
    try:
        parser.feed(page)
        parser.close()
    except (AssertionError, RecursionError):
        raise Problem('invalid_html', ENTRY) from None
    if not parser.content or parser.cdata_elem:
        raise Problem('invalid_html', ENTRY)
    if not backend:
        return
    source = encode(backend).encode()
    if len(source) > 2 << 20:
        raise Problem('too_large', 'backend')
    try:
        status = subprocess.run([sys.executable, '-IBS', str(Path(__file__).with_name('_syntax.py'))],
                                input=source, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=4, check=True).stdout.strip()
    except (subprocess.SubprocessError, OSError):
        raise Problem('invalid_python', 'backend') from None
    if status != b'ok':
        raise Problem(status.decode('ascii'), 'backend/main.py')


def manifest_for(doc):
    return {'format': 1, 'entry': ENTRY, 'actions': [], 'resources': {}, **doc.get('manifest', {}),
            'title': doc['title'], 'libs': doc.get('libs', [])}


def check_private(files):
    for name, text in files.items():
        if _PRIVATE.search(text):
            raise Problem('private_material', name)


def validate(files):
    if MANIFEST not in files:
        raise Problem('invalid_manifest')
    m = decode(files[MANIFEST])
    if not isinstance(m, dict) or m.keys() - _MANIFEST:
        raise Problem('invalid_manifest')
    for key in ('format', 'sdkVersion', 'dataVersion'):
        value = m.get(key, None if key == 'format' else 1)
        if type(value) is not int or value != 1:
            raise Problem('incompatible_version', key)
    if not _text(m.get('title'), 160) or not _text(m.get('description', '-'), 1000):
        raise Problem('invalid_manifest')
    entry = m.get('entry')
    if entry not in (ENTRY, 'index.html') or entry not in files or {ENTRY, 'index.html'} <= files.keys():
        raise Problem('invalid_entry')
    slots, actions = m.setdefault('resources', {}), m.setdefault('actions', [])
    if not isinstance(slots, dict) or len(slots) > 32 or not isinstance(actions, list) or len(actions) > 32:
        raise Problem('invalid_manifest')
    for key, spec in slots.items():
        if (not _name(key) or not isinstance(spec, dict) or spec.keys() - {'kind', 'title', 'description'}
                or spec.get('kind') not in ('server', 'secret', 'document', 'memory')
                or not _text(spec.get('title', key), 160) or not _text(spec.get('description', '-'), 1000)):
            raise Problem('invalid_resource')
    cases = decode(files.get(CASES, '{}'))
    if not isinstance(cases, dict):
        raise Problem('invalid_sample', CASES)
    names = set()
    for item in actions:
        if not isinstance(item, dict) or not _name(item.get('name')) or item['name'] in names:
            raise Problem('invalid_action')
        names.add(item['name'])
        _action(item, slots, cases.setdefault(item['name'], {}))
    if cases.keys() - names:
        raise Problem('invalid_sample', CASES)
    page = files[entry]
    backend = {k: v for k, v in files.items() if k.startswith('backend/')}
    if bool(backend) != any(a['handler'] == PYTHON for a in actions):
        raise Problem('invalid_handler')
    _check_source(page, backend)
    source = {k: v for k, v in files.items() if k not in (DATA, MANIFEST)}
    check_private(source | {MANIFEST: encode(m), CASES: encode(cases)})
    summary = '示例数据 · 未连接本机资源' if SAMPLE in files else '程序副本 · 不含原应用的实际数据与授权'
    doc = {'title': m['title'], 'manifest': m, 'files': source, 'view': 'html', 'html': page,
           'libs': m.get('libs', []), 'fields': {}, 'summary': summary, 'data': decode(files.get(SAMPLE, '{}'))}
    validate_doc(doc)
    return doc, cases


def changes(before, after):
    def index(manifest):
        actions = {'action:' + item['name']: item for item in manifest.get('actions', [])}
        return actions | {'slot:' + k: v for k, v in manifest.get('resources', {}).items()}

    old, new = index(before), index(after)
    return {'added': sorted(new.keys() - old.keys()), 'removed': sorted(old.keys() - new.keys()),
            'changed': sorted(k for k in old.keys() & new.keys() if old[k] != new[k])}
