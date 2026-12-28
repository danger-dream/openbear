"""Main Web controller's lightweight, snapshot-only Present tool."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import stat
from html.parser import HTMLParser
from pathlib import Path

from jsonschema import Draft202012Validator

from app.conversation_files.catalog import openable
from app.conversation_files.paths import directories, identity, unchanged
from app.inner_apps.normalization import Problem as _Problem, normalize_view, validate_mapping
from app.inner_apps.store import digest, display_for, encode
from app.mcp.output import redact_text_secrets
from app.runtime.tool_result import ToolOutcome
from app.tools.base import ToolRegistry, current_tool_context

_VIEWS = ['breakdown', 'trend', 'compare', 'relation', 'html']
_ACTIONS = {
    'show': ('title summary view', 'html fields data finish'),
    'find': ('query', ''),
    'read': ('appId', 'version part cursor'),
    'open': ('appId', 'version'),
    'update': ('appId base', 'title summary view html fields data edits'),
}
_INLINE = 128 * 1024
_SAMPLE = 2 * 1024 * 1024
_HTML = 512 * 1024
_PAGE = 10000
_STRING = {'type': 'string', 'minLength': 1, 'pattern': r'\S'}
_VERSION = {'type': 'integer', 'minimum': 1, 'maximum': 2**53 - 1}
_SCHEMA = {
    'type': 'object', 'required': ['action'], 'additionalProperties': False,
    'properties': {
        'action': {'type': 'string', 'enum': list(_ACTIONS)},
        'title': {**_STRING, 'maxLength': 160}, 'summary': {**_STRING, 'maxLength': 1000},
        'query': {**_STRING, 'maxLength': 160}, 'appId': {**_STRING, 'maxLength': 128},
        'view': {'type': 'string', 'enum': [*_VIEWS, 'table']}, 'html': {**_STRING, 'maxLength': _HTML},
        'finish': {'type': 'boolean'}, 'fields': {'type': 'object'},
        'data': {'anyOf': [
            {'type': 'array', 'items': {'type': 'object'}},
            {'type': 'object', 'additionalProperties': False, 'minProperties': 1, 'maxProperties': 1,
             'properties': {'json': {'anyOf': [{'type': 'array', 'items': {}}, {'type': 'object'}]},
                            'path': _STRING, 'ref': _STRING}}],
            'description': '行数组或 {json:数组或对象} ≤128 KiB；大样本用 {path:本轮已登记的工作区 JSON 文件} 或 {ref:已有 dataRef}。'},
        'version': _VERSION, 'base': _VERSION,
        'part': {'type': 'string', 'enum': ['meta', 'source', 'data', 'state', 'sdk']},
        'cursor': {**_STRING, 'maxLength': 128},
        'edits': {'type': 'array', 'minItems': 1, 'maxItems': 32, 'items': {
            'type': 'object', 'required': ['old', 'new'], 'additionalProperties': False,
            'properties': {'old': {'type': 'string', 'minLength': 1}, 'new': {'type': 'string'}}}},
    },
}
_VALIDATOR = Draft202012Validator(_SCHEMA)
_DESCRIPTION = (
    '在对话中创建、打开和修改内应用。筛选、下钻、追查、试算或做可收藏的小工具用 show(title,summary,view,data?,fields?,html?)。一句能答或照抄原文直接回复。'
    'view="html" 可用自包含 HTML/CSS/JS 自由设计界面，传 html 源码，不联网、不引用外部资源、不用 localStorage。复杂原型、大段源码或后端用 Apps 草稿开发，保存后用 open 展示。'
    'summary 写独立可读的短结论；仅内置视图已完整答完可传 finish:true 申请结束，否则继续。'
    'table 混排文字和数字，fields.columns 可限定可见列；compare 用 label/metrics(指标列名数组)。breakdown 行用 label/value，层级加 id/parent；比较变化加 previous。单位和总容量放 fields.unit/total，勿把空闲计入已用。'
    'trend 用 time/value，单线省 series；日期 YYYY-MM-DD，时刻带时区，缺测 null。标准列名免映射，否则 fields 写列名；timeZone 默认 Asia/Shanghai。'
    'relation 用 data={json:{links:{入口:["网关"],网关:["订单","搜索"]}}} 或 nodes/edges，可点节点。'
    '简单试算用短 html，只需数值框、结果和计算函数：fields.inputs={n:"number"}，框 id=n，ob.calc(["n"],({n})=>{ /* n 为数值，空为 null；更新结果 */ }) 自动保存和同步选区。用同一个函数算各项，勿额外推演未给出的情景。'
    '用 fields.inputs={方案:"string",预算:"number"} 声明短文本和数值，ob.select({values:{方案:"A",预算:80}}) 供追问。'
    '已有应用先 find(query) 消歧，read(appId,version?,part?,cursor?)，open(appId,version?)。改原件 update(appId,base,summary,改动)，可只改 title 或 summary；改源码用唯一 old/new 片段 edits 或完整 html。'
)


def _size(value, limit, field):
    if len(encode(value).encode()) > limit:
        raise _Problem('too_large', field)


def _check_args(args):
    if 'libs' in args and args.get('action') in ('show', 'update'):
        # Older clients may echo the empty dependency list from read(meta).
        if args['libs'] not in ([], None):
            raise _Problem('dependency_missing', 'libs', '请使用自包含 HTML，无预装依赖。')
        args = {k: v for k, v in args.items() if k != 'libs'}
    error = next(_VALIDATOR.iter_errors(args), None)
    if error is not None:
        field = '.'.join(map(str, error.path)) or 'action'
        if field == 'data':
            raise _Problem('invalid_arguments', field, _SCHEMA['properties']['data']['description'])
        raise _Problem('invalid_fields' if field == 'fields' else 'invalid_arguments', field)
    action = args['action']
    required, optional = _ACTIONS[action]
    for key in required.split():
        if key not in args:
            raise _Problem('invalid_arguments', key)
    if 'finish' in args and action != 'show':
        raise _Problem('invalid_arguments', 'finish', '只有 show 内置视图可申请结束。')
    for key in args.keys() - {'action', *required.split(), *optional.split()}:
        raise _Problem('invalid_arguments', key)
    if args.get('summary', '').strip(' 。！!') in {'点击查看', '查看明细', '点击交互', '详见图表', '见下图'}:
        raise _Problem('invalid_arguments', 'summary', '请写已核实结论，或试算的条件与默认结果。')
    if action == 'update':
        if 'summary' not in args and args.keys() != {'action', 'appId', 'base', 'title'}:
            raise _Problem('invalid_arguments', 'summary', '可单独更改标题或摘要；改内容时请一并提供最新结论。')
        if {'edits', 'html'} <= args.keys():
            raise _Problem('invalid_arguments', 'edits', 'edits 与完整 html 不能同时传。')
    if action == 'show' and args['view'] == 'html' and 'html' not in args:
        raise _Problem('invalid_arguments', 'html')
    if isinstance(args.get('data'), list):
        args = {**args, 'data': {'json': args['data']}}
    if 'json' in args.get('data', {}):
        _size(args['data']['json'], _INLINE, 'data.json')
    if 'edits' in args:
        _size(args['edits'], 2 * _HTML, 'edits')
    for key in ('base', 'version'):
        if key in args and type(args[key]) is not int:
            raise _Problem('invalid_version', key)
    return {k: v.strip() if k in ('title', 'summary') else v for k, v in args.items()}


_PRIVATE = re.compile(r'^(?:password|passwd|token|(?:api|private)[_-]?key|authorization|cookie|secret|'
                      r'(?:access|refresh)[_-]?token|credentials?|密码|密钥|凭证)$', re.I)


def _check_public(value, field, depth=0):
    # The sandbox receives the entire sample, not just the mapped columns.
    # Refuse obvious credential material rather than silently changing it.
    if depth > 32:
        raise _Problem('too_large', field, 'JSON 嵌套过深。')
    if isinstance(value, dict):
        for key, item in value.items():
            if _PRIVATE.fullmatch(key) and isinstance(item, (str, dict, list)) and item:
                raise _Problem('permission_required', field, '展示数据不得包含凭证。')
            _check_public(item, field, depth + 1)
    elif isinstance(value, list):
        for item in value:
            _check_public(item, field, depth + 1)
    elif isinstance(value, str) and (redact_text_secrets(value) != value or 'PRIVATE KEY-----' in value):
        raise _Problem('permission_required', field, '展示数据不得包含凭证。')


class _Page(HTMLParser):
    """Early compatibility feedback only. The opaque frame and CSP enforce isolation."""
    _script = re.compile(r'''\b(?:localStorage|sessionStorage|XMLHttpRequest|WebSocket|EventSource)\b|'''
                         r'''\b(?:fetch|sendBeacon)\s*\(|\bimport\s*(?:\(|['"{*]|\w+\s+from\b)''')
    _css = re.compile(r'''@import\b|url\(\s*['"]?([^'"\s)]+)''', re.I)

    @staticmethod
    def _unsupported():
        raise _Problem('dependency_missing', 'html', '请内联 HTML/CSS/JS，不使用外部资源、网络或 localStorage；状态用 ob.state.get()/set(obj)。')

    def _check_css(self, text):
        for match in self._css.finditer(text):
            if not (match[1] or '').lower().startswith(('#', 'data:')):
                self._unsupported()

    def handle_starttag(self, tag, attrs):
        if tag == 'script':
            self.json_data = dict(attrs).get('type') == 'application/json'
        for key, value in attrs:
            value = (value or '').strip()
            if key == 'style':
                self._check_css(value)
            elif key.startswith('on') and self._script.search(value):
                self._unsupported()
            elif key in ('href', 'xlink:href', 'src', 'poster', 'action', 'formaction', 'srcset') or (
                    tag == 'object' and key == 'data'):
                if tag == 'script' or (value and not value.lower().startswith(('#', 'data:'))):
                    self._unsupported()

    def handle_data(self, data):
        if self.cdata_elem == 'script' and not self.json_data and self._script.search(data):
            self._unsupported()
        if self.cdata_elem == 'style':
            self._check_css(data)


def _check_page(html, fields):
    parser = _Page()
    try:
        parser.feed(html)
        parser.close()
        if parser.cdata_elem:
            raise _Problem('invalid_arguments', 'html', '请补全 script 或 style 结束标签。')
    except (AssertionError, RecursionError):
        raise _Problem('invalid_arguments', 'html') from None
    inputs = fields.get('inputs', {})
    if not isinstance(inputs, dict) or len(inputs) > 12 or any(
            not re.fullmatch(r'[\w.-]{1,40}', key) or kind not in ('number', 'boolean', 'string')
            for key, kind in inputs.items()):
        raise _Problem('invalid_fields', 'fields.inputs', '最多声明 12 个输入，如 {方案:"string",预算:"number"}。')


def validate_doc(doc):
    """Validate the resolved projection, including imported/draft data, not execution grants."""
    if not isinstance(doc, dict):
        raise ValueError('invalid_doc')
    for key, limit in [('title', 160), ('summary', 1000)]:
        if not isinstance(doc.get(key), str) or not doc[key].strip() or len(doc[key]) > limit:
            raise _Problem('invalid_arguments', key)
        _check_public(doc[key], key)
    view, data, fields = doc.get('view'), doc.get('data', {}), doc.get('fields', {})
    if view not in _VIEWS:
        raise _Problem('unsupported', 'view')
    if not isinstance(data, (dict, list)):
        raise _Problem('missing_data', 'data')
    if not isinstance(fields, dict):
        raise _Problem('invalid_fields', 'fields')
    _size(data, _SAMPLE, 'data')
    _size(fields, 8192, 'fields')
    _check_public(data, 'data')
    _check_public(fields, 'fields')
    if doc.get('libs') not in (None, []):
        raise _Problem('dependency_missing', 'libs', '当前没有可选的预装库，请使用原生网页或通用视图。')
    html = doc.get('html', '')
    if not isinstance(html, str) or bool(html.strip()) != (view == 'html'):
        raise _Problem('invalid_arguments', 'html', '仅自定义网页需要 html，且不可为空。')
    if len(html.encode()) > _HTML:
        raise _Problem('too_large', 'html')
    if view == 'html':
        _check_page(html, fields)
    else:
        validate_mapping(view, data, fields)
    manifest, files = doc.get('manifest', {}), doc.get('files', {})
    if (not isinstance(manifest, dict) or not isinstance(manifest.get('actions', []), list)
            or not isinstance(manifest.get('resources', {}), dict)):
        raise ValueError('invalid_manifest')
    if not isinstance(files, dict) or len(files) > 256:
        raise ValueError('invalid_files')
    for key, value in files.items():
        if (not isinstance(key, str) or len(key) > 512 or '\\' in key or ':' in key or '\0' in key
                or set(key.split('/')) & {'', '.', '..'} or not isinstance(value, str)):
            raise ValueError('invalid_files')
    _size(manifest, 256 * 1024, 'manifest')
    _size(files, 8 * 1024 * 1024, 'files')
    return doc


def _read_file(path, recorded, sha):
    try:
        if path.resolve(strict=True) != path or not stat.S_ISREG(path.lstat().st_mode):
            raise _Problem('permission_required', 'data.path')
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            before = os.fstat(fd)
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not unchanged(before, recorded):
                raise _Problem('permission_required', 'data.path')
            if before.st_size > _SAMPLE:
                raise _Problem('too_large', 'data.path')
            buf = stream.read(_SAMPLE + 1)
            if (len(buf) != before.st_size or identity(before) != identity(os.fstat(fd))
                    or (sha and hashlib.sha256(buf).hexdigest() != sha)):
                raise _Problem('permission_required', 'data.path')
    except (OSError, RuntimeError):
        raise _Problem('permission_required', 'data.path') from None
    try:
        return json.loads(buf.decode('utf-8-sig'))
    except (ValueError, RecursionError):
        raise _Problem('invalid_json', 'data.path') from None


async def _path_data(reg, service, ctx, value):
    # A project-relative path alone is not a capability. Only an observed output
    # of this conversation + root turn is eligible. Do not persist the locator.
    ws = Path(service.workspace).absolute()
    for key, directory in directories(ws, ctx.conversation_uuid).items():
        value = value.replace('${' + key + '}', str(directory)).replace('$' + key + '/', str(directory) + '/')
    path = ws / value.removeprefix('workspace/')
    denied = _Problem('permission_required', 'data.path', '请先在本轮将 JSON 写入 $OPENBEAR_OUTPUT_DIR 或通过 Bash.outputFiles 登记。')
    if (not reg.conversation_files or Path(reg.conversation_files[1]).absolute() != ws
            or not path.is_relative_to(ws) or path.suffix.lower() != '.json'
            or any(k.startswith('.') for k in path.relative_to(ws).parts)
            or not openable(path, 'declared', ws, ctx.conversation_uuid)):
        raise denied
    db = reg.conversation_files[0]
    rows = await db.conn.execute_fetchall('''SELECT identity,sha256 FROM conversation_files
        WHERE conversation_uuid=? AND turn_uuid=? AND path=?
        AND kind IN ('write','edit','output','temporary','declared','download') ORDER BY id DESC LIMIT 1''',
        (ctx.conversation_uuid, ctx.run_root_turn_uuid or ctx.turn_uuid, str(path)))
    if not rows:
        raise denied
    return await asyncio.to_thread(_read_file, path, *rows[0])


def _ref(doc):
    return f"snapshot:{doc['appId']}:{doc['version']}:{doc['snapshot']}"


def _from_ref(store, value):
    match = re.fullmatch(r'snapshot:(app_[0-9a-f]{32}):([1-9][0-9]{0,15}):(s_[0-9a-f]{32})', value)
    if match:
        try:
            doc = store.get(match[1], int(match[2]))
        except ValueError:
            pass
        else:
            if _ref(doc) == value:
                return doc['data'], (doc['appId'], doc['version'], doc['snapshot'])
    raise _Problem('binding_missing', 'data.ref', '请用 read 返回的完整 dataRef，不能引用未登记结果或已删除应用。')


def _rows(doc):
    data = doc['data']
    if doc['view'] == 'relation':
        return len(data['nodes'])
    return len(data) if isinstance(data, list) else int(bool(data))


def _find(store, query, conversation):
    links = set(store.associated(conversation))
    apps = store.list(query)
    query = query.casefold()
    apps.sort(key=lambda d: (d['title'].casefold() == query, query in d['title'].casefold(),
                             d['appId'] in links, d['starred']), reverse=True)
    keys = ('appId', 'title', 'version', 'updatedAt', 'starred')
    return {'apps': [{k: d[k] for k in keys} | {'summary': d['summary'][:180], 'here': d['appId'] in links}
                     for d in apps[:10]], 'total': len(apps)}


def _view_script(name):
    web = Path(__file__).resolve().parents[2] / 'web'
    source = web / 'src' if name == 'tableValues' else web / 'src/innerApps/render'
    for root in (source, web / 'dist/inner-apps'):
        try:
            return (root / (name + '.js')).read_text(encoding='utf-8').replace('export ', '')
        except OSError:
            continue
    raise _Problem('dependency_missing', 'source', '未安装通用视图源文件；可直接更新字段或提交完整 HTML。')


def _source(doc):
    if doc['view'] == 'html':
        return doc['html']
    view = doc['view']
    if view not in _VIEWS:
        raise _Problem('unsupported', 'view')
    # Use the *same* closure-free functions as the Vue mount/offline export.
    # Only host-owned asset names are accepted. Never splice data into script.
    mixed = view == 'compare' and 'columns' in doc['fields']
    code = '\n'.join(_view_script(name) for name in (view, 'chart', 'styles'))
    if mixed:
        code += '\n' + _view_script('tableValues')
    parser = ', parseCellValue' if mixed else ''
    fields = encode(doc['fields']).replace('<', r'\u003c')
    return (f'<div id="plot"></div>\n<script type="application/json" id="mapping">{fields}</script>\n'
            f'<script>\n{code}\nmountChart(document.getElementById("plot"), {view}, chartCss, '
            'JSON.parse(document.getElementById("mapping").textContent), ob.data, ob.state.get() || {}, '
            f'value => ob.select(value), state => ob.state.set(state){parser});\n</script>')


def _page(doc, part, value, cursor):
    # A cursor can't silently move to a newer revision, or another result type.
    prefix = digest([doc['appId'], doc['version'], part, value if part != 'data' else ''])[:20] + ':'
    if cursor and (not cursor.startswith(prefix) or not cursor[len(prefix):].isascii()
                   or not cursor[len(prefix):].isdecimal()):
        raise _Problem('invalid_cursor', 'cursor')
    start = int(cursor[len(prefix):]) if cursor else 0
    if part == 'data' and isinstance(value, list) and all(len(encode(row)) < _PAGE for row in value):
        end, size = start, 0
        for row in value[start:start + 50]:
            size += len(encode(row)) + 1
            if size > _PAGE:
                break
            end += 1
        page = {part: value[start:end]}
    else:
        if part != 'source':
            raw = encode(value)
            if not cursor and len(raw) <= _PAGE:
                return {part: value, 'nextCursor': None}
            value = raw
        end = min(start + _PAGE, len(value))
        while len(encode(value[start:end])) > _PAGE + 2:
            end = (start + end) // 2
        page = {part: value[start:end]}
        if part != 'source':
            page['encoding'] = 'json-fragment'
    if cursor and start >= len(value):
        raise _Problem('invalid_cursor', 'cursor')
    page['nextCursor'] = prefix + str(end) if end < len(value) else None
    return page


def _read(store, args):
    doc = store.get(args['appId'], args.get('version'))
    part, cursor = args.get('part', 'meta'), args.get('cursor')
    result = {k: doc[k] for k in ('appId', 'version', 'snapshot', 'view', 'latest')}
    result.update(rows=_rows(doc), part=part, dataRef=_ref(doc))
    if part in ('sdk', 'meta') and cursor:
        raise _Problem('invalid_cursor', 'cursor')
    if part == 'sdk':
        result.update(libs=[], sdk=['ob.data', 'ob.state.get()', 'ob.state.set(value)',
                                    'ob.select({label,indices?,values?})', "ob.ask({text,mode:'fill'|'submit'})",
                                    'ob.onContext(fn)', 'ob.call(name,args) 仅当前已授权操作',
                                    'ob.watch(runId,after,fn)'])
    elif part == 'meta':
        result.update({k: doc[k] for k in ('title', 'summary', 'fields', 'libs', 'trusted', 'updatedAt',
                                           'snapshotSource', 'sampledAt')})
    else:
        if part == 'source':
            value = _source(doc)
            result['generated'] = doc['view'] != 'html'
            if result['generated']:
                result['hint'] = '在此源码上提交 edits 将转成自定义 HTML；只调整数据映射可直接 update fields。'
        elif part == 'state':
            if doc['latest'] != doc['version']:
                raise _Problem('unsupported', 'version', '旧版不提供当前视图状态。')
            value = store.get_state(doc['appId'], 'view', {})
            _check_public(value, 'state')
        else:
            value = doc['data']
            _check_public(value, 'data')
            sample = value[0] if isinstance(value, list) and value else value
            if isinstance(sample, dict):
                result['columns'] = [k[:64] for k in list(sample)[:40]]
            result.update(sampledAt=doc['sampledAt'], snapshotSource=doc['snapshotSource'])
        result.update(_page(doc, part, value, cursor))
    return result


def _edit(source, edits):
    # Resolve every span against the same immutable source. An earlier edit must
    # not introduce a later match, mask ambiguity or move an overlapping range.
    spans = []
    for change in edits:
        old = change['old']
        start = source.find(old)
        if start < 0 or source.find(old, start + 1) >= 0:
            raise _Problem('edit_not_unique', 'edits')
        spans.append((start, start + len(old), change['new']))
    out, pos = [], 0
    for start, end, new in sorted(spans):
        if start < pos:
            raise _Problem('edit_not_unique', 'edits')
        out.extend([source[pos:start], new])
        pos = end
    out.append(source[pos:])
    return ''.join(out)


def _save(store, args, receipt, sample):
    app_id, base = args.get('appId'), args.get('base')
    previous = store.get(app_id) if app_id else {}
    if previous and previous['latest'] != base:
        raise _Problem('version_conflict', 'base', currentVersion=previous['latest'])
    doc = {**previous, **{k: args[k] for k in ('title', 'summary', 'fields', 'view', 'html') if k in args}}
    if 'edits' in args:
        if 'view' in args:
            raise _Problem('invalid_arguments', 'view')
        doc['html'] = _edit(_source(previous), args['edits'])
        doc['view'] = 'html'
    elif 'html' in args:
        if 'view' not in args:
            doc['view'] = 'html'
    elif doc['view'] != 'html':
        doc['html'] = ''
    source = next(iter(args.get('data', {})), '')
    if source:
        doc['data'] = sample
    if not previous or args.keys() & {'view', 'fields', 'data', 'html', 'edits'}:
        same_table = doc['view'] == 'table' and previous.get('view') == 'compare' and 'columns' in previous['fields']
        if not same_table and doc['view'] != previous.get('view') and 'fields' not in args and doc['view'] != 'html':
            doc['fields'] = {}
        doc['view'], doc['data'], doc['fields'] = normalize_view(
            doc['view'], doc.get('data', {}), doc.get('fields', {}))
    if previous and all(encode(doc.get(k)) == encode(previous.get(k))
                        for k in ('title', 'summary', 'fields', 'view', 'html', 'data')):
        raise _Problem('no_changes', 'base', '提交的内容与当前版本相同。')
    if doc.get('html') and doc.get('files') and doc['html'] != previous.get('html'):
        entry = doc['manifest'].get('entry', 'index.html')
        if isinstance(entry, str) and entry.lower().endswith(('.html', '.htm')) and entry in doc['files']:
            doc['files'][entry] = doc['html']
    validate_doc(doc)
    return store.save(doc, app_id=app_id, base=base, data_source=source, **receipt)


def _update_warnings(store, doc):
    previous = store.get(doc['appId'], doc['version'] - 1)
    old, new = previous['fields'], doc['fields']
    if previous['view'] != doc['view']:
        return ['视图类型已改变，请核对选区和输入。']
    if (any(old[k] != new.get(k) for k in ('id', 'parent', 'label', 'value', 'time', 'series', 'previous') if k in old)
            or (doc['view'] == 'compare' and any(not set(old.get(k, [])) <= set(new.get(k, []))
                                                  for k in ('metrics', 'columns')))):
        return ['原字段已删除或重新映射，请核对选区。']
    return []


_ERRORS = {
    'binding_missing': ('data.ref', '请重新 read 数据快照。'),
    'store_unavailable': ('action', '应用库暂不可用。'),
    'invalid_arguments': ('action', '请检查该动作的必需参数和允许字段。'),
    'invalid_version': ('version', '版本号应为正整数。'),
    'invalid_fields': ('fields', '请核对字段名、单位、类型与记录。'),
    'missing_data': ('data', '缺少可用数据；有证据再展示。'),
    'invalid_json': ('data', '请提供有效的 UTF-8 JSON 数组或对象，不能含非有限数值。'),
    'too_large': ('data', '请先聚合数据（单个样本上限 2 MiB，通用视图最多 10000 行，内联 128 KiB）。'),
    'not_found': ('appId', '未找到应用或应用已删除，请重新 find。'),
    'version_not_found': ('version', '该版本不存在，请核对版本号。'),
    'version_conflict': ('base', '请 read 当前版，合并后基于新版本提交。'),
    'edit_not_unique': ('edits', '请 read source，使用唯一、不重叠的原文片段。'),
    'request_conflict': ('action', '同一调用标识不能改变请求内容。'),
    'invalid_cursor': ('cursor', '请使用同一版本同一 part 返回的 nextCursor。'),
    'permission_required': ('action', '当前来源或文件不在允许范围内。'),
    'unsupported': ('view', '请改用支持的视图或文字说明。'),
    'queue_failed': ('action', '已保留应用，但没有确认本轮挂载。请重新 open。'),
    'internal_error': ('action', '暂时无法完成；请用文字交付已知结论。'),
}


async def _dispatch(reg, service, args):
    ctx = current_tool_context()
    turn = ctx.run_root_turn_uuid or ctx.turn_uuid
    if (ctx.source != 'web' or not ctx.conversation_uuid or ctx.agent_session_uuid or ctx.agent_key
            or ctx.task_uuid or ctx.webhook_assignment_id or not turn):
        raise _Problem('permission_required')
    args = await asyncio.to_thread(_check_args, args)
    store = await asyncio.to_thread(lambda: service.store)
    action = args['action']
    if action == 'find':
        return await asyncio.to_thread(_find, store, args['query'].strip(), ctx.conversation_uuid)
    if action == 'read':
        return await asyncio.to_thread(_read, store, args)
    if not ctx.tool_call_id:
        raise _Problem('permission_required')
    request = 'present:' + digest([ctx.conversation_uuid, turn, ctx.execution_id or ctx.tool_call_id])
    fingerprint = await asyncio.to_thread(digest, args)
    receipt = dict(request_id=request, fingerprint=fingerprint, conversation=ctx.conversation_uuid,
                   delivery_turn=turn if ctx.publish_presentation else '')
    if action == 'open':
        doc = await asyncio.to_thread(store.open, args['appId'], args.get('version'), **receipt)
    else:
        doc = await asyncio.to_thread(store.replay, request, fingerprint)
        if doc is None:
            data = args.get('data', {})
            if 'path' in data:
                sample = await _path_data(reg, service, ctx, data['path'])
            elif 'ref' in data:
                sample, receipt['sample_ref'] = await asyncio.to_thread(_from_ref, store, data['ref'])
            else:
                sample = data.get('json')
            try:
                doc = await asyncio.to_thread(_save, store, args, receipt, sample)
            except ValueError as error:
                if str(error) != 'version_conflict':
                    raise
                doc = await asyncio.to_thread(store.replay, request, fingerprint)
                if doc is None:
                    current = await asyncio.to_thread(store.get, args['appId'])
                    raise _Problem('version_conflict', 'base', currentVersion=current['version']) from None
    warnings = await asyncio.to_thread(_update_warnings, store, doc) if action == 'update' else []
    display = display_for(doc)
    try:
        await service.queue(ctx, display)
    except Exception:
        raise _Problem('queue_failed', appId=doc['appId'], version=doc['version']) from None
    result = {**display, 'delivery': 'queued', 'render': 'not_seen', 'rows': _rows(doc),
              'dataRef': _ref(doc), 'warnings': warnings}
    # Requesting a shortcut is optional. An ineligible display is still a valid answer part.
    if args.get('finish') is True and doc['view'] != 'html':
        result['finish'] = True
    return result


def register_present(reg: ToolRegistry, service):
    async def handler(args):
        try:
            result = await _dispatch(reg, service, args)
            effect = 'reported' if 'delivery' in result else 'not_started'
            return ToolOutcome(encode({'ok': True, **result}), 'completed', effect, business_success=True)
        except Exception as exc:
            # Never return untrusted input, host paths, sqlite errors or script bodies on failure.
            if isinstance(exc, _Problem):
                problem = exc
            elif isinstance(exc, ValueError) and str(exc) in _ERRORS:
                problem = _Problem(str(exc))
            else:
                problem = _Problem('internal_error')
            code = str(problem)
            field, hint = _ERRORS.get(code, _ERRORS['invalid_arguments'])
            failed = {'ok': False, 'code': code, 'field': problem.field or field,
                      'hint': problem.hint or hint, 'retryable': code not in {
                          'permission_required', 'request_conflict', 'not_found', 'internal_error'}, **problem.details}
            status = 'denied' if code == 'permission_required' else 'failed'
            effect = 'reported' if code == 'queue_failed' else 'unknown' if code == 'internal_error' else 'not_started'
            return ToolOutcome(encode(failed), status, effect, business_success=False)

    reg.add('Present', _DESCRIPTION, _SCHEMA, handler, visibility={'main'}, effect_scope='conversation')
