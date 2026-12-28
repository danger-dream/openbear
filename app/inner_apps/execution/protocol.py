"""Wire data and validation shared by both execution modes."""
from __future__ import annotations

import hashlib
import re
import uuid

from .process import budget, encode, now

ACTIVE = {'queued', 'running', 'cancelling', 'verifying'}
MAX_REQUEST = 3 << 20
LEASE_SECONDS = 20
PATH = re.compile(r'backend/(?:[A-Za-z_]\w*/)*[A-Za-z_]\w*\.py', re.ASCII)


def digest(value):
    return hashlib.sha256(encode(value)).hexdigest()


def check_scope(scope, *, prefix=False):
    if scope == 'owner' or (isinstance(scope, str) and re.fullmatch(r'model:[^:\s]{1,128}', scope)) or (prefix and scope == 'model:'):
        return
    if not isinstance(scope, str) or not re.fullmatch(r'guest:[^:\s]{1,128}:[^:\s]{1,128}', scope):
        if prefix and isinstance(scope, str) and re.fullmatch(r'guest:[^:\s]{1,128}:', scope):
            return
        raise ValueError('invalid_scope')


def matches(record, app_id, scope):
    return record['appId'] == app_id and (record['_scope'].startswith(scope) if scope.endswith(':')
                                          else record['_scope'] == scope)


def make_job(doc, action, args, scope, request_id, bindings, restricted):
    check_scope(scope)
    if not isinstance(action, dict) or not isinstance(bindings, dict):
        raise ValueError('invalid_action')
    app, version, name = doc.get('appId'), doc.get('version'), action.get('name')
    if not all(isinstance(v, str) and 0 < len(v) <= 256 for v in (app, name, request_id)):
        raise ValueError('invalid_request')
    if type(version) is not int or version < 1:
        raise ValueError('invalid_version')
    restricted = bool(restricted or scope.startswith('guest:') or doc.get('trusted') is False or
                      (doc.get('source') == 'import' and doc.get('trusted') is not True))
    if restricted and (bindings or action.get('requires') or action.get('network')):
        raise ValueError('isolation_unsupported')
    handler, files = action.get('handler'), doc.get('files')
    if not isinstance(handler, str) or not isinstance(files, dict):
        raise ValueError('invalid_handler')
    parts = handler.split(':')
    if len(parts) != 3 or parts[0] != 'python' or parts[1] not in files or not parts[2].isidentifier():
        raise ValueError('invalid_handler')
    code = {k: v for k, v in files.items() if isinstance(k, str) and k.startswith('backend/') and k.endswith('.py')}
    if parts[1] not in code or len(code) > 128 or any(
            not PATH.fullmatch(k) or len(k) > 240 or not isinstance(v, str) for k, v in code.items()):
        raise ValueError('invalid_handler')
    if action.get('dependencies') or action.get('runtime', 'python') not in ('python', 'python3'):
        raise ValueError('dependency_missing')
    mode = action.get('mode', 'call')
    if mode not in ('call', 'task', 'resident', 'service'):
        raise ValueError('unsupported_mode')
    if mode in ('resident', 'service') and (restricted or bindings):
        raise ValueError('resident_unsupported')
    if len(encode(args)) > 262144 or len(encode(bindings)) > 65536 or len(encode(code)) > 2 << 20:
        raise ValueError('request_too_large')
    limits = budget(action, restricted)
    effect = action.get('effect', 'unknown')
    safe = restricted or effect in ('compute', 'pure', 'none')
    checkpoint = not bindings and mode not in ('resident', 'service') and safe and (
        action.get('resume') == 'checkpoint' or action.get('checkpoint') is True)
    # No request, binding, source, checkpoint or route identifiers in public records.
    record = dict(runId='run_' + uuid.uuid4().hex, state='queued', createdAt=now(),
                  appId=app, version=version, operation=name, mode=mode, seq=1, steps=[],
                  result=None, progress=None, error=None, outputs=[], restricted=restricted,
                  source=scope.split(':')[0], limits=limits, attempt=1, _code=digest([code, action, scope]),
                  _scope=scope, _request=digest(request_id), _digest=digest([version, action, code, args, restricted]),
                  _ticket=uuid.uuid4().hex, _safe=safe, _recoverable=checkpoint,
                  _slots=sorted(bindings), _offset=0)
    if action.get('output'):
        schema = action['output']
        forbidden = [b'"$ref"', b'"$dynamicRef"', b'"$recursiveRef"', b'"pattern"', b'"patternProperties"']
        if not isinstance(schema, dict) or len(encode(schema)) > 16384 or any(key in encode(schema) for key in forbidden):
            raise ValueError('invalid_schema')
    request = {'runId': record['runId'], 'args': args, 'bindings': bindings, 'resume': None, 'output': action.get('output'),
               'code': {'files': code, 'file': parts[1], 'function': parts[2]}}
    return record, request


def public(record, after=0, *, summary=False):
    data = {k: v for k, v in record.items() if not k.startswith('_')}
    if summary:
        for key in ('steps', 'outputs', 'result'):
            data.pop(key, None)
    else:
        data['steps'] = [{k: v for k, v in s.items() if not k.startswith('_')}
                         for s in record['steps'] if s['seq'] > after]
        if after and after < record['_offset']:
            data['reset'] = True
    return data


def interrupt(record, reason):
    if not record['_safe'] and (record.get('startedAt') or reason == 'executor_interrupted'):
        state = 'unknown'
    elif record.get('_checkpoint') is not None and record['_recoverable']:
        state = 'paused'
    elif record['outputs']:
        state = 'partial'
    else:
        state = 'interrupted'
    record.update(state=state, error=reason, seq=record['seq'] + 1, finishedAt=now())


def _strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for field in value.values():
            yield from _strings(field)
    elif isinstance(value, list):
        for field in value:
            yield from _strings(field)
    elif type(value) in (int, float):
        yield str(value)


def sensitive(bindings, data):
    # Block literal reflections, including nested values and output field names.
    # This is a guard against accidental exposure, not a DLP guarantee for hostile code.
    if not bindings:
        return False
    raw = encode(data)
    return any(secret and encode(secret)[1:-1] in raw for secret in _strings(bindings))
