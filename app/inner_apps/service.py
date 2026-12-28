from __future__ import annotations

import asyncio
import contextlib
import sqlite3
from pathlib import Path

from . import storage_root, store_for_db
from .resources import BUILTINS, Resources, actions, binding_key, required, slots
from .store import digest, display_for, encode


def client_doc(doc):
    return {k: doc[k] for k in ('appId', 'title', 'summary', 'version', 'snapshot', 'displayId', 'latest',
            'createdAt', 'updatedAt', 'sampledAt', 'starred', 'source', 'deleted', 'trusted', 'view', 'data',
            'fields', 'html', 'libs', 'manifest') if k in doc}


def model_actions(store, app_id):
    return store.get_state(app_id, 'model', {})


def owner_access(store, doc):
    if not doc['trusted'] or doc['version'] != doc['latest'] or not actions(doc):
        return None
    # A missing effect is not a declaration of read-only behavior.
    queries = [name for name, op in actions(doc).items()
               if op.get('effect') == 'read' and op.get('mode', 'call') == 'call']
    scope = digest([doc['appId'], doc['version'], store.get_state(doc['appId'], binding_key(doc), {})])
    saved = store.get_state(doc['appId'], 'owner_access', {})
    mode = saved.get('mode') if saved.get('scope') == scope else 'ask'
    return {'scope': scope, 'mode': mode, 'queries': queries}


def _validate(schema, args):
    from jsonschema import Draft202012Validator, SchemaError
    if not isinstance(schema, dict):
        raise ValueError('invalid_schema')
    # Application input definitions never need network resolution.
    if any(word in encode(schema) for word in ('"$ref"', '"$dynamicRef"', '"$recursiveRef"')):
        raise ValueError('invalid_schema')
    try:
        Draft202012Validator.check_schema(schema)
        if not Draft202012Validator(schema).is_valid(args):
            raise ValueError('invalid_input')
    except SchemaError:
        raise ValueError('invalid_schema') from None


class InnerApps:
    def __init__(self, services):
        self.services = services
        self.workspace = Path(services.workspace_dir)
        self.root = storage_root(services.db)
        self.resources = Resources(services)
        self._runner = self._shares = self._studio = None
        self._guard = asyncio.Lock()

    @property
    def store(self):
        return store_for_db(self.services.db)

    @property
    def studio(self):
        if self._studio is None:
            from .studio import Studio
            self._studio = Studio(self.root, self.workspace, self.store)
        return self._studio

    @property
    def shares(self):
        if self._shares is None:
            from .sharing import Shares
            self._shares = Shares(self)
        return self._shares

    @property
    def runner(self):
        if self._runner is None:
            from .execution import Runner
            self._runner = Runner(self.root / 'execution')
        return self._runner

    async def start(self):
        await self.runner.start()
        await self.shares.start()
        if host := getattr(self.services, 'web_admin', None):
            await self.recover_displays(host)

    async def close(self):
        if self._shares is not None:
            await self._shares.close()
        if self._runner is not None:
            await self.runner.close()

    def register(self, tools):
        from .present import register_present
        from .tools import register_apps
        register_present(tools, self)
        register_apps(tools, self)

    async def recover_displays(self, host):
        from .delivery import recover
        await recover(self, host)

    async def queue(self, context, display):
        if publish := context.publish_presentation:
            turn = context.run_root_turn_uuid or context.turn_uuid
            try:
                accepted = await publish(display, turn)
            except Exception:
                accepted = False
            if not accepted and hasattr(self, 'services'):
                from .delivery import committed
                accepted = await committed(self.services.db, context.conversation_uuid, display['displayId'])
            # Explicit rejection lets the caller reopen. Cancellation or a crash, on the
            # other hand, leaves the durable receipt for the recovery pass.
            with contextlib.suppress(OSError, ValueError):
                await asyncio.to_thread(self.store.acknowledge, display['displayId'])
            if not accepted:
                raise ValueError('delivery_failed')
        context.presentations[display['appId']] = dict(display)

    async def call_builtin(self, doc, action, args, bindings):
        return await self.resources.builtin(doc, action, args, bindings)

    def _resolve(self, params, model):
        app_id, version = params['appId'], params['version']
        doc = self.store.get(app_id, version)
        name = params['operation']
        if model:
            approved = model_actions(self.store, app_id)
            if version != approved.get('version') or name not in approved.get('operations', []):
                raise ValueError('permission_required')
        elif version != doc['latest']:
            raise ValueError('version_conflict')
        operation = actions(doc).get(name)
        if not operation:
            raise ValueError('invalid_operation')
        args = params.get('args', {})
        if not isinstance(args, dict) or len(encode(args)) > 131072:
            raise ValueError('invalid_input')
        _validate(operation.get('input', {'type': 'object', 'additionalProperties': False}), args)
        ids = self.store.get_state(app_id, binding_key(doc), {})
        return doc, operation, ids

    async def call(self, params, *, context=None, remembered=False):
        doc, action, ids = await asyncio.to_thread(self._resolve, params, context is not None)
        if action['handler'] not in BUILTINS and context is not None:
            if not context.web_confirm or context.source != 'web':
                raise ValueError('permission_required')
            answer = await context.web_confirm({
                '_sourceTool': 'Apps', '_requiresAuthorization': True,
                'title': '运行内应用后台：' + doc['title'],
                'body': f"第 {doc['version']} 版 · {action['name']}\n\n本次参数：{encode(params['args'])}\n\n"
                        f"使用资源：{'、'.join(sorted(required(action))) or '无'}。会执行该应用的自定义后台逻辑。",
                'confirmText': '运行', 'cancelText': '取消', 'default': False, 'timeoutSeconds': 600})
            if not answer.get('confirmed') or answer.get('decision') == 'confirm_with_changes' or answer.get('requiresAmendment'):
                raise ValueError('not_approved')
        async with self._guard:
            current, _, current_ids = await asyncio.to_thread(self._resolve, params, context is not None)
            if current['trusted'] != doc['trusted'] or current_ids != ids:
                raise ValueError('permission_changed')
            if remembered:
                access = await asyncio.to_thread(owner_access, self.store, current)
                if context is not None or not access or access['scope'] != params.get('scope') or not (
                        access['mode'] == 'all' or (access['mode'] == 'read' and action['name'] in access['queries'])):
                    raise ValueError('permission_changed')
            bindings = await self.resources.resolve(doc, action, ids)
            args = params.get('args', {})
            if action['handler'] in BUILTINS:
                result = await self.call_builtin(doc, action, args, bindings)
                if action.get('output'):
                    _validate(action['output'], result)
                return {'result': result}
            if not action['handler'].startswith('python:'):
                raise ValueError('unsupported')
            request_id = params.get('requestId')
            if not isinstance(request_id, str) or not request_id or len(request_id) > 160:
                raise ValueError('invalid_request')
            scope = f'model:{context.conversation_uuid}' if context else 'owner'
            receipt = await self.runner.submit(doc, action, args, scope=scope, request_id=request_id,
                                               bindings=bindings, restricted=not doc['trusted'])
            if context is None and not bindings and (action.get('checkpoint') or action.get('resume') == 'checkpoint'):
                await asyncio.to_thread(self.store.set_state, doc['appId'], 'resume:' + receipt['runId'],
                                        {'requestId': request_id, 'version': doc['version'], 'operation': action['name']})
            return receipt

    async def revoke(self, app_id, *, model_only=False):
        await self.runner.revoke(app_id, scope='model:')
        if not model_only:
            await self.runner.revoke(app_id, scope='owner')
            await asyncio.to_thread(self.store.set_state, app_id, 'resident', None)

    def _list(self, params):
        conv = params.get('conversationUuid')
        rows = self.store.list(params.get('query', ''), deleted=bool(params.get('deleted')))
        pins = {r['appId'] for r in self.store.pinned(conv, limit=-1)} if conv and not params.get('deleted') else set()
        pinned = [r['appId'] for r in rows if r['appId'] in pins]
        return {'apps': rows, 'pinned': pinned}

    async def _add_origins(self, apps):
        # Local receipts are not access grants. Always resolve current titles and
        # ownership on the main database, never return unverified candidates.
        conn = getattr(self.services.db, 'conn', None)
        if not conn or not apps or (owner := self.resources.owner) is None:
            return
        origins, historical = await asyncio.to_thread(self.store.creation_evidence, {r['appId'] for r in apps})
        if historical:
            # The first display id is immutable, unlike subsequent Present.open ids.
            # For custom receipts, require both the creating turn AND a completed
            # tool whose execution spans creation and whose result contains the id.
            matches = await conn.execute_fetchall('''
                WITH candidates AS (
                    SELECT json_extract(value,'$[0]') AS app, json_extract(value,'$[1]') AS cid,
                           json_extract(value,'$[2]') AS display, json_extract(value,'$[3]') AS created,
                           json_extract(value,'$[4]') AS turn FROM json_each(?)
                ) SELECT app, min(cid) FROM candidates JOIN web_conversations c ON c.conversation_uuid=cid
                WHERE c.owner_chat_id=? AND coalesce(c.created_at,0)<=created/1000 AND (
                    (display<>'' AND EXISTS (SELECT 1 FROM web_operations o WHERE o.conversation_uuid=cid
                        AND o.op_id='presentation:'||display AND o.op_type='assistant_message')) OR
                    (turn<>'' AND EXISTS (SELECT 1 FROM web_operations o WHERE o.conversation_uuid=cid
                        AND o.turn_uuid=turn AND o.op_type='tool' AND o.status='completed'
                        AND created BETWEEN o.created_at_ms AND o.updated_at_ms
                        AND instr(json_extract(o.payload_json,'$.result'),app)>0))
                ) GROUP BY app HAVING count(DISTINCT cid)=1''', (encode(historical), owner))
            origins.update(matches)
        if not origins:
            return
        ids = encode(sorted(set(origins.values())))
        titles = dict(await conn.execute_fetchall('''SELECT conversation_uuid,title FROM web_conversations
            WHERE owner_chat_id=? AND coalesce(assistant,0)=0 AND coalesce(archived_at,0)=0
            AND conversation_uuid IN (SELECT value FROM json_each(?))''', (owner, ids)))
        for row in apps:
            cid = origins.get(row['appId'])
            if cid in titles and not cid.startswith('local:'):
                row['originConversation'] = {'conversationUuid': cid, 'title': titles[cid] or '未命名会话'}

    async def owner(self, action, params):
        run = asyncio.to_thread
        app_id = params.get('appId')
        if action == 'list':
            data = await run(self._list, params)
            if params.get('includeOrigins') is True and not params.get('deleted'):
                # A missing or older conversation database must not break the library.
                with contextlib.suppress(sqlite3.Error, RuntimeError, AttributeError):
                    await self._add_origins(data['apps'])
            return data
        if action == 'opened':
            return {'lastOpenedAt': await run(self.store.opened, app_id)}
        if action == 'reorder':
            await run(self.store.reorder, params.get('appIds'))
            return {'ok': True}
        if action == 'save_table':
            from .message_table import save_table
            return {'display': display_for(await run(save_table, self.store, params))}
        if action == 'get':
            doc, state, revision = await run(self.store.get_view, app_id, params.get('version'))
            record = client_doc(doc)
            if actions(doc):
                record['ownerAccess'] = await run(owner_access, self.store, doc)
            return {'doc': record, 'state': state, 'stateRevision': revision}
        if action == 'selection':
            from .selection import freeze
            return await run(freeze, self.store, params)
        if action == 'versions':
            return {'versions': await run(self.store.versions, app_id)}
        if action == 'state':
            revision = await run(self.store.save_view, app_id, params.get('version'), params.get('stateRevision'), params['state'])
            return {'ok': True, 'stateRevision': revision}
        if action == 'pin':
            conv = params['conversationUuid']
            if not isinstance(conv, str) or not 0 < len(conv) <= 160:
                raise ValueError('invalid_conversation')
            await run(self.store.set_state, app_id, 'pin:' + conv, bool(params['pinned']))
            return {'ok': True}
        if action in ('call', 'call_saved'):
            return await self.call(params, remembered=action == 'call_saved')
        if action == 'task':
            return await self.runner.task(params['runId'], scope='owner', after=params.get('after', 0))
        if action == 'cancel':
            return await self.runner.cancel(params['runId'], scope='owner')
        if action == 'runs':
            return {'runs': await self.runner.list(scope='owner'), 'capabilities': self.runner.capabilities()}
        if action == 'choices':
            return {'items': await self.resources.choices(params['kind'])}
        if action.startswith('share_'):
            return await self.shares.owner(action, params)
        async with self._guard:
            return await self._manage(action, params, app_id)

    async def _manage(self, action, params, app_id):
        run = asyncio.to_thread
        if action == 'rename':
            doc = await run(self.store.rename, app_id, params.get('title'), params.get('base'))
            return {'doc': client_doc(doc)}
        if action == 'mark':
            changes = {k: params[k] for k in ('starred', 'deleted', 'trusted') if k in params}
            if changes.get('deleted') or changes.get('trusted') is False:
                doc = await run(self.store.get, app_id)
                await self.shares.revoke_all(app_id)
                await self.revoke(app_id)
                await run(self.store.set_state, app_id, 'model', {})
                await run(self.store.set_state, app_id, binding_key(doc), {})
            return {'doc': client_doc(await run(self.store.mark, app_id, **changes))}
        doc = await run(self.store.get, app_id)
        if action == 'restore':
            if params.get('base') != doc['latest']:
                raise ValueError('version_conflict')
            old = await run(self.store.get, app_id, params['version'])
            restored = await run(self.store.save, old, app_id=app_id, base=doc['latest'])
            return {'doc': client_doc(restored)}
        if action == 'settings':
            return {'ownerAccess': await run(owner_access, self.store, doc),
                    'model': await run(model_actions, self.store, app_id),
                    'resident': await run(self.store.get_state, app_id, 'resident'),
                    'bindings': await run(self.store.get_state, app_id, binding_key(doc), {}),
                    'capabilities': self.runner.capabilities()}
        if params.get('version') != doc['latest']:
            raise ValueError('version_conflict')
        if action == 'owner_access':
            access = await run(owner_access, self.store, doc)
            mode = params.get('mode')
            if not access or mode not in ('ask', 'read', 'all') or (mode == 'read' and not access['queries']):
                raise ValueError('permission_required')
            if params.get('scope') != access['scope']:
                raise ValueError('permission_changed')
            access['mode'] = mode
            await run(self.store.set_state, app_id, 'owner_access', {'scope': access['scope'], 'mode': mode})
            return {'ownerAccess': access}
        if action == 'resume':
            run_id = params['runId']
            saved = await run(self.store.get_state, app_id, 'resume:' + run_id)
            if not saved or saved['version'] != doc['version']:
                raise ValueError('resume_unavailable')
            op = actions(doc)[saved['operation']]
            if required(op):
                raise ValueError('resume_unavailable')
            args = params.get('args', {})
            _validate(op.get('input', {'type': 'object', 'additionalProperties': False}), args)
            return await self.runner.resume(run_id, doc, op, args, scope='owner', request_id=saved['requestId'],
                                            bindings={}, restricted=not doc['trusted'])
        if action == 'resident':
            name = params.get('operation')
            if not name:
                await self.runner.revoke(app_id, scope='owner')
                await run(self.store.set_state, app_id, 'resident', None)
            else:
                op = actions(doc).get(name)
                if not op:
                    raise ValueError('invalid_operation')
                await self.runner.keep_resident(doc, op)
                await run(self.store.set_state, app_id, 'resident', {'version': doc['version'], 'operation': name})
        elif action == 'model':
            names = params['operations']
            if not isinstance(names, list) or set(names) - actions(doc).keys() or (names and not doc['trusted']):
                raise ValueError('permission_required')
            await self.revoke(app_id, model_only=True)
            await run(self.store.set_state, app_id, 'model', {'version': doc['version'], 'operations': names})
        elif action == 'bind':
            values = params['bindings']
            if not isinstance(values, dict) or set(values) - slots(doc).keys():
                raise ValueError('invalid_resource')
            for key, value in values.items():
                kind = slots(doc)[key]['kind']
                if not doc['trusted'] and kind != 'server':
                    raise ValueError('permission_required')
                if value not in {r['id'] for r in await self.resources.choices(kind)}:
                    raise ValueError('binding_missing')
            await self.revoke(app_id)
            await run(self.store.set_state, app_id, 'owner_access', {})
            await run(self.store.set_state, app_id, binding_key(doc), values)
            await run(self.store.set_state, app_id, 'model', {})
        else:
            raise ValueError('unknown_action')
        return {'ok': True}
