from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from app.instances.contracts import InstanceError
from app.servers import mesh_config, mesh_model, native_desktop
from app.servers.service import DEFAULT_STUN, ServerService, clean_stun_servers
from tests.test_servers import api, env, shipped  # noqa: F401
from tests.test_webhooks_backend import env as base_env  # noqa: F401


def _fact(name='node', ipv4='198.51.100.10', online=True, platform='linux'):
    return {
        'name': name, 'listed': True, 'enrolled': True, 'online': online,
        'caps': {'exec': True}, 'features': frozenset({'mesh.turn'}), 'incompatible': '',
        'platform': platform, 'front': {}, 'region': 'US', 'ipv4': ipv4,
        'publicKey': 'A' * 43 + '=', 'controlKey': 'B' * 43 + '=',
        'signKey': 'C' * 43 + '=', 'e2eKey': 'D' * 43 + '=',
        'tls': {}, 'addresses': [], 'configSchemas': mesh_config.SCHEMA, 'dataFeatures': frozenset(),
    }


def _member(sid, idx, role='relay', udp=51999, stun=False, public_endpoint='', public_ports=None, announce=True):
    m = {
        'serverId': sid, 'role': role, 'address': f'100.96.0.{idx}',
        'controlAddress': f'100.96.255.{idx}',
        'publicEndpoint': public_endpoint,
        'listen': {'udp': udp, 'tcp': 52000 if role == 'relay' else 0, 'tls': 0},
        'tags': [], 'gateway': None, 'uploadLimitMbps': None,
        'entry': {'mode': 'upstreams', 'autoReturn': True, 'candidates': []},
        'keepRoutes': [], 'auto': [], 'removing': False,
    }
    if role == 'relay':
        m['relayMode'] = 'public'
    if stun:
        m['stun'] = True
    if public_ports:
        m['publicPorts'] = public_ports
    if not announce:
        m['announce'] = False
    return m


def test_mesh_member_stun_validation_and_config_generation():
    facts = {
        'r1': _fact('cn2-us', ipv4='198.51.100.11', online=True),
        'r2': _fact('cn2-bwh', ipv4='198.51.100.12', online=False),
        'r3': _fact('no-udp', ipv4='198.51.100.13', online=True),
    }
    prior = {
        **mesh_model.empty_doc(),
        'members': [
            _member('r1', 11, udp=51999, stun=False),
            _member('r2', 12, udp=51999, stun=False),
            _member('r3', 13, udp=0, stun=False),
        ],
    }
    doc = {
        'settings': {},
        'members': [
            _member('r1', 11, udp=51999, stun=True),
            _member('r2', 12, udp=51999, stun=True, public_ports={'udp': 52999}),
            _member('r3', 13, udp=0, stun=False),
        ],
        'relayLinks': {'mode': 'full', 'pairs': []}, 'directLinks': [], 'rules': [],
    }
    cleaned = mesh_model.clean_doc(doc, prior)
    verrs = mesh_model.validate(cleaned, facts)
    assert not verrs, verrs

    # Online relay first, mapped UDP port respected, disabled relay omitted.
    assert mesh_config.stun_endpoints(cleaned, facts) == [
        'stun:198.51.100.11:51999',
        'stun:198.51.100.12:52999',
    ]
    cfgs = mesh_config.build(cleaned, facts, 'net-1', 1)
    assert cfgs['r1']['self'].get('stun') is True
    assert cfgs['r2']['self'].get('stun') is True
    assert 'stun' not in cfgs['r3']['self']

    # Enabling STUN without UDP listen is rejected.
    bad_udp = mesh_model.clean_doc({**doc, 'members': [_member('r1', 11, udp=51999), _member('r2', 12, udp=51999), _member('r3', 13, udp=0, stun=True)]}, prior)
    verrs = mesh_model.validate(bad_udp, facts)
    assert any(e['error'] == 'stun_requires_udp' for e in verrs)

    # Enabling STUN when announce=False is rejected with a specific code.
    bad_ep = mesh_model.clean_doc({**doc, 'members': [_member('r1', 11, udp=51999, stun=True, announce=False), _member('r2', 12, udp=51999), _member('r3', 13, udp=0)]}, prior)
    verrs = mesh_model.validate(bad_ep, facts)
    assert any(e['error'] == 'stun_not_announced' for e in verrs)

    # Enabling STUN on a site relay is rejected with a specific code.
    site_r1 = {**_member('r1', 11, udp=51999, stun=True), 'relayMode': 'site'}
    bad_site = mesh_model.clean_doc({**doc, 'members': [site_r1, _member('r2', 12, udp=51999), _member('r3', 13, udp=0)]}, prior)
    verrs = mesh_model.validate(bad_site, facts)
    assert any(e['error'] == 'stun_site_relay' for e in verrs)

    # Auto-resolved relayMode: stale relayMode='site' with auto=['listen', 'relayMode']
    # becomes public once reachability verdict is 'public', so STUN endpoints include it.
    from app.servers import mesh_auto
    auto_site = {**_member('r1', 11, udp=51999, stun=True), 'relayMode': 'site', 'auto': ['listen', 'relayMode']}
    auto_doc = mesh_model.clean_doc({**doc, 'members': [auto_site, _member('r2', 12, udp=51999), _member('r3', 13, udp=0)]}, prior)
    facts_pub = {**facts, 'r1': {**facts['r1'], 'verdict': 'public'}}
    assert mesh_config.stun_endpoints(auto_doc, facts_pub) == []
    resolved_doc = mesh_auto.resolve(auto_doc, facts_pub)
    assert mesh_config.stun_endpoints(resolved_doc, facts_pub) == ['stun:198.51.100.11:51999']

    # Enabling STUN with no public IP and no manual publicEndpoint is rejected.
    facts_no_ip = {**facts, 'r1': {**facts['r1'], 'ipv4': ''}}
    bad_noip = mesh_model.clean_doc({**doc, 'members': [_member('r1', 11, udp=51999, stun=True), _member('r2', 12, udp=51999), _member('r3', 13, udp=0)]}, prior)
    verrs = mesh_model.validate(bad_noip, facts_no_ip)
    assert any(e['error'] == 'stun_requires_endpoint' for e in verrs)


def test_clean_stun_servers():
    assert clean_stun_servers([]) == []
    assert clean_stun_servers(['stun.example.com', 'stun:1.2.3.4:51999', '[2001:db8::1]:3478', 'stun.example.com:3478']) == [
        'stun:stun.example.com:3478',
        'stun:1.2.3.4:51999',
        'stun:[2001:db8::1]:3478',
    ]
    for bad in (['bad host'], ['stun:example.com:99999'], ['http://example.com'], ['a'] * 5, 'not-a-list'):
        with pytest.raises(InstanceError, match='invalid_stun_servers'):
            clean_stun_servers(bad)


def test_shared_stun_servers_priority_and_hello():
    async def run():
        # 1. Mesh STUN nodes take top priority over custom and default.
        svc = SimpleNamespace(
            mesh=SimpleNamespace(stun_servers=lambda _o: asyncio.sleep(0, result=['stun:198.51.100.11:51999'])),
            settings=lambda: asyncio.sleep(0, result={'stun': ['stun:custom.example:3478']}),
        )
        assert await ServerService.stun_servers(svc, 1) == ['stun:198.51.100.11:51999']

        # 2. Without mesh STUN, falls back to the ones entered.
        svc.mesh = SimpleNamespace(stun_servers=lambda _o: asyncio.sleep(0, result=[]))
        assert await ServerService.stun_servers(svc, 1) == ['stun:custom.example:3478']

        # 3. Without either, falls back to default CF/Google.
        svc.settings = lambda: asyncio.sleep(0, result={'stun': []})
        assert await ServerService.stun_servers(svc, 1) == list(DEFAULT_STUN)

    asyncio.run(run())

    hello = native_desktop._hello(
        {'ticket': 'A' * 43, 'nonce': 'B' * 43, 'rtc': True},
        mesh='', lan=(), stun=['stun:198.51.100.11:51999'],
    )
    assert hello['stun'] == ['stun:198.51.100.11:51999']


def test_stun_endpoints_take_the_best_of_each_region_first():
    regions = {'us1': 'US', 'us2': 'US', 'us3': 'US', 'us4': 'US', 'de': 'DE', 'cn': 'CN'}
    facts = {sid: {**_fact(sid, ipv4=f'203.0.113.{i}', online=sid != 'cn'), 'region': region}
             for i, (sid, region) in enumerate(regions.items(), 1)}
    members = [_member(sid, i, udp=51999, stun=True) for i, sid in enumerate(regions, 1)]
    doc = mesh_model.clean_doc({**mesh_model.empty_doc(), 'members': members}, {**mesh_model.empty_doc(), 'members': members})
    # Four at most; the offline one in China still before a second in the US.
    assert mesh_config.stun_endpoints(doc, facts) == ['stun:203.0.113.5:51999', 'stun:203.0.113.1:51999', 'stun:203.0.113.6:51999',
                                                      'stun:203.0.113.2:51999']
    only_us = {sid: f for sid, f in facts.items() if f['region'] == 'US'}
    assert mesh_config.stun_endpoints(doc, only_us) == [f'stun:203.0.113.{i}:51999' for i in range(1, 5)]


async def test_settings_drawer_gets_the_mesh_stun_servers_with_the_listing(env, monkeypatch):  # noqa: F811
    # The page fills the settings drawer from the listing, not from GET /servers/settings.
    e = env
    mesh_stun = ['stun:198.51.100.14:51999', 'stun:198.51.100.11:51999']
    monkeypatch.setattr(e.servers.mesh, 'stun_servers', lambda _owner: asyncio.sleep(0, result=list(mesh_stun)))
    assert (await api(e, 'GET', '/api/servers'))['settings']['meshStun'] == mesh_stun
    assert (await api(e, 'GET', '/api/servers/settings'))['settings']['meshStun'] == mesh_stun


def test_mesh_manager_stun_servers_resolves_auto():
    from app.servers.mesh import Mesh

    prior = {**mesh_model.empty_doc(), 'members': [_member('r1', 11, udp=51999, stun=False)]}
    auto_site = {**_member('r1', 11, udp=51999, stun=True), 'relayMode': 'site', 'auto': ['listen', 'relayMode']}
    applied = mesh_model.clean_doc({**prior, 'members': [auto_site]}, prior)
    facts = {'r1': {**_fact('cn2-us', ipv4='198.51.100.11', online=True), 'verdict': 'public'}}

    fake = object.__new__(Mesh)
    fake._applied = lambda *_: asyncio.sleep(0, result={'doc': applied, 'hashes': {'r1': 'ok'},
                                                        'configs': {'r1': {'self': {'stun': True}}}})
    fake._rows = lambda *_: asyncio.sleep(0, result={'r1': {'state': 'ready', 'confirmed_hash': 'ok'}})
    fake._facts = lambda *_: asyncio.sleep(0, result=facts)
    got = asyncio.run(fake.stun_servers(1))
    assert got == ['stun:198.51.100.11:51999']



def test_desktop_turn_uses_only_confirmed_current_nodes_and_the_enrolled_target(monkeypatch):
    import base64
    import hmac
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from app.servers import mesh_turn

    service = SimpleNamespace(identity=Ed25519PrivateKey.generate())
    facts = {k: {**_fact(k, ipv4=f'203.0.113.{i}'), 'features': {mesh_turn.FEATURE}, 'region': region}
             for i, (k, region) in enumerate([('remote', 'US'), ('slower', 'CN'), ('near', 'CN'), ('old', 'US'), ('gateway', 'CN')], 1)}
    facts['old']['features'] = set()
    members = [_member(k, i, stun=k != 'gateway') for i, k in enumerate(facts, 1)]
    doc = {**mesh_model.empty_doc(), 'members': members}
    doc = mesh_model.clean_doc(doc, doc)
    configs = mesh_turn.configure(mesh_config.build(doc, facts, 'network', 1), facts, service)
    keys = {k: c['self'].get('turnKey') for k, c in configs.items()}
    assert keys['gateway'] is keys['old'] is None
    assert len(set(keys.values())) == 4
    assert 'turnKey' not in str(doc) and 'turnKey' not in str(facts)
    assert configs == mesh_turn.configure(mesh_config.build(doc, facts, 'network', 1), facts, service)
    assert keys['near'] != mesh_turn.configure(mesh_config.build(doc, facts, 'other', 1), facts, service)['near']['self']['turnKey']
    paths = []

    def find(src, dst, *args):
        paths.append((src, dst))
        return {'rttMs': {'remote': 10, 'near': 20, 'slower': 30}[src]}

    monkeypatch.setattr(mesh_turn.mesh_path, 'find', find)
    confirmed = set(configs)

    def selected(sid='desktop', lan=('10.2.3.4',), region='CN'):
        return mesh_turn.select(doc, configs, facts, confirmed, {}, sid, lan, region, 100000)

    assert selected() == []
    doc['members'][-1]['gateway'] = {'subnets': ['10.2.0.0/16']}
    assert selected() == [], 'a gateway alone does not give an ingress a route'
    for config in configs.values():
        config['self']['gatewayRoutes'] = ['10.2.0.0/16']
    result = selected()
    assert [e['name'] for e in result] == ['remote', 'near']
    assert [e['name'] for e in selected(region='US')] == ['remote', 'near']
    assert [e['name'] for e in selected(region='HK')] == ['remote', 'near']
    facts['near']['region'] = 'US'
    assert [e['name'] for e in selected()] == ['remote', 'slower']
    facts['near']['region'] = 'CN'
    assert {dst for _, dst in paths} == {'gateway'}
    assert selected(lan=('10.3.4.5',)) == []
    assert selected(region='US')[0]['name'] == 'remote'
    assert selected('gateway')[0]['username'].endswith(':100.96.0.5')
    assert selected()[0]['username'] != result[0]['username']
    hello = native_desktop._hello({'ticket': 'A' * 43, 'nonce': 'B' * 43, 'rtc': True}, '', turn=result)
    assert hello['turn'] == result
    for e in result:
        assert e['urls'].endswith(':51999?transport=udp')
        assert e['username'].startswith('14500:') and e['username'].endswith(':10.2.3.4')
        assert keys[e['name']] not in str(hello)
        assert e['credential'] == base64.b64encode(hmac.digest(keys[e['name']].encode(), e['username'].encode(), 'sha256')).decode()
    confirmed.remove('near')
    facts['slower']['online'] = False
    assert [e['name'] for e in selected()] == ['remote']
    facts['remote']['front'] = [{'serverId': 'near', 'address': '203.0.113.3'}]
    assert selected() == []


def test_desktop_turn_skips_broken_regional_slot_and_allows_gateway_own_subnet(monkeypatch):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from app.servers import mesh_turn

    service = SimpleNamespace(identity=Ed25519PrivateKey.generate())
    facts = {
        'cn': {**_fact('ali', ipv4='203.0.113.1'), 'features': {mesh_turn.FEATURE}, 'region': 'CN'},
        'de': {**_fact('berlin', ipv4='203.0.113.2'), 'features': {mesh_turn.FEATURE}, 'region': 'DE'},
        'us_down': {**_fact('us-down', ipv4='203.0.113.3'), 'features': {mesh_turn.FEATURE}, 'region': 'US'},
        'gw': {**_fact('gw', ipv4='203.0.113.4'), 'features': {mesh_turn.FEATURE}, 'region': 'CN'},
    }
    doc = {**mesh_model.empty_doc(), 'members': [
        _member('cn', 1, stun=True), _member('de', 2, stun=True),
        _member('us_down', 3, stun=True), _member('gw', 4, stun=True),
    ]}
    doc = mesh_model.clean_doc(doc, doc)
    doc['members'][-1]['gateway'] = {'subnets': ['10.20.20.0/24']}
    configs = mesh_turn.configure(mesh_config.build(doc, facts, 'net', 1), facts, service)
    # Gateway itself never lists its own exported subnet in gatewayRoutes.
    assert configs['gw']['self']['gatewayRoutes'] == []
    for k in ('cn', 'de', 'us_down'):
        configs[k]['self']['gatewayRoutes'] = ['10.20.20.0/24']

    # When only remote relays have stun=True and US relay is unreachable (rttMs=None),
    # US browser must fall back to the second healthy relay (berlin) rather than us-down.
    doc['members'][-1].pop('stun', None)
    monkeypatch.setattr(mesh_turn.mesh_path, 'find', lambda src, dst, *a: {'rttMs': {'cn': 19.6, 'de': 164.5, 'us_down': None}[src]})
    picked = mesh_turn.select(doc, configs, facts, set(configs), {}, 'desktop', ('10.20.20.4',), 'US', 100000)
    assert [e['name'] for e in picked] == ['ali', 'berlin']

    # When the gateway itself enables stun=True, it can relay directly to its own exported subnet (rttMs=0).
    doc['members'][-1]['stun'] = True
    picked_self = mesh_turn.select(doc, configs, facts, set(configs), {}, 'desktop', ('10.20.20.4',), 'CN', 100000)
    assert picked_self[0]['name'] == 'gw' and picked_self[0]['username'].endswith(':10.20.20.4')


def test_desktop_turn_region_uses_local_data_not_a_public_query(monkeypatch):
    from app.servers import mesh_turn
    monkeypatch.setattr(mesh_turn.mesh_geo, 'store', lambda: SimpleNamespace(sets={'北京市': ['1.2.3.0/24']}))
    assert mesh_turn.viewer_region('1.2.3.4', 'US', None) == 'CN'
    assert mesh_turn.viewer_region('1.2.3.4', 'US', {'country': 'DE'}) == 'DE'
    assert mesh_turn.viewer_region('192.168.0.1', 'DE', None) == 'DE'
    assert mesh_turn.viewer_region('not-an-ip', ['US'], None) == ''


@pytest.mark.parametrize('case', ['old', 'offline', 'unconfirmed', 'disabled', 'incompatible', 'ready'])
async def test_shared_stun_requires_an_available_confirmed_listener(case):
    from app.servers.mesh import Mesh
    from app.servers import mesh_turn

    doc = {**mesh_model.empty_doc(), 'members': [_member('r', 11, stun=True)]}
    facts = {'r': {**_fact(), 'features': set() if case == 'old' else {mesh_turn.FEATURE},
                   'online': case != 'offline', 'incompatible': case == 'incompatible'}}
    rows = {'r': {'state': 'ready', 'confirmed_hash': 'old' if case == 'unconfirmed' else 'new'}}
    applied = {'doc': doc, 'hashes': {'r': 'new'}, 'configs': {'r': {'self': {'stun': case != 'disabled'}}}}
    mesh = object.__new__(Mesh)
    mesh._applied = lambda *_: asyncio.sleep(0, result=applied)
    mesh._rows = lambda *_: asyncio.sleep(0, result=rows)
    mesh._facts = lambda *_: asyncio.sleep(0, result=facts)
    mesh.service = SimpleNamespace(net=SimpleNamespace(networks={}))
    mesh.status = {}
    if case == 'old':
        assert any(e['error'] == 'stun_needs_update' for e in mesh_model.validate(doc, facts, applying=True))
        assert not mesh_model.validate(doc, facts, applying=True, applied=doc)
    expected = ['stun:198.51.100.10:51999'] if case == 'ready' else []
    assert await mesh.stun_servers(1) == expected
    assert (await mesh.desktop_ice(1, 'r', [], '127.0.0.1', 'CN'))[0] == expected
