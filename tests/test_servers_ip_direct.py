"""Direct dual-stack IP quality probe, IPv6 ip_intel and benchmark proxy isolation tests."""
from __future__ import annotations

import asyncio
import json
import unittest.mock

from app.servers import bench_catalog, ip_direct, ip_intel, ip_quality
from tests.test_mesh_service import OWNER, server
from tests.test_servers import api, env, shipped  # noqa: F401
from tests.test_webhooks_backend import env as base_env  # noqa: F401


def _http(status=200, body='', headers=None, error=''):
    return {'status': status, 'body': body, 'headers': headers or {}, 'error': error}


def test_waf_challenge_detects_multi_vendor_headers_and_bodies():
    assert ip_direct.waf_challenge(200, {'cf-mitigated': 'challenge'}, '')
    assert ip_direct.waf_challenge(202, {'x-amzn-waf-action': 'CAPTCHA'}, '')
    assert ip_direct.waf_challenge(401, {'x-dd-b': '1'}, '')
    assert ip_direct.waf_challenge(403, {'x-datadome': 'protected'}, '')
    assert ip_direct.waf_challenge(403, {}, '<script src="sec-cpt-if"></script>')
    assert ip_direct.waf_challenge(200, {}, '<iframe id="main-iframe" src="/_Incapsula_Resource">')
    assert not ip_direct.waf_challenge(200, {}, '{"ok": true}')
    assert not ip_direct.waf_challenge(403, {}, 'plain forbidden')


def test_direct_parsers_and_rfc5782_dnsbl_and_mail_banners():
    # Scamalytics HTML + flags
    scam = ip_direct.parse_scamalytics(_http(200, '{"score":"18","risk":"low"}<tr><th>Anonymizing VPN</th><td><div class="risk no">No</div></td></tr><tr><th>Public Proxy</th><td><div class="risk yes">Yes</div></td></tr>'))
    assert scam['score']['value'] == 18.0 and scam['flags'] == {'VPN': False, 'Proxy': True}

    # ProxyCheck
    pc = ip_direct.parse_proxycheck(_http(200, json.dumps({'status': 'ok', '198.51.100.9': {'asn': 'AS2914', 'provider': 'NTT', 'proxy': 'yes', 'type': 'VPN', 'risk': 66}})))
    assert pc['asn'] == 2914 and pc['score']['value'] == 66.0 and pc['flags']['VPN'] is True and pc['flags']['Proxy'] is False

    # ipapi.is nested full response (dual ISP)
    ia = ip_direct.parse_ipapi(_http(200, json.dumps({
        'rir': 'RIPE',
        'asn': {'asn': 3320, 'org': 'Deutsche Telekom', 'country': 'DE', 'type': 'isp', 'abuser_score': '0.0021 (Low)'},
        'company': {'name': 'Telekom', 'type': 'isp', 'abuser_score': '0.0021 (Low)'},
        'location': {'country_code': 'DE', 'city': 'Frankfurt', 'state': 'Hesse', 'timezone': 'Europe/Berlin', 'latitude': 50.11, 'longitude': 8.68},
        'is_proxy': False, 'is_vpn': False, 'is_tor': False, 'is_datacenter': False, 'is_abuser': False, 'is_crawler': False, 'is_bogon': False,
    })))
    assert ia['rir'] == 'RIPE' and ia['asn_usage'] == 'residential' and ia['company_usage'] == 'residential'
    assert ia['score']['display'] == '0.21%'

    # GreyNoise 404 (not observed) vs malicious: non-numeric telemetry (value=None) so it never dilutes numeric risk scores.
    gn_clean = ip_direct.parse_greynoise(_http(404, '{"ip":"45.32.100.9","noise":false,"riot":false}'))
    assert gn_clean['score']['classification'] == 'not_observed' and gn_clean['score']['value'] is None and gn_clean['flags'] == {'Abuser': False}
    gn_bad = ip_direct.parse_greynoise(_http(200, '{"noise":true,"riot":false,"classification":"malicious"}'))
    assert gn_bad['score']['classification'] == 'malicious' and gn_bad['score']['value'] is None and gn_bad['flags'] == {'Abuser': True}

    # Shodan InternetDB: non-numeric reconnaissance summary (value=None); threat tags vote via risk factors.
    sh = ip_direct.parse_shodan(_http(200, '{"ports":[22,80,443],"vulns":["CVE-2024-1"],"tags":["vpn","cloud"],"hostnames":["srv.example.net"]}'))
    assert sh['score']['ports'] == 3 and sh['score']['vulns'] == 1 and sh['score']['flagged'] is True and sh['score']['value'] is None
    assert sh['flags']['VPN'] is True and sh['flags']['Server'] is True

    # RIPEstat prefers rir-stats-country and filters ASSIGNED PA when falling back to whois
    rs = ip_direct.parse_ripestat(
        _http(200, '{"data":{"located_resources":[{"location":"DE"}]}}'),
        _http(200, '{"data":{"authorities":["ripe"],"records":[[{"key":"status","value":"ASSIGNED PA"},{"key":"country","value":"SG"}],[{"key":"org-name","value":"Telekom"},{"key":"country","value":"DE"}]]}}'),
    )
    assert rs == {'rir': 'RIPE', 'registered_country': 'DE', 'org': 'Telekom', 'asn': None}
    rs_fallback = ip_direct.parse_ripestat(
        _http(500, ''),
        _http(200, '{"data":{"authorities":["ripe"],"records":[[{"key":"status","value":"ASSIGNED PA"},{"key":"country","value":"SG"}],[{"key":"status","value":"ALLOCATED PA"},{"key":"country","value":"DE"}]]}}'),
    )
    assert rs_fallback['registered_country'] == 'DE'

    # Cloudflare trace verifies reflected ip matches target ip
    assert ip_direct.parse_cloudflare(_http(200, 'ip=198.51.100.9\nloc=JP\n'), '198.51.100.9') == {'geo_country': 'JP'}
    assert ip_direct.parse_cloudflare(_http(200, 'ip=203.0.113.1\nloc=US\n'), '198.51.100.9') == {}

    # DNSBL RFC 5782 nibble reversal and policy-refusal filtering
    assert ip_direct.reverse_dnsbl_name('198.51.100.9', 'zen.spamhaus.org') == '9.100.51.198.zen.spamhaus.org'
    assert ip_direct.reverse_dnsbl_name('2001:db8::1', 'zen.spamhaus.org').startswith('1.0.0.0.')
    assert ip_direct.classify_dnsbl_reply({'rcode': 'NXDOMAIN'}) == 'clean'
    assert ip_direct.classify_dnsbl_reply({'rcode': 'NOERROR', 'answers': ['127.0.0.2']}) == 'listed'
    assert ip_direct.classify_dnsbl_reply({'rcode': 'NOERROR', 'answers': ['127.255.255.254']}) == 'refused'
    assert ip_direct.classify_dnsbl_reply({'rcode': 'NOERROR', 'answers': ['10.0.0.1']}) == 'refused'
    assert ip_direct.classify_dnsbl_reply({'rcode': 'REFUSED'}) == 'refused'

    zones = [('Spamhaus ZEN', 'zen.spamhaus.org', True, True), ('SpamCop', 'bl.spamcop.net', True, False), ('Barracuda', 'b.barracudacentral.org', True, False)]
    ds = ip_direct.summarize_dnsbl(zones, [
        {'id': 'zen.spamhaus.org', 'rcode': 'NOERROR', 'answers': ['127.0.0.2']},
        {'id': 'bl.spamcop.net', 'rcode': 'NOERROR', 'answers': ['127.255.255.254']},
        {'id': 'b.barracudacentral.org', 'rcode': 'NXDOMAIN'},
    ])
    assert ds['listed'] == 1 and ds['listedBy'] == ['Spamhaus ZEN'] and ds['failed'] == 1 and ds['answered'] == 2

    # Mail banner classification
    ms = ip_direct.summarize_mail_banners([
        {'id': 'gmail', 'code': 220, 'banner': '220 mx.google.com'},
        {'id': 'outlook', 'code': 554, 'banner': '554 Denied'},
        {'id': 'yahoo', 'error': 'timeout'},
        {'id': 'qq', 'error': 'no_address'},
    ])
    assert ms['port25'] is True and ms['port25State'] == 'open'
    by_p = {p['id']: p['status'] for p in ms['providers']}
    assert (by_p['gmail'], by_p['outlook'], by_p['yahoo'], by_p['qq']) == ('deliverable', 'rejected', 'blocked', 'no_address')

    # All external sources failed -> purity cannot be rated (not 100 despite local RFC bogon=False)
    empty_agg = ip_direct.aggregate_direct('198.51.100.9', 4, {}, {'checked': 24, 'clean': 0, 'listed': 0, 'listedBy': [], 'marked': 0, 'answered': 0, 'failed': 24, 'unknown': 0},
                                           {'port25': False, 'port25State': 'blocked', 'providers': []})
    assert empty_agg['purity'] == {'value': None, 'label': '无法评估'}


def test_benchmark_commands_clear_proxy_env_vars():
    cmd = bench_catalog.command('ipcheck', {'family': '4', 'report': False}, '/var/tmp/out')
    ucmd = bench_catalog.unlock_command()
    for text in (cmd, ucmd):
        assert 'unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy;' in text


    # Private / CGNAT / documentation IPv4 addresses are filtered out of _public_ips.
    assert ip_quality._public_ips({'ipv4': '192.168.1.5', 'ipv6': 'fe80::1'}) == {'IPv4': '', 'IPv6': ''}
    assert ip_quality._public_ips({'ipv4': '100.64.0.5', 'ipv6': '2001:db8::1'}) == {'IPv4': '', 'IPv6': ''}
    assert ip_quality._public_ips({'ipv4': '45.32.100.9', 'ipv6': '2a0e:97c0:2914::9'}) == {'IPv4': '45.32.100.9', 'IPv6': '2a0e:97c0:2914::9'}


async def test_direct_dual_stack_endpoint_and_ipv6_intel(env):  # noqa: F811
    sid = await server(env, 'Dual-Win', platform='windows', ipv4='45.32.100.9', exec_=False,
                       features=('mesh', 'net.http', 'net.http.v2', 'net.dns', 'net.smtp_banner'))
    env.servers.hub.sessions[sid].info['ipv6'] = '2a0e:97c0:2914::9'
    await env.servers._merge_node_info(sid, {'info': {'platform': 'windows', 'ipv4': '45.32.100.9', 'ipv6': '2a0e:97c0:2914::9'}})
    # Windows + no-exec node is capable of direct IP quality checks.
    assert env.servers.ipchecks.direct_capable(sid) is True
    assert env.servers.ipchecks.capable(sid) is True

    ripestat_attempts = 0

    async def fake_call(server_id, method, params, timeout):
        nonlocal ripestat_attempts
        if method == 'net.http':
            out = []
            for r in params['requests']:
                rid = r['id']
                if rid == 'cloudflare':
                    ip = '2a0e:97c0:2914::9' if params['family'] == 6 else '45.32.100.9'
                    out.append({'id': rid, 'status': 200, 'body': f'ip={ip}\nloc=DE\n'})
                elif rid == 'scamalytics':
                    out.append({'id': rid, 'status': 200, 'body': '{"score":"5","risk":"low"}'})
                elif rid == 'proxycheck':
                    out.append({'id': rid, 'status': 200, 'body': json.dumps({'status': 'ok', '45.32.100.9': {'risk': 10, 'proxy': 'no', 'type': 'Residential'}})})
                elif rid == 'ipapi':
                    out.append({'id': rid, 'status': 200, 'body': json.dumps({'rir': 'RIPE', 'asn': {'asn': 3320, 'org': 'Telekom', 'country': 'DE', 'type': 'isp'},
                                                                              'company': {'type': 'isp'}, 'location': {'country_code': 'DE', 'city': 'Frankfurt'}, 'is_proxy': False})})
                elif rid == 'ripestat_rir':
                    ripestat_attempts += 1
                    if ripestat_attempts == 1:
                        out.append({'id': rid, 'status': 0, 'error': 'timeout'})
                    else:
                        out.append({'id': rid, 'status': 200, 'body': '{"data":{"located_resources":[{"location":"DE"}]}}'})
                elif rid == 'ripestat_whois':
                    out.append({'id': rid, 'status': 200, 'body': '{"data":{"authorities":["ripe"],"records":[]}}'})
                elif rid == 'ipinfo':
                    out.append({'id': rid, 'status': 200, 'body': '{"country":"DE","city":"Frankfurt","loc":"50.11,8.68","org":"AS3320 Telekom","bogon":false}'})
                elif rid == 'dbip':
                    out.append({'id': rid, 'status': 200, 'body': '{"countryCode":"DE","city":"Frankfurt"}'})
                elif rid == 'ipwhois':
                    out.append({'id': rid, 'status': 200, 'body': '{"success":true,"country_code":"DE","city":"Frankfurt"}'})
                elif rid == 'greynoise':
                    out.append({'id': rid, 'status': 404, 'body': '{"noise":false,"riot":false}'})
                elif rid == 'shodan':
                    out.append({'id': rid, 'status': 200, 'body': '{"ports":[22,80,443,8080,8443,9000,9001,9002,9003,9004],"vulns":[],"tags":[]}'})
            return {'ok': True, 'result': {'family': params['family'], 'results': out}}
        if method == 'net.dns':
            return {'ok': True, 'result': {'results': [{'id': q['id'], 'rcode': 'NXDOMAIN'} for q in params['queries']]}}
        if method == 'net.smtp_banner':
            return {'ok': True, 'result': {'family': params['family'], 'results': [{'id': t['id'], 'code': 220, 'banner': '220 OK'} for t in params['targets']]}}
        raise AssertionError(method)

    env.servers.hub.call = fake_call
    ran = await api(env, 'POST', f'/api/servers/{sid}/ip-quality')
    assert ran['directSupported'] is True
    assert ripestat_attempts >= 3  # IPv4 initial timeout + retry + IPv6
    assert set(ran['families']) == {'IPv4', 'IPv6'}
    v4rep = ran['reports']['IPv4']['report']
    assert v4rep['dualIsp'] is True
    assert v4rep['location']['rir'] == 'RIPE' and v4rep['location']['registered'] == 'DE'
    assert len(v4rep['location']['geos']) == 5
    # Only numeric risk sources (Scamalytics=5, ProxyCheck=10) contribute to risk.sources (Shodan/GreyNoise excluded).
    assert v4rep['risk'] == {'value': 10.0, 'level': 'low', 'sources': 2}
    assert v4rep['mail']['checked'] == 24
    assert ran['reports']['IPv6']['report']['mail']['checked'] == 9
    assert v4rep['mail']['port25'] is True

    # Partial failure in dual-stack run_direct: IPv4 fails, IPv6 still succeeds and saves.
    orig_measure = ip_direct.measure_direct

    measured = []

    async def flaky_measure(service, owner, server_id, ip, family, *, unlock_map=None):
        measured.append(family)
        if family == 4:
            raise RuntimeError('v4 boom')
        return await orig_measure(service, owner, server_id, ip, family, unlock_map=unlock_map)

    with unittest.mock.patch.object(ip_direct, 'measure_direct', flaky_measure):
        checks = env.servers.ipchecks
        partial, other = await asyncio.gather(checks.run_direct(OWNER, sid, families=[4, 6]), checks.run_direct(OWNER, sid))
    assert sorted(measured) == [4, 6]
    assert partial['failedFamilies'] == other['failedFamilies'] == ['IPv4']
    ips = ip_quality._public_ips(env.servers.hub.sessions[sid].info)
    assert (await checks.why_direct(sid, ips, 0))[1] == [6]
    assert partial['reports']['IPv6']['report']['ip'] == '2a0e:97c0:2914::9'
    assert 'directError' not in (await env.servers.ipchecks._kept(sid))

    # No node response is a failed attempt; neither valid report is displaced.
    from app.instances.contracts import InstanceError
    before_failure = await ip_quality._direct_rows(env.servers.db.conn, OWNER, sid)
    assert before_failure and any(row['family'] == 'IPv6' for row in before_failure)
    with unittest.mock.patch.object(env.servers, '_node_call', side_effect=ConnectionError) as calls:
        try:
            await env.servers.ipchecks.run_direct(OWNER, sid)
        except InstanceError as exc:
            assert exc.error == 'ip_quality_no_response'
        else:
            raise AssertionError('empty measurement reported success')
        assert calls.call_count == 8
    assert await ip_quality._direct_rows(env.servers.db.conn, OWNER, sid) == before_failure
    assert (await env.servers.ipchecks._kept(sid))['directError']

    # GET with ?family=6 selects IPv6 report directly.
    v6view = await api(env, 'GET', f'/api/servers/{sid}/ip-quality?family=6')
    assert v6view['report']['family'] == 'IPv6' and v6view['report']['ip'] == '2a0e:97c0:2914::9'

    # IPv6 ip-intel returns v6 prefixes and marks http:BL as ipv4_only.
    class FakeResp:
        def __init__(self, data):
            self.status, self._d = 200, data
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        def raise_for_status(self): pass
        async def json(self, content_type=None): return self._d

    class FakeHttp:
        def get(self, url, headers=None, timeout=None):
            if 'network-info' in url:
                return FakeResp({'data': {'asns': ['3320']}})
            if 'routing-status' in url:
                return FakeResp({'data': {'announced_space': {'v6': {'prefixes': 42}}}})
            if 'rdap.org' in url:
                return FakeResp({'name': 'DTAG', 'events': [], 'entities': []})
            if 'peeringdb' in url:
                return FakeResp({'data': []})
            return FakeResp({})

    with unittest.mock.patch.object(env.servers, 'http', FakeHttp()), \
            unittest.mock.patch.object(ip_intel, 'lookup_ptr', unittest.mock.AsyncMock(return_value='v6.telekom.example')):
        intel6 = await api(env, 'GET', f'/api/servers/{sid}/ip-intel?family=6')
    assert intel6['family'] == 6 and intel6['ip'] == '2a0e:97c0:2914::9'
    assert intel6['httpbl'] == {'state': 'ipv4_only'}
    assert intel6['network']['space'] == {'prefixes': 42}
    assert intel6['rdns'] == 'v6.telekom.example'


def test_smtp_missing_answers_are_not_blocked():
    for results in ([], [{'id': pid, 'error': 'dns'} for pid, *_ in ip_direct.MAIL_PROVIDERS]):
        summary = ip_direct.summarize_mail_banners(results)
        assert summary['port25State'] == 'unknown' and not summary['blocked']
