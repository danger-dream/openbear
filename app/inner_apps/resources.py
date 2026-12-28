"""Resolve local resource slots at invocation, never when packaging a page."""
from __future__ import annotations

import asyncio
import shutil
from pathlib import Path

from .store import digest

BUILTINS = {'ob:storage.capacity', 'ob:storage.usage', 'ob:document.read', 'ob:memory.read'}


def slots(doc):
    return doc.get('manifest', {}).get('resources', {})


def actions(doc):
    return {item['name']: item for item in doc.get('manifest', {}).get('actions', [])}


def binding_key(doc):
    # A label or chart change does not require selecting the same resources again.
    return 'resources:' + digest([slots(doc), [a.get('requires', []) for a in actions(doc).values()]])


def required(action):
    return {entry['slot'] for entry in action.get('requires', []) if isinstance(entry, dict) and entry.get('slot')}


def _capacity(path):
    stat = shutil.disk_usage(path)
    return {'totalBytes': stat.total, 'usedBytes': stat.used}


class Resources:
    def __init__(self, services):
        self.services = services

    @property
    def owner(self):
        if self.services.config.managed.enabled:
            from app.managed.settings import LOCAL_OWNER_ID
            return LOCAL_OWNER_ID
        return next(iter(self.services.config.telegram.whitelist_ids), None)

    async def choices(self, kind):
        if kind == 'server':
            servers = self.services.servers
            local = [{'id': 'local', 'name': '本机'}]
            if not servers or self.owner is None:
                return local
            rows = await servers.brief(self.owner)
            return local + [{'id': r['id'], 'name': r['name']} for r in rows if not r['local']]
        if kind not in ('secret', 'document', 'memory'):
            raise ValueError('invalid_resource')
        endpoint = {'secret': 'secret', 'document': 'doc', 'memory': 'entry'}[kind]
        result = await self.services.mem.tool_call(endpoint, {'action': 'list'})
        return [{'id': str(r['id']), 'name': r.get('title') or r.get('name') or r.get('ref') or str(r['id'])}
                for r in result.get('items', []) if not r.get('archived') and r.get('enabled', True)]

    async def resolve(self, doc, action, ids):
        result = {}
        for key in required(action):
            resource = slots(doc).get(key, {})
            kind, value = resource.get('kind'), ids.get(key)
            if not value:
                raise ValueError('binding_missing')
            if kind == 'server':
                result[key] = value
                continue
            endpoint = {'secret': 'secret', 'document': 'doc', 'memory': 'entry'}.get(kind)
            if not endpoint or not doc['trusted']:
                raise ValueError('permission_required')
            response = await self.services.mem.tool_call(endpoint, {'action': 'get', 'id': int(value)})
            row = response.get('item') or {}
            if not row or row.get('archived') or not row.get('enabled', True):
                raise ValueError('binding_missing')
            if kind == 'secret':
                fields = {e['key']: e['value'] for e in row.get('kv', []) if isinstance(e, dict) and e.get('key')}
                if not fields:
                    raise ValueError('binding_missing')
                result[key] = fields
                if hasattr(self.services.mem, 'touch_secret'):
                    await self.services.mem.touch_secret(int(value))
            else:
                result[key] = row.get('content', row.get('body', ''))
        return result

    async def builtin(self, doc, action, args, bindings):
        handler = action['handler']
        if args or handler not in BUILTINS or len(required(action)) != 1:
            raise ValueError('invalid_operation')
        key, = required(action)
        kind = slots(doc)[key]['kind']
        target = bindings.get(key)
        if target is None:
            raise ValueError('binding_missing')
        if handler in ('ob:document.read', 'ob:memory.read'):
            if kind != ('document' if handler == 'ob:document.read' else 'memory'):
                raise ValueError('invalid_resource')
            return {'content': target}
        if kind != 'server':
            raise ValueError('invalid_resource')
        if target == 'local':
            return await asyncio.to_thread(_capacity, Path(self.services.workspace_dir))
        servers = self.services.servers
        if servers and self.owner is not None:
            sample = (await servers.live(self.owner))['items'].get(target) or {}
            disk = (sample.get('m') or {}).get('disk') or {}
            if disk.get('total') and disk.get('used') is not None:
                return {'totalBytes': disk['total'], 'usedBytes': disk['used']}
        raise ValueError('no_sample')
