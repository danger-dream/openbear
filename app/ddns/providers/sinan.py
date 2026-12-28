"""司南 API v1：令牌和接口地址都在司南「域名管理」页的「API 令牌」里。

一条记录指某个名字和类型在「默认」线路上的全部固定值，写入时整组替换，没有记录 ID。
分了线路或绑定入口池的记录只能在司南面板里改，接口会拒绝。
"""
from __future__ import annotations

from app.ddns.providers.base import Caps, Field, Provider, ProviderError, Record, register

DEFAULT_TTL = 60


@register
class Sinan(Provider):
    type = 'sinan'
    name = '司南'
    tier = 'A'
    fields = (
        Field('endpoint', '接口地址', hint='司南「域名管理」页「API 令牌」里显示的接口地址，例如 http://10.0.0.1:19531/api/v1'),
        Field('token', 'API 令牌', 'password', hint='在司南「域名管理」页生成，只显示一次'),
    )
    caps = Caps(by_id=False, multi=False, ttl_min=1, rrset=True)

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.base = (self.settings.get('endpoint') or self.creds['endpoint']).strip().rstrip('/')
        if not self.base.startswith(('http://', 'https://')):
            raise ProviderError('bad_request', '接口地址要以 http:// 或 https:// 开头')

    def http_error(self, response, message=''):
        try:
            message = message or str(response.json().get('error') or '')
        except (ValueError, AttributeError):
            pass
        if response.status_code == 404:
            return ProviderError('zone_not_found', message or '这个域名没有托管在司南', status=404)
        return super().http_error(response, message)

    async def _api(self, method, path, **kwargs):
        headers = {'Authorization': 'Bearer ' + self.creds['token'], 'Accept': 'application/json'}
        return self.json(await self.request(method, path, headers=headers, **kwargs))

    async def zones(self):
        return sorted(z['name'].lower() for z in (await self._api('GET', '/zones')).get('zones') or [])

    async def records(self, zone, name, rtype):
        found = (await self._api('GET', f'/zones/{zone}/records', params={'name': name, 'type': rtype})).get('records') or []
        out = []
        for item in found:
            if item.get('name', '').lower() != name or item.get('type') != rtype:
                continue
            if not item.get('editable'):
                raise ProviderError('unsupported', f'{name} 在司南里分了线路或绑定了入口池，只能在司南面板里改')
            if item.get('values'):
                out.append(Record('', name, rtype, ','.join(item['values']), item.get('ttl')))
        return out

    async def _put(self, zone, name, rtype, value, ttl):
        body = {'name': name, 'type': rtype, 'values': value.split(','), 'ttl': ttl or DEFAULT_TTL}
        await self._api('PUT', f'/zones/{zone}/records', json=body)
        return Record('', name, rtype, value, body['ttl'])

    async def create(self, zone, name, rtype, value, ttl, opts):
        return await self._put(zone, name, rtype, value, self.ttl_for(ttl))

    async def update(self, zone, record, value, ttl, opts):
        return await self._put(zone, record.name, record.type, value, self.ttl_for(ttl) or record.ttl)

    async def delete(self, zone, record):
        await self._api('DELETE', f'/zones/{zone}/records', params={'name': record.name, 'type': record.type})
