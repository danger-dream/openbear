"""The public entry never uses an owner's login or the owner dispatcher."""
import asyncio
import sqlite3

from aiohttp import web

from .service import client_doc

_VISITOR_PAGE = '''<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>访客视图</title><link rel="icon" href="data:,">
<link rel="stylesheet" href="./inner-app-share.css">
<script type="module" src="./inner-app-share.js"></script></head><body><div id="app"></div></body></html>'''
_VISITOR_FILES = {'/inner-app-share.js': 'guest.js', '/inner-app-share.css': 'guest.css'}

_MESSAGES = {
    'resume_unavailable': '原版本或断点不可用，未恢复任务', 'request_conflict': '参数与上一次请求不一致，请核对原始输入',
    'resident_conflict': '此应用已经常驻或运行名额已满', 'resident_unsupported': '仅支持可信且无资源绑定的常驻操作',
    'private_material': '应用文件中可能含有私人信息，请清理后再导出',
    'not_found': '应用已删除或不存在', 'version_not_found': '找不到这个版本',
    'version_conflict': '应用已在其他位置更新，请重新打开后再试',
    'binding_missing': '请先在内应用资源设置中绑定所需资源',
    'permission_required': '此操作需要单独授权或信任应用',
    'permission_changed': '授权范围发生变化，请重新选择', 'no_sample': '暂时没有可用的机器采样',
    'invalid_input': '输入与操作定义不符', 'invalid_resource': '请检查资源类型和绑定',
    'unsupported': '此环境暂不支持该操作', 'too_large': '内容过大，请缩小范围',
    'restricted_unavailable': '没有可用的隔离执行器，仅可使用已保存的内容',
    'executor_unavailable': '后台执行器不可用，已保留上次结果',
    'invalid_table': '请使用列名不重复、至少有一列完整的普通表格',
    'invalid_fields': '表格包含不支持的列名或单元格，未保存',
    'selection_expired': '选区已过期，请在应用中重新选择',
}


def failure(exc):
    code = str(exc)
    if len(code) > 70 or not code.isidentifier() or not code.isascii():
        code = 'invalid_request'
    status = 409 if code.endswith('conflict') else 422
    return web.json_response({'code': code, 'message': _MESSAGES.get(code, '操作未完成，请检查应用版本、资源及输入')},
                             status=status, headers={'Cache-Control': 'no-store'})


async def package(service, request, mode):
    blob = await request.content.readexactly(request.content_length) if request.content_length else b''
    if mode == 'inspect':
        return await asyncio.to_thread(service.studio.inspect_package, blob)
    if mode != 'install' or request.headers.get('X-App-Install') != 'confirm':
        raise ValueError('invalid_request')
    async with service._guard:
        package_id = request.headers.get('X-App-Package')
        if not package_id:
            raise ValueError('invalid_request')
        result = await asyncio.to_thread(service.studio.install, blob, {'packageId': package_id})
        return {'doc': client_doc(result['doc'])}


def install(app, host):
    from app.web_console.core import _WEB_SESSION_KEY

    def visitor_file(name):
        return host._web_dist_dir() / 'inner-apps' / name

    async def owner(request):
        service = getattr(host, 'inner_apps', None)
        if not service:
            raise web.HTTPServiceUnavailable()
        session = request.get(_WEB_SESSION_KEY)
        if not session or session.chat_id != service.resources.owner:
            raise web.HTTPForbidden()
        try:
            if request.content_type == 'application/octet-stream':
                if not request.content_length or request.content_length > 16 << 20:
                    raise ValueError('too_large')
                result = await package(service, request, request.query.get('package'))
            elif request.content_type == 'application/json':
                params = await request.json()
                if not isinstance(params, dict) or not isinstance(params.get('action'), str):
                    raise ValueError('invalid_request')
                action = params.pop('action')
                if action == 'export':
                    data = await asyncio.to_thread(service.studio.export, params)
                    return web.FileResponse(data['path'], headers={'Cache-Control': 'no-store',
                        'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff'})
                prefix = ''
                if action == 'share_create' and host._auth_mode() == 'gateway':
                    prefix = '/i/' + host.managed_runtime.settings.instance_id
                    if (request.headers.get('X-OpenBear-Guest-Prefix') != prefix
                            or not all(visitor_file(f).is_file() for f in _VISITOR_FILES.values())):
                        return web.json_response({'code': 'gateway_share_unavailable',
                            'message': '请先更新接入网关和实例的网页资源，再创建分享链接。'},
                            status=409, headers={'Cache-Control': 'no-store'})
                result = await service.owner(action, params)
                if prefix:
                    result['path'] = prefix + result['path']
            else:
                raise web.HTTPUnsupportedMediaType()
            return web.json_response(result, headers={'Cache-Control': 'no-store'})
        except (KeyError, TypeError, ValueError, OverflowError, sqlite3.Error, OSError, asyncio.IncompleteReadError) as exc:
            return failure(exc)

    async def guest_asset(request):
        from app.web_console.compression import AssetResponse
        if host._auth_mode() != 'gateway':
            raise web.HTTPNotFound()
        path = visitor_file(_VISITOR_FILES[request.path])
        if path.is_symlink() or not path.is_file():
            raise web.HTTPNotFound()
        return AssetResponse(path, headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})

    async def guest_page(request):
        if host._auth_mode() == 'gateway':
            response = web.Response(text=_VISITOR_PAGE, content_type='text/html', headers={'Cache-Control': 'no-store'})
        else:
            response = await host.handle_index(request)
        response.headers.update({'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
                                 'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'none'"})
        return response

    async def guest(request):
        service = getattr(host, 'inner_apps', None)
        if not service or not host._origin_allowed(request):
            raise web.HTTPForbidden()
        if request.content_type != 'application/json':
            raise web.HTTPUnsupportedMediaType()
        try:
            return await service.shares.guest(request)
        except (TypeError, ValueError, KeyError, OverflowError) as exc:
            return failure(exc)

    app.router.add_post('/api/inner-apps', owner)
    app.router.add_post('/api/inner-app-guest', guest, name='inner-app-guest')
    app.router.add_get('/inner-app-share', guest_page, name='inner-app-share')
    for path in _VISITOR_FILES:
        app.router.add_get(path, guest_asset, name='inner-app-guest-' + path.rsplit('.', 1)[-1])
