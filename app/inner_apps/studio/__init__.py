"""Synchronous Apps development and portable package API. No action dispatch here."""
from __future__ import annotations

import hashlib
import json
import re
from html import escape
from pathlib import Path
from uuid import uuid4

from ..present import _source, validate_doc
from ..store import digest, encode
from .files import (
    CASES,
    DATA,
    ENTRY,
    MANIFEST,
    SAMPLE,
    decode,
    pack,
    read_tree,
    unpack,
    workspace_dir,
    write_tree,
)
from .manifest import BUILTINS, PYTHON, Problem, changes, manifest_for, validate
from .page import offline, portable_page, render

_SDK = {
    'version': 1, 'entry': 'Self-contained HTML with inline JS/CSS; no remote or preinstalled libraries.',
    'page': ['ob.data', 'ob.calc(inputIds,render)', 'ob.state.get()/set(value)', 'ob.select({label,indices,values})',
             'ob.ask({text,mode})', 'ob.call(name,args)', 'ob.watch(runId,after,fn)', 'ob.onContext(fn)'],
    'results': 'await ob.call(name,args): built-ins return {result}; Python returns {runId,state,seq,result,...}. '
               'For pending runs use ob.watch(runId,seq,fn); check effectUnknown before retrying. '
               'ob.state.get() is local. await ob.state.set(obj) is true only for a confirmed save after startup (JSON up to 65536 characters).',
    'files': {MANIFEST: 'format:1; resources:{slot:{kind}}, actions:[{name,title,handler,input,output,requires:[{slot,ability}],mode,effect}]. input/output are JSON schemas.',
              DATA: 'Optional local replacement snapshot; omitted = keep original. Never packaged.',
              SAMPLE: 'Optional public demo ob.data for check and package, NOT private data.',
              CASES: 'Public mocks: {operation:{args:{},result:...}}. Default args {}; provide required inputs.'},
    'builtins': {name: {'kind': kind, 'ability': ability} for name, (kind, ability) in BUILTINS.items()},
    'python': PYTHON + ' → def run(args, ctx); stdlib, backend/*.py, ctx.bindings, ctx.progress, ctx.step; no execution in check.',
    'modes': ['call', 'task', 'resident'], 'slots': ['server', 'secret', 'document', 'memory'],
}


def _version(value):
    if type(value) is not int or not 1 <= value < 2**53:
        raise ValueError('invalid_version')
    return value


def _program(doc, *, portable=False):
    manifest = manifest_for(doc)
    files = {k: v for k, v in doc.get('files', {}).items()
             if k in (SAMPLE, CASES) or (k.startswith('backend/') and k.endswith('.py'))}
    files[MANIFEST] = json.dumps(manifest, ensure_ascii=False, indent=2)
    if manifest['entry'] not in (ENTRY, 'index.html'):
        raise ValueError('invalid_entry')
    files[manifest['entry']] = portable_page(doc) if portable else _source(doc)
    return files


def _chart_fixture(doc):
    f = doc['fields']
    if doc['view'] == 'relation':
        return {'nodes': [{f.get('id', 'id'): 'a', f.get('label', 'label'): 'A'}], 'edges': []}
    if doc['view'] == 'trend':
        row = {f['time']: '2020-01-01T00:00:00Z', f['value']: 1}
        for key in ('id', 'series'):
            if key in f:
                row[f[key]] = 'A'
        return [row]
    row = {column: '示例' for column in f.get('columns', [])}
    row[f['label']] = 'A'
    if 'id' in f:
        row[f['id']] = 'a'
    if 'parent' in f:
        row[f['parent']] = None
    if 'previous' in f:
        row[f['previous']] = 1
    for metric in f['metrics'] if doc['view'] == 'compare' else [f['value']]:
        row[metric] = 1
    return [row]


def _candidate(files, base, summary):
    doc, cases = validate(files)
    source, sample = doc['html'], doc['data']
    if base and base['view'] != 'html':
        if SAMPLE not in files:
            sample = _chart_fixture(base)
        if source == _source(base):
            doc.update(view=base['view'], html='')
            validate_doc(doc | {'fields': base['fields'], 'data': sample})
    if base:
        doc.update(data=base['data'], fields=base['fields'])
    if DATA in files:
        doc['data'] = decode(files[DATA])
    if SAMPLE in files and not base and DATA not in files:
        doc['fields']['simulated'] = True
    doc['summary'] = summary
    validate_doc(doc)
    return doc, source, sample, cases


class Studio:
    def __init__(self, root: Path, workspace: Path, store):
        self.root = Path(root).resolve() / 'studio'
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.workspace = Path(workspace).resolve()
        self.store = store

    def _record(self, prefix, value):
        key = prefix + uuid4().hex
        with (self.root / key).open('x', encoding='utf-8') as record:
            record.write(encode(value))
        return key

    def _read(self, key, prefix):
        if not isinstance(key, str) or not re.fullmatch(prefix + '[0-9a-f]{32}', key):
            raise ValueError('invalid_' + prefix[:-1])
        try:
            return decode((self.root / key).read_text(encoding='utf-8'))
        except OSError:
            raise ValueError('invalid_' + prefix[:-1]) from None

    def _base(self, params):
        if 'appId' not in params and 'base' not in params:
            return {}
        if 'appId' not in params or 'base' not in params:
            raise ValueError('base_required')
        doc = self.store.get(params['appId'])
        if _version(params['base']) != doc['latest']:
            raise ValueError('version_conflict')
        return doc

    def draft(self, params):
        title = params.get('title')
        if not isinstance(title, str) or not title.strip() or len(title) > 160:
            raise ValueError('invalid_arguments')
        base = self._base(params)
        initial = base or {'view': 'html', 'html': '<p>' + escape(title) + '</p>'}
        files = _program(initial | {'title': title})
        # Only the worktree is editable. Its parent app and base live outside it.
        draft_id = self._record('draft_', {k: params[k] for k in ('appId', 'base') if k in params})
        work = workspace_dir(self.workspace, 'inner-app-drafts') / draft_id
        write_tree(work, files)
        return {'draftId': draft_id, 'workdir': str(work), 'files': sorted(files), 'sdk': _SDK,
                'resources': base.get('manifest', {}).get('resources', {})}

    def _load(self, key):
        base = self._base(self._read(key, 'draft_'))
        files = read_tree(self.workspace / 'inner-app-drafts' / key)
        return base, files

    def check(self, params):
        key = params.get('draftId')
        report = {'passed': False, 'checkId': None, 'diagnostics': [], 'capabilityDiff': {},
                  'browser': {'status': 'not_run'}, 'businessExecuted': False}
        try:
            base, files = self._load(key)
            doc, source, sample, cases = _candidate(files, base, '预览')
            manifest = doc['manifest']
            report['capabilityDiff'] = changes(base.get('manifest', {}), manifest)
            if base and not base['trusted']:
                browser = {'status': 'untrusted'}
            else:
                browser = render(source, sample, cases, manifest['actions'])
            report['browser'] = browser
            if browser['status'] == 'failed':
                raise Problem(browser['code'], manifest['entry'])
            if browser['status'] != 'passed':
                report['diagnostics'].append({'level': 'warning', 'code': 'browser_' + browser['status']})
            # Bind to bytes including optional files, never a mutable directory pointer.
            receipt = self._record('check_', {'draftId': key, 'digest': digest(files),
                                              'trusted': base.get('trusted', True)})
            report.update(checkId=receipt, passed=True)
        except ValueError as exc:
            code = str(exc) if str(exc).isascii() and str(exc).isidentifier() else 'invalid_files'
            report['diagnostics'].append({'level': 'error', 'code': code, 'field': getattr(exc, 'field', '')})
        return report

    def commit(self, params):
        receipt = self._read(params.get('checkId'), 'check_')
        key = params.get('draftId')
        if receipt['draftId'] != key:
            raise ValueError('invalid_check')
        base, files = self._load(key)
        if receipt['digest'] != digest(files):
            raise ValueError('draft_changed')
        if receipt['trusted'] != base.get('trusted', True):
            raise ValueError('permission_changed')
        doc, *_ = _candidate(files, base, params.get('summary'))
        saved = self.store.save(doc, app_id=base.get('appId'), base=base.get('version'), request_id='studio:' + key)
        return {'doc': saved}

    def export(self, params):
        kind = params.get('format')
        doc = self.store.get(params.get('appId'), _version(params.get('version')))
        validate_doc(doc)
        if kind == 'html':
            blob = offline(doc)
        elif kind == 'obapp':
            # Explicit program projection. Never archive a runtime or draft tree.
            blob = pack(_program(doc, portable=True))
            validate(unpack(blob))
        else:
            raise ValueError('unsupported')
        folder = workspace_dir(self.workspace, 'artifacts')
        path = folder / f'inner-app-{uuid4().hex}.{kind}'
        with path.open('xb') as target:
            target.write(blob)
        return {'path': str(path), 'reference': 'workspace/artifacts/' + path.name}

    def inspect_package(self, blob: bytes):
        files = unpack(blob)
        doc, _ = validate(files)
        m = doc['manifest']
        warnings, actions, missing = [], [], []
        for item in m['actions']:
            action = {k: item[k] for k in ('name', 'title', 'handler', 'requires', 'mode', 'effect', 'network') if k in item}
            actions.append(action)
            if item.get('requires'):
                missing.append({'operation': item['name'], 'code': 'binding_missing',
                                'slots': [x['slot'] for x in item['requires']]})
        if m['resources']:
            slots = '、'.join(f"{key} ({spec['kind']})" for key, spec in m['resources'].items())
            warnings.append('需在本机重新绑定资源：' + slots)
        if any(item['handler'] == PYTHON for item in actions):
            warnings.append('含 Python 后台，导入时不会执行。运行需要可用的独立执行器。')
        for item in actions:
            if item.get('network'):
                warnings.append(item['name'] + ' 声明的网络去向：' + '、'.join(item['network']))
        if SAMPLE in files:
            warnings.append('包中仅提供示例数据，不代表本机实际结果。')
        return {'title': doc['title'], 'summary': doc['summary'], 'format': m['format'],
                'sdkVersion': m.get('sdkVersion', 1), 'dataVersion': m.get('dataVersion', 1),
                'actions': actions, 'resources': m['resources'], 'warnings': warnings, 'missing': missing,
                'files': sorted(files), 'hasSample': SAMPLE in files, 'trusted': False,
                'packageId': hashlib.sha256(blob).hexdigest()}

    def install(self, blob: bytes, params: dict):
        if not isinstance(params, dict) or params.keys() - {'appId', 'base', 'update', 'packageId'}:
            raise ValueError('invalid_request')
        files = unpack(blob)
        if 'packageId' in params and params['packageId'] != hashlib.sha256(blob).hexdigest():
            raise ValueError('package_changed')
        update = params.get('update', False)
        if type(update) is not bool or update != ('appId' in params and 'base' in params):
            raise ValueError('update_required')
        base = self._base(params)
        doc, _ = validate(files)
        saved = self.store.save(doc, source='import', app_id=base.get('appId'), base=base.get('version'))
        if base:
            # Do not reuse even same-shaped resource grants on package replacement.
            saved = self.store.mark(saved['appId'], trusted=False)
        return {'doc': saved}
