"""Indexed conversation resources. All functions run on a worker, not the event loop."""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

from app.conversation_files.history import agent_record, history_record, refresh, refresh_agents
from app.conversation_files.paths import record_identity, regular

GROUPS = ('generated', 'uploaded', 'project', 'tools')
TOOLS = frozenset({'log', 'temporary', 'cache'})
# Predicates on the TEMP index, shared by the page and its pre-cursor total.
VIEWS = {
    'files': 'grp IN (0,1)',  # generated + uploaded
    'images': "image=1 AND kind IS NOT 'cache'",
    'all': '1',
    **{group: f'grp={GROUPS.index(group)}' for group in ('uploaded', 'project', 'tools')},
}

# Match artifactFormat in web/src/artifacts/artifactFiles.js. The list uses
# descriptors only; the thumbnail endpoint additionally verifies the bytes.
_IMAGE_EXTENSIONS = {'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico'}
_IMAGE_MIMES = {'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
                'image/x-icon', 'image/vnd.microsoft.icon'}
_NON_IMAGE_EXTENSIONS = frozenset('''js mjs cjs jsx ts tsx json jsonl ndjson yaml yml ini toml conf
    py sh bash zsh ps1 sql css scss html htm xhtml svg svgz xml vue svelte go rs java c h cpp hpp cs
    rb php swift kt kts diff patch dockerfile makefile md markdown txt'''.split())


def is_image(name, mime=None):
    suffix = name.rsplit('.', 1)[-1].lower()
    mime = (mime or '').partition(';')[0].strip().lower()
    if mime in ('', 'application/octet-stream'):
        return suffix in _IMAGE_EXTENSIONS
    return mime in _IMAGE_MIMES and suffix not in _NON_IMAGE_EXTENSIONS


def openable(path: Path, kind: str, workspace: Path, conv: str) -> bool:
    if not path.is_absolute() or '..' in path.parts or '\0' in str(path):
        return False
    name = path.name.lower()
    if (name in {'openbear.json', 'id_rsa', 'id_ed25519', 'credentials', 'passwd', 'shadow'}
            or name.startswith('.env') or name.endswith(('.db', '.sqlite', '.sqlite3', '.key', '.pem', '.p12', '.pfx'))
            or set(path.parts) & {'.ssh', '.git', '.gnupg', '.aws', '.managed'}):
        return False
    data = Path.cwd() / 'data'
    if kind == 'cache':
        return any(path.is_relative_to(data / 'tool_artifacts' / folder) for folder in ('images', 'audio'))
    if kind in ('log', 'mcp'):
        folder = {'log': 'bash-output', 'mcp': 'mcp'}[kind]
        return path.is_relative_to(data / 'tool_artifacts' / folder)
    if path.is_relative_to(data) or path.parts[1:2] in [('proc',), ('sys',), ('dev',), ('etc',)]:
        return False
    if kind == 'declared':
        sessions = workspace / 'artifacts/sessions'
        if path.is_relative_to(sessions) and not path.is_relative_to(sessions / conv):
            return False
        return any(path.is_relative_to(root) for root in (workspace, Path('/tmp'), Path('/var/tmp'), Path.cwd()))
    return kind in ('output', 'temporary', 'write', 'edit', 'browser', 'download')


def diff_path(row):
    raw = row.get('detail') or ''
    if not raw.startswith('/') or not raw.endswith('.diff'):
        return None
    path = Path(raw)
    if (path.parent.parent == Path.cwd() / 'data/tool_artifacts/file-diffs'
            and re.fullmatch(r'\d{8}-\d{6}-[a-f0-9]{8}-.+\.diff', path.name)):
        return path
    return None


def _group(root, kind, path, update):
    if kind in TOOLS:
        return 'tools'
    if kind in ('write', 'edit') and not path.startswith((root, '/tmp/', '/var/tmp/')):
        return 'project'
    if kind == 'declared' and update:
        return 'project'
    return 'generated'


def _delivery_group(root, path, op, turn):
    path = path or ''
    if not path.startswith(root) and (op or '/inbound/' in path or '/uploads/' in path):
        return 'uploaded' if op or turn else ''  # An upload may still be an unsent draft.
    return 'generated'


# The sort index contains only public search keys and compact descriptors, not
# tool results, diffs or file contents. f = capture, h = Web history, r = Agent log, a = artifact.
_SCHEMA = '''
    CREATE TEMP TABLE IF NOT EXISTS panel(
        src TEXT, id INTEGER, grp INTEGER, stamp INTEGER, path TEXT, search TEXT, digest TEXT,
        changes INTEGER, incomplete INTEGER, hidden INTEGER DEFAULT 0, kind TEXT,
        name TEXT, mime TEXT, image INTEGER DEFAULT 0, PRIMARY KEY(src,id));
    CREATE INDEX IF NOT EXISTS temp.page_order ON panel(hidden,grp,stamp,src,id);
    CREATE INDEX IF NOT EXISTS temp.view_order ON panel(hidden,stamp,src,id);
    CREATE INDEX IF NOT EXISTS temp.by_name ON panel(name) WHERE hidden=0;
    CREATE INDEX IF NOT EXISTS temp.by_version ON panel(path,digest,src);
    CREATE INDEX IF NOT EXISTS temp.incomplete ON panel(incomplete) WHERE incomplete=1;
'''
_ARTIFACT = '''a.conversation_uuid=:conv AND a.owner_chat_id=:owner AND a.internal_chat_id=:chat AND a.deleted_at=0'''
_VISIBLE = "kind NOT IN ('reference','delivered')"
# SQLite's single max() selects the other columns from the row containing
# that maximum. id is unique; the covering index avoids fetching diff bodies.
_LATEST = f'''SELECT path,max(id) AS id,count(*) AS n,kind,created_at,sha256
    FROM conversation_files INDEXED BY idx_conversation_files_latest
    WHERE conversation_uuid=:conv AND {_VISIBLE} GROUP BY path'''
_SNAPSHOTS = f'''SELECT 'a',id,delivery_rank(source_path,op_id,turn_uuid),-coalesce(created_at,0),source_path,
    fold(CASE WHEN instr(source_path,:root)=1 THEN 'workspace/'||substr(source_path,:offset) ELSE file_name END),
    sha256,1,0,CASE WHEN instr(source_path,:root)=1 THEN basename(source_path) ELSE file_name END,mime_type
    FROM web_artifacts a WHERE {_ARTIFACT} AND delivery_rank(source_path,op_id,turn_uuid)>=0'''


def _sync(conn, params, workspace, previous):
    # data_version is global, not an invalidation token for this conversation.
    # Captures are append-only apart from deletion. Count/max detect either,
    # even if a turn was removed and a new one added between two requests.
    scope = tuple(conn.execute(f'''SELECT count(*),max(id), (SELECT count(*) FROM web_artifacts a
        WHERE {_ARTIFACT} AND delivery_rank(source_path,op_id,turn_uuid)>=0)
        FROM conversation_files WHERE conversation_uuid=:conv''', params).fetchone())
    links = bool(scope[2])
    changed = refresh(conn, params['conv'], workspace, links)
    changed = refresh_agents(conn, params) or changed
    if not changed and scope == previous:
        # Check revised keys in SQLite (including upload binding and digest
        # corrections). The web response hydrates other fields by PK anyway.
        changed = links and conn.execute(_SNAPSHOTS + ''' EXCEPT SELECT src,id,grp,stamp,path,search,digest,
            changes,incomplete,name,mime FROM panel WHERE src='a' LIMIT 1''', params).fetchone()
        if not changed:
            changed = conn.execute(f'''WITH latest AS ({_LATEST}) SELECT 1 FROM latest f LEFT JOIN panel p
                ON p.src='f' AND p.id=f.id WHERE p.id IS NULL OR p.path!=f.path OR p.digest!=f.sha256
                OR p.kind!=f.kind OR p.stamp!=-f.created_at OR CASE f.kind
                    WHEN 'log' THEN p.incomplete!=(SELECT detail='partial' FROM conversation_files WHERE id=f.id)
                    WHEN 'declared' THEN (p.grp=2)!=(SELECT detail='update' FROM conversation_files WHERE id=f.id)
                    ELSE 0 END LIMIT 1''', params).fetchone()
        if not changed:
            return scope
    _index(conn, params, links)
    return scope


def _index(conn, params, links):
    conn.execute('DELETE FROM panel')
    if links:
        conn.execute('INSERT INTO panel(src,id,grp,stamp,path,search,digest,changes,incomplete,name,mime) ' + _SNAPSHOTS,
                     params)
    conn.execute(f'''WITH latest AS ({_LATEST})
        INSERT INTO panel(src,id,grp,stamp,path,search,digest,changes,incomplete,kind,name)
        SELECT 'f',f.id,file_rank(f.kind,f.path,CASE WHEN f.kind='declared'
            THEN (SELECT detail='update' FROM conversation_files WHERE id=f.id) END),
            -f.created_at,f.path,fold(f.path),f.sha256,
            f.n+(SELECT count(*) FROM recovered h WHERE h.path=f.path),
            CASE WHEN f.kind='log' THEN (SELECT detail='partial' FROM conversation_files WHERE id=f.id) ELSE 0 END,
            f.kind,basename(f.path)
        FROM latest f''', params)
    conn.execute('''INSERT INTO panel(src,id,grp,stamp,path,search,digest,changes,incomplete,kind,name)
        SELECT 'h',h.id,file_rank(h.kind,h.path,0),-h.created_at,h.path,fold(h.path),h.sha256,
            (SELECT count(*) FROM recovered b WHERE b.path=h.path),0,h.kind,basename(h.path)
        FROM recovered h WHERE NOT EXISTS (SELECT 1 FROM panel p WHERE p.path=h.path AND p.src='f')
        AND h.id=(SELECT id FROM recovered b WHERE b.path=h.path ORDER BY display_seq DESC,id DESC LIMIT 1)''')
    # A spool file has just one producer. Never count its audit preview as
    # another change, nor let it shadow a real capture or Web operation.
    conn.execute('''INSERT INTO panel(src,id,grp,stamp,path,search,digest,changes,incomplete,kind,name)
        SELECT 'r',r.id,file_rank('log',r.path,0),-r.created_at,r.path,fold(r.path),'',1,0,'log',basename(r.path)
        FROM agent_history r WHERE r.path IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM panel p WHERE p.path=r.path AND p.src IN ('f','h'))
        AND r.id=(SELECT max(id) FROM agent_history b WHERE b.path=r.path)''')
    if links:
        # Timestamps have only second resolution. Never deduplicate on time or
        # path alone; a later Bash run may have already produced another version.
        conn.execute('''UPDATE panel AS p SET hidden=1 WHERE p.src!='a' AND length(p.digest)=64 AND EXISTS (
            SELECT 1 FROM panel a WHERE a.src='a' AND a.path=p.path AND a.digest=p.digest)''')
    conn.execute('''UPDATE panel SET image=1 WHERE hidden=0 AND is_image(name,mime)
                    AND (src='a' OR can_open(path,kind))''')


def _shared(conn, conv, path):
    return bool(path and conn.execute('''SELECT EXISTS (SELECT 1 FROM conversation_files
        WHERE path=? AND conversation_uuid<>?) OR EXISTS (SELECT 1 FROM web_artifacts
        WHERE source_path=? AND conversation_uuid<>? AND deleted_at=0)''', (path, conv, path, conv)).fetchone()[0])


def _event_id(conv, src, row):
    # The lookup key is reversible. The suffix detects stale paths/revisions;
    # authorization always comes from the scoped DB lookup, not the suffix.
    key = f"{src}{row['id']}"
    token = f"{conv}:{key}:{row.get('revision', 0)}:{row['path']}"
    return key + '.' + hashlib.sha256(token.encode()).hexdigest()[:20]


def _event(conn, params, workspace, src, number, *, diff=False, changes=None):
    conv = params['conv']
    if src in ('h', 'r'):
        row = agent_record(conn, params, number) if src == 'r' else history_record(conn, conv, workspace, number, diff)
        if not row or conn.execute(f'''SELECT 1 FROM conversation_files WHERE conversation_uuid=? AND path=?
                AND {_VISIBLE} LIMIT 1''', (conv, row['path'])).fetchone():
            return None
    else:
        item = conn.execute(f'''SELECT id,kind,path,turn_uuid,task_uuid,call_id,size_bytes,created_at,identity,sha256,
            CASE WHEN :diff THEN detail WHEN substr(detail,1,5)='diff:' THEN 'diff:'
                 WHEN substr(detail,1,1)='/' OR detail='update' THEN detail ELSE '' END AS detail,
            (SELECT op_id FROM branches WHERE call_id=f.call_id AND turn_uuid=f.turn_uuid LIMIT 1) AS op_id
            FROM conversation_files f WHERE conversation_uuid=:conv AND id=:number AND {_VISIBLE}
            AND NOT EXISTS (SELECT 1 FROM conversation_files b WHERE b.conversation_uuid=:conv
                            AND b.path=f.path AND b.id>f.id AND b.{_VISIBLE})''',
            dict(params, number=number, diff=diff)).fetchone()
        if not item:
            return None
        row = dict(item)
    path = Path(row['path'])
    kind = row['kind']
    if changes is None:
        changes = conn.execute(f'''SELECT (SELECT count(*) FROM conversation_files
            WHERE conversation_uuid=? AND path=? AND {_VISIBLE}) + (SELECT count(*) FROM recovered WHERE path=?)''',
            (conv, str(path), str(path))).fetchone()[0] or 1
    operation = row.get('op_id') or ('agent:' + row['task_uuid'] if row['task_uuid'] else
                                    'tool:' + row['call_id'] if row.get('call_id') else '')
    entry = dict(id=_event_id(conv, src, row), group=_group(params['root'], kind, str(path), row.get('detail') == 'update'),
                 kind=kind, fileName=path.name, path=str(path), sizeBytes=row['size_bytes'], createdAt=row['created_at'],
                 operationId=operation, turnUuid=row['turn_uuid'], taskUuid=row['task_uuid'], changes=changes,
                 hasDiff=row.get('detail', '').startswith('diff:') or diff_path(row) is not None,
                 canOpen=openable(path, kind, workspace, conv), shared=_shared(conn, conv, str(path)), snapshot=False)
    return entry, row


def _delivery(conn, params, workspace, *, number=None, rid=None):
    key = 'a.id=:number' if number is not None else 'a.artifact_uuid=:rid'
    item = conn.execute(f'SELECT a.* FROM web_artifacts a WHERE {key} AND {_ARTIFACT}',
                        dict(params, number=number, rid=rid)).fetchone()
    if not item:
        return None
    path = item['source_path'] or ''
    op, turn = item['op_id'] or '', item['turn_uuid'] or ''
    group = _delivery_group(params['root'], path, op, turn)
    if not group:
        return None
    local = path.startswith(params['root'])
    entry = dict(id=item['artifact_uuid'], group=group, kind='upload' if group == 'uploaded' else 'artifact',
                 fileName=Path(path).name if local else item['file_name'],
                 path='workspace/' + str(Path(path).relative_to(workspace)) if local else '',
                 sizeBytes=item['size_bytes'], createdAt=item['created_at'] or 0,
                 operationId=op, turnUuid=turn, taskUuid='', changes=1, hasDiff=False, canOpen=True,
                 shared=_shared(conn, params['conv'], path), snapshot=True)
    merged = conn.execute('''SELECT src,id,changes FROM panel WHERE path=? AND digest=? AND hidden=1 LIMIT 1''',
                          (path, item['sha256'])).fetchone()
    if merged:
        previous = _event(conn, params, workspace, merged['src'], merged['id'], changes=merged['changes'])
        if previous and previous[1].get('sha256') == item['sha256']:
            prior = previous[0]
            entry.update(operationId=op or prior['operationId'], turnUuid=turn or prior['turnUuid'],
                         changes=prior['changes'], taskUuid=prior['taskUuid'])
    if not entry['operationId']:
        link = conn.execute('''SELECT op_id,turn_uuid FROM links WHERE artifact=? AND (?='' OR turn_uuid=?)
            ORDER BY display_seq LIMIT 1''', (item['artifact_uuid'], entry['turnUuid'], entry['turnUuid'])).fetchone()
        if link:
            entry.update(operationId=link['op_id'], turnUuid=link['turn_uuid'])
    return entry, dict(item)


class PageChanged(ValueError):
    pass


def _cursor(row, conv, group, q):
    key = f"{row['src']}{row['id']}"
    token = f"{conv}:{group}:{q}:{row['grp']}:{row['stamp']}:{key}"
    return key + '.' + hashlib.sha256(token.encode()).hexdigest()[:20]


# Check for collisions across page boundaries using only the TEMP indexes.
# Never use a delivery's private source path to construct a display label.
_VIEW_FIELDS = ''',image,CASE
    WHEN p.path!='' AND p.src='a' AND EXISTS (SELECT 1 FROM panel d INDEXED BY by_version
        WHERE d.path=p.path AND d.hidden=0 AND d.src='a' AND d.id!=p.id) THEN 'copies'
    WHEN p.path!='' AND EXISTS (SELECT 1 FROM panel d
        WHERE d.path=p.path AND d.hidden=0 AND d.rowid!=p.rowid) THEN 'version'
    WHEN EXISTS (SELECT 1 FROM panel d
        WHERE d.name=p.name AND d.hidden=0 AND d.rowid!=p.rowid) THEN 'name'
    END AS collision,p.path'''


def _hint(conn, row, entry):
    if not row['collision']:
        return ''
    if row['collision'] == 'version':
        return '会话副本' if entry['snapshot'] else '当前版'
    name = entry['fileName']
    if row['collision'] == 'name' and entry['path']:
        parent = Path(entry['path']).parent
        label = parent.name
        tail = f'/{label}/{name}'
        if label and conn.execute('''SELECT 1 FROM panel WHERE hidden=0 AND name=? AND path!=?
                AND substr(path,-length(?))=? LIMIT 1''',
                (name, row['path'], tail, tail)).fetchone():
            label = str(Path(parent.parent.name) / label)
        return label or '/'
    count, number = conn.execute('''SELECT count(*),sum(id<=?) FROM panel
        WHERE hidden=0 AND src='a' AND name=? AND grp=?''', (row['id'], name, row['grp'])).fetchone()
    if entry['group'] == 'uploaded':
        return '我上传的' if count == 1 else f'第 {number} 次上传'
    return '会话副本' if count == 1 else f'副本 {number}'


def _page(conn, params, workspace, group, q, cursor, limit, view):
    counts = dict.fromkeys(GROUPS, 0)
    total = 0
    where = 'hidden=0'
    if q:
        where += ' AND instr(search,:q)>0'
        params['q'] = q
    predicate = VIEWS[view] if view else '1'
    for rank, n, matched in conn.execute(f'''SELECT grp,count(*),sum({predicate}) FROM panel
                                           WHERE {where} GROUP BY grp''', params):
        counts[GROUPS[rank]] = n
        total += matched
    if view:
        where += f' AND ({predicate})'
    elif group:
        where += ' AND grp=:group'
        params['group'] = GROUPS.index(group)
    scope = f'view={view}' if view else group
    order = 'stamp,src,id' if view else 'grp,stamp,src,id'
    if cursor:
        match = re.fullmatch(r'([fhar])([0-9]{1,18})\.[a-f0-9]{20}', cursor)
        if not match:
            raise PageChanged
        params.update(src=match[1], number=int(match[2]))
        last = conn.execute(f'''SELECT src,id,grp,stamp FROM panel
                                WHERE src=:src AND id=:number AND {where}''', params).fetchone()
        if not last or _cursor(last, params['conv'], scope, q) != cursor:
            raise PageChanged
        after = ':stamp,:src,:number' if view else ':rank,:stamp,:src,:number'
        where += f' AND ({order})>({after})'
        params.update(rank=last['grp'], stamp=last['stamp'])
    params['limit'] = limit + 1
    fields = _VIEW_FIELDS if view else ''
    rows = conn.execute(f'''SELECT src,id,grp,stamp,changes{fields} FROM panel p WHERE {where}
            ORDER BY {order} LIMIT :limit''', params).fetchall()
    more = _cursor(rows[limit - 1], params['conv'], scope, q) if len(rows) > limit else ''
    items = []
    for row in rows[:limit]:
        if row['src'] == 'a':
            found = _delivery(conn, params, workspace, number=row['id'])
        else:
            found = _event(conn, params, workspace, row['src'], row['id'], changes=row['changes'])
        if found:
            entry = found[0]
            if view:
                entry.update(image=bool(row['image']), hint=_hint(conn, row, entry))
            items.append(entry)
    partial = conn.execute('SELECT 1 FROM panel WHERE incomplete=1 LIMIT 1').fetchone() is not None
    result = dict(ok=True, counts=counts, items=items, partial=partial, nextCursor=more)
    if view:
        result.update(view=view, total=total)
    return result


def _reader(db, chat, workspace, history):
    params = dict(conv=chat['conversation_uuid'], owner=chat['owner_chat_id'], chat=chat['internal_chat_id'],
                  root=str(workspace / 'artifacts') + '/', offset=len(str(workspace)) + 2)
    reader = history.reader(db, params['conv'], workspace, params['owner'], params['chat'])
    return reader, params


def _overview_files(conn, params, result, cursor):
    # Presentation preferences apply only to the overview; do not change the
    # full panel or the independent authorization checks on a file deep link.
    hidden = {row[0] for row in conn.execute(
        'SELECT op_id FROM web_hidden_operations WHERE conversation_uuid=:conv', params)}
    sources = [item['operationId'] for item in result['items'] if item['operationId']]
    if sources:
        # Check only this page's source ids. Avoid decoding tool payloads.
        hidden.update(row[0] for row in conn.execute('''SELECT op_id FROM web_operations
            WHERE conversation_uuid=:conv AND op_id IN (SELECT value FROM json_each(:ids))
            AND (internal=1 OR CASE WHEN op_type IN ('user_message','assistant_message') AND json_valid(payload_json)
                THEN json_extract(payload_json,'$.hidden') OR json_extract(payload_json,'$.internal') END)''',
            dict(params, ids=json.dumps(sources))))
    if hidden:
        # The same named bytes can be delivered in several turns. The panel
        # keeps one provenance record, but hiding it need not hide every copy.
        missing = {item['id']: item for item in result['items']
                   if item['snapshot'] and item['operationId'] in hidden}
        if missing:
            # Use the indexed assistant links. For re-uploads only inspect the
            # attachment array, never interpret a user's pasted URL as a delivery.
            rows = conn.execute('''WITH wanted AS (SELECT value AS artifact FROM json_each(:artifacts)),
                candidates AS (
                    SELECT l.artifact, l.id FROM wanted w JOIN links l ON l.artifact=w.artifact
                    UNION ALL
                    SELECT w.artifact, u.id FROM web_operations u,
                        json_each(CASE WHEN json_valid(u.payload_json) THEN u.payload_json END, '$.attachments') a
                        JOIN wanted w ON w.artifact=CASE WHEN a.type='object' THEN json_extract(a.value,'$.artifactUuid') END
                    WHERE u.conversation_uuid=:conv AND u.op_type='user_message'
                )
                SELECT c.artifact, o.op_id, o.turn_uuid FROM candidates c JOIN web_operations o ON o.id=c.id
                WHERE o.conversation_uuid=:conv AND o.internal=0
                  AND NOT EXISTS (SELECT 1 FROM web_hidden_operations h
                                  WHERE h.conversation_uuid=:conv AND h.op_id=o.op_id)
                  AND CASE WHEN json_valid(o.payload_json) THEN
                      NOT COALESCE(json_extract(o.payload_json,'$.hidden'),0) AND
                      NOT COALESCE(json_extract(o.payload_json,'$.internal'),0) END
                ORDER BY o.display_seq DESC, o.id DESC''', dict(params, artifacts=json.dumps(list(missing))))
            for row in rows:
                if item := missing.pop(row['artifact'], None):
                    item.update(operationId=row['op_id'], turnUuid=row['turn_uuid'])
        result['items'] = [item for item in result['items'] if item['operationId'] not in hidden]
        # Don't claim an exact count for a partially read, visibility-filtered list.
        result['total'] = None if cursor or result['nextCursor'] else len(result['items'])


def _overview_apps(conn, params, associated):
    # The store's live, conversation-scoped ids are candidates, not evidence of a
    # visible delivery. Both presentation receipts and older final answers count.
    remaining = set(associated)
    if not remaining:
        return []
    # Walk this conversation's message index newest first. No tool bodies, no
    # library documents, and no further reads once each app has a visible source.
    rows = conn.execute('''SELECT o.op_id,o.turn_uuid,o.created_at_ms,o.payload_json
        FROM web_operations o INDEXED BY idx_web_operations_message_display
        WHERE o.conversation_uuid=:conv AND o.op_type IN ('user_message','assistant_message')
          AND o.op_type='assistant_message' AND o.internal_chat_id=:chat AND o.internal=0
          AND o.status='completed' AND instr(o.payload_json,'"presentations"')
          AND NOT EXISTS (SELECT 1 FROM web_hidden_operations h WHERE h.conversation_uuid=:conv AND h.op_id=o.op_id)
        ORDER BY o.display_seq DESC,o.id DESC''', params)
    apps = []
    for row in rows:
        try:
            payload = json.loads(row['payload_json'])
        except (ValueError, RecursionError):
            continue
        if (not isinstance(payload, dict) or payload.get('complete') is not True
                or any(payload.get(key) for key in ('hidden', 'internal', 'error', 'contextEdited'))
                or not isinstance(payload.get('presentations'), list)):
            continue
        # Same persisted inline display contract as innerApps/shell/answer.js.
        seen, titles = set(), {}
        for display in payload['presentations']:
            if (not isinstance(display, dict) or display.get('intent') != 'inline'
                    or type(display.get('version')) is not int or not 1 <= display['version'] < 2**53
                    or not all(isinstance(display.get(k), str) and display[k] for k in ('appId', 'snapshot', 'displayId'))
                    or display['displayId'] in seen):
                continue
            seen.add(display['displayId'])
            if display['appId'] in remaining:
                titles[display['appId']] = display.get('title')
        for app_id, title in titles.items():
            remaining.remove(app_id)
            apps.append(dict(appId=app_id, title=title if isinstance(title, str) else '', operationId=row['op_id'],
                             turnUuid=row['turn_uuid'], createdAt=row['created_at_ms'] // 1000))
        if not remaining:
            break
    return apps


def catalog(db, chat, workspace, history, group, q, cursor, limit, *, view=None, overview=False, associated=()):
    reader, params = _reader(db, chat, workspace, history)
    conn = reader.conn
    with reader.lock:
        if reader.version is None:
            conn.executescript(_SCHEMA)
            root = params['root']
            conv = params['conv']
            conn.create_function('fold', 1, str.casefold, deterministic=True)
            conn.create_function('basename', 1, lambda path: path.rsplit('/', 1)[-1], deterministic=True)
            conn.create_function('is_image', 2, is_image, deterministic=True)
            conn.create_function('can_open', 2, lambda path, kind: openable(Path(path), kind, workspace, conv),
                                 deterministic=True)
            conn.create_function('file_rank', 3, lambda *a: GROUPS.index(_group(root, *a)), deterministic=True)
            conn.create_function('delivery_rank', 3, lambda *a: ('', *GROUPS).index(_delivery_group(root, *a)) - 1,
                                 deterministic=True)
        with conn:
            conn.execute('BEGIN')
            version = conn.execute('PRAGMA main.data_version').fetchone()[0]
            scope = reader.scope
            if reader.version != version:
                scope = _sync(conn, params, workspace, scope)
            try:
                result = _page(conn, params, workspace, group, q, cursor, limit, view)
                if overview:
                    _overview_files(conn, params, result, cursor)
                    if not cursor:
                        result['apps'] = _overview_apps(conn, params, associated)
            except PageChanged:
                result = None  # Commit the refreshed TEMP index before replying with a conflict.
        reader.version, reader.scope = version, scope
        if result is None:
            raise PageChanged
        return result


def resolve(db, chat, workspace, history, rid, diff):
    reader, params = _reader(db, chat, workspace, history)
    conn = reader.conn
    with reader.lock, conn:
        if reader.version is None:
            conn.executescript(_SCHEMA)
        conn.execute('BEGIN')
        match = re.fullmatch(r'([fhr])([0-9]{1,18})\.[a-f0-9]{20}', rid)
        if match:
            found = _event(conn, params, workspace, match[1], int(match[2]), diff=diff)
        else:
            found = _delivery(conn, params, workspace, rid=rid)
        if found and found[0]['id'] == rid and found[0]['canOpen']:
            if match and match[1] == 'r':
                path = Path(found[1]['path'])
                info = regular(path)
                if not info or info.st_nlink != 1 or info.st_size != found[1]['size_bytes']:
                    return None
                found[1]['identity'] = record_identity(path, info)
            return found
    return None
