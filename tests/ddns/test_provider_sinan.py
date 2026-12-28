import pytest

from app.ddns.providers import get
from app.ddns.providers.base import ProviderError, Record
from tests.ddns.fakeapi import FakeAPI

BASE = r'http://10\.0\.0\.1:19531/api/v1'
HOME = {'name': 'home.example.com', 'host': 'home', 'type': 'A', 'ttl': 60, 'values': ['192.0.2.42'], 'editable': True}


def provider(api, **creds):
    return get('sinan')({'endpoint': 'http://10.0.0.1:19531/api/v1/', 'token': 'sn_tok', **creds}, client=api.client())


def test_metadata_and_endpoint_required():
    cls = get('sinan')
    assert cls.tier == 'A' and cls.caps.rrset and not cls.caps.by_id
    with pytest.raises(ProviderError) as exc:
        cls({'endpoint': '10.0.0.1:19531/api/v1', 'token': 'x'})
    assert exc.value.code == 'bad_request'


async def test_zones_with_bearer():
    api = FakeAPI().on('GET', BASE + '/zones', json={'zones': [{'name': 'example.org', 'records': 20}, {'name': 'example.com', 'records': 12}]})
    assert (await provider(api).check())['zones'] == ['example.com', 'example.org']
    assert api.calls()[0].headers['Authorization'] == 'Bearer sn_tok'


async def test_records_read_the_default_line():
    api = FakeAPI().on('GET', BASE + r'/zones/example\.com/records.*', json={'records': [HOME]})
    found = await provider(api).records('example.com', 'home.example.com', 'A')
    assert [(r.id, r.value, r.ttl) for r in found] == [('', '192.0.2.42', 60)]
    assert dict(api.calls()[0].url.params) == {'name': 'home.example.com', 'type': 'A'}


async def test_records_with_lines_are_refused():
    api = FakeAPI().on('GET', BASE + r'/zones/example\.org/records.*', json={'records': [{**HOME, 'name': 'www.example.org', 'editable': False}]})
    with pytest.raises(ProviderError) as exc:
        await provider(api).records('example.org', 'www.example.org', 'A')
    assert exc.value.code == 'unsupported' and exc.value.permanent


async def test_create_update_delete():
    api = (FakeAPI().on('PUT', BASE + r'/zones/example\.com/records', json={'changed': True})
           .on('DELETE', BASE + r'/zones/example\.com/records.*', json={'changed': True}))
    p = provider(api)
    created = await p.create('example.com', 'home.example.com', 'A', '203.0.113.5', None, {})
    assert created.value == '203.0.113.5' and created.ttl == 60
    await p.update('example.com', Record('', 'home.example.com', 'A', '203.0.113.5', 300), '203.0.113.9', None, {})
    assert [FakeAPI.body(c) for c in api.calls('PUT')] == [
        {'name': 'home.example.com', 'type': 'A', 'values': ['203.0.113.5'], 'ttl': 60},
        {'name': 'home.example.com', 'type': 'A', 'values': ['203.0.113.9'], 'ttl': 300},
    ]
    await p.delete('example.com', Record('', 'home.example.com', 'A', '203.0.113.9'))
    assert dict(api.calls('DELETE')[0].url.params) == {'name': 'home.example.com', 'type': 'A'}


async def test_errors_carry_sinan_message():
    api = (FakeAPI().on('GET', BASE + '/zones', status=401, json={'error': '令牌无效或已删除'})
           .on('GET', BASE + r'/zones/nope\.de/records.*', status=404, json={'error': '这个域名没有托管在司南'}))
    with pytest.raises(ProviderError) as exc:
        await provider(api).zones()
    assert exc.value.code == 'auth_failed' and '令牌' in exc.value.message
    with pytest.raises(ProviderError) as exc:
        await provider(api).records('nope.de', 'a.nope.de', 'A')
    assert exc.value.code == 'zone_not_found'
