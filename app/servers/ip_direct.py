"""Direct, proxy-free IP quality probe driven by the controller over thin node primitives
(net.http, net.dns, net.smtp_banner): 10 unauthenticated intelligence/GeoIP sources, official
RIR registration lookup, 5-source independent geolocation, dual-ISP detection, 7 risk factors,
25 curated IPv4/IPv6 DNSBL zones with RFC 5782 policy-refusal filtering, and non-intrusive
port-25 SMTP banner checks across 8 major mail providers."""
from __future__ import annotations

import asyncio
import ipaddress
import json
import re
import time
import unicodedata

from app.instances.contracts import InstanceError

DIRECT_FEATURES = ('net.http.v2', 'net.dns', 'net.smtp_banner')

# Headers requested on every probe so multi-vendor WAF/bot challenges can be detected cleanly.
WAF_HEADERS = ['cf-mitigated', 'x-amzn-waf-action', 'x-dd-b', 'x-datadome']
WAF_BODY_MARKERS = (
    'challenges.cloudflare.com/turnstile',
    '/cdn-cgi/challenge-platform/',
    '<title>just a moment...</title>',
    'attention required! | cloudflare',
    '_incapsula_resource',
    'px-captcha',
    'captcha-delivery.com',
    'sec-cpt-if',
    'cf_chl_opt',
    '_cf_chl',
    'cf-browser-verification',
    'enable javascript and cookies to continue',
)

# 25 curated, actively maintained public DNSBL zones (24 IPv4, 9 IPv6).
DNSBL_ZONES = (
    ('Spamhaus ZEN', 'zen.spamhaus.org', True, True),
    ('SpamCop', 'bl.spamcop.net', True, False),
    ('Barracuda', 'b.barracudacentral.org', True, False),
    ('SORBS', 'dnsbl.sorbs.net', True, False),
    ('DroneBL', 'dnsbl.dronebl.org', True, True),
    ('Blocklist.de', 'bl.blocklist.de', True, True),
    ('PSBL', 'psbl.surriel.com', True, False),
    ('S5H', 'all.s5h.net', True, True),
    ('InterServer', 'rbl.interserver.net', True, False),
    ('SpamRats Dyna', 'dyna.spamrats.com', True, False),
    ('SpamRats NoPTR', 'noptr.spamrats.com', True, False),
    ('SpamRats Spam', 'spam.spamrats.com', True, False),
    ('UCEPROTECT L1', 'dnsbl-1.uceprotect.net', True, False),
    ('LashBack UBL', 'ubl.unsubscore.com', True, False),
    ('Backscatterer', 'ips.backscatterer.org', True, False),
    ('0spam', 'bl.0spam.org', True, True),
    ('NiX Spam', 'ix.dnsbl.manitu.net', True, True),
    ('Mailspike', 'bl.mailspike.net', True, False),
    ('WPBL', 'db.wpbl.info', True, False),
    ('SPFBL', 'dnsbl.spfbl.net', True, True),
    ('SEM-BLACK', 'bl.spameatingmonkey.net', True, False),
    ('SEM-IPV6', 'bl.ipv6.spameatingmonkey.net', False, True),
    ('NordSpam', 'bl.nordspam.com', True, True),
    ('WormRBL', 'wormrbl.imp.ch', True, False),
    ('GBUdb Truncate', 'truncate.gbudb.net', True, False),
)

# Eight major global and Chinese inbound MX targets probed on TCP port 25.
MAIL_PROVIDERS = (
    ('gmail', 'Gmail', 'gmail-smtp-in.l.google.com'),
    ('outlook', 'Outlook', 'outlook-com.olc.protection.outlook.com'),
    ('yahoo', 'Yahoo', 'mta5.am0.yahoodns.net'),
    ('icloud', 'iCloud', 'mx01.mail.icloud.com'),
    ('proton', 'Proton Mail', 'mail.protonmail.ch'),
    ('fastmail', 'Fastmail', 'in1-smtp.messagingengine.com'),
    ('qq', 'QQ Mail', 'mx3.qq.com'),
    ('netease', '163 Mail', '163mx01.mxmail.netease.com'),
)

USAGE_LABELS = {
    'residential': '家宽',
    'hosting': '机房',
    'business': '商业',
    'mobile': '移动',
    'education': '教育',
    'government': '政府',
    'cdn': 'CDN',
}

DIRECT_FACTORS = (
    ('Proxy', '代理'),
    ('VPN', 'VPN'),
    ('Tor', 'Tor'),
    ('Server', '机房'),
    ('Abuser', '滥用'),
    ('Robot', '机器人'),
    ('Bogon', '保留地址'),
)

# Common English country names returned by free tiers (e.g. ipapi.is unauthenticated).
_COUNTRY_NAMES = {
    'australia': 'AU', 'austria': 'AT', 'belgium': 'BE', 'brazil': 'BR', 'bulgaria': 'BG',
    'canada': 'CA', 'chile': 'CL', 'china': 'CN', 'colombia': 'CO', 'croatia': 'HR',
    'czech republic': 'CZ', 'czechia': 'CZ', 'denmark': 'DK', 'egypt': 'EG', 'estonia': 'EE',
    'finland': 'FI', 'france': 'FR', 'germany': 'DE', 'great britain': 'GB', 'greece': 'GR',
    'hong kong': 'HK', 'hungary': 'HU', 'iceland': 'IS', 'india': 'IN', 'indonesia': 'ID',
    'ireland': 'IE', 'israel': 'IL', 'italy': 'IT', 'japan': 'JP', 'kazakhstan': 'KZ',
    'korea, republic of': 'KR', 'south korea': 'KR', 'republic of korea': 'KR', 'latvia': 'LV',
    'lithuania': 'LT', 'luxembourg': 'LU', 'macao': 'MO', 'macau': 'MO', 'malaysia': 'MY',
    'mexico': 'MX', 'netherlands': 'NL', 'new zealand': 'NZ', 'nigeria': 'NG', 'norway': 'NO',
    'pakistan': 'PK', 'peru': 'PE', 'philippines': 'PH', 'poland': 'PL', 'portugal': 'PT',
    'romania': 'RO', 'russia': 'RU', 'russian federation': 'RU', 'saudi arabia': 'SA',
    'serbia': 'RS', 'singapore': 'SG', 'slovakia': 'SK', 'slovenia': 'SI', 'south africa': 'ZA',
    'spain': 'ES', 'sweden': 'SE', 'switzerland': 'CH', 'taiwan': 'TW', 'thailand': 'TH',
    'turkey': 'TR', 'turkiye': 'TR', 'ukraine': 'UA', 'united arab emirates': 'AE',
    'united kingdom': 'GB', 'united states': 'US', 'united states of america': 'US', 'vietnam': 'VN',
    'viet nam': 'VN',
}

_RIR_NAMES = {'ARIN', 'RIPE', 'APNIC', 'LACNIC', 'AFRINIC'}
_SHODAN_THREAT_TAGS = {
    'compromised': 'Abuser',
    'malware': 'Abuser',
    'scanner': 'Abuser',
    'vpn': 'VPN',
    'proxy': 'Proxy',
    'tor': 'Tor',
}
_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'


def waf_challenge(status: int, headers: dict | None, body: str = '') -> bool:
    """Detect Cloudflare, AWS WAF, DataDome, PerimeterX, Imperva and Akamai challenges."""
    hdrs = {str(k).lower(): str(v).strip() for k, v in (headers or {}).items()}
    if hdrs.get('cf-mitigated', '').lower() == 'challenge':
        return True
    if hdrs.get('x-amzn-waf-action', '').lower() in ('challenge', 'captcha'):
        return True
    if hdrs.get('x-dd-b'):
        return True
    lower = (body or '').lower()
    if status == 200 and '_incapsula_resource' in lower and ('main-iframe' in lower or 'incapsula incident id' in lower):
        return True
    if status in (403, 429, 503):
        if hdrs.get('x-datadome'):
            return True
        if any(m in lower for m in WAF_BODY_MARKERS):
            return True
    return False


def _clean_text(value, limit=100):
    if not isinstance(value, (str, int, float)) or isinstance(value, bool):
        return ''
    text = str(value).strip()
    return '' if text.lower() in ('null', 'none', 'n/a', 'unknown', '-') else text[:limit]


def _country_code(raw):
    text = _clean_text(raw, 60)
    if not text:
        return ''
    if re.fullmatch(r'[A-Za-z]{2}', text):
        code = text.upper()
        return '' if code in ('XX', 'ZZ', 'T1', 'EU') else code
    folded = unicodedata.normalize('NFKD', text).encode('ascii', 'ignore').decode('ascii').lower()
    folded = re.sub(r'\s+', ' ', folded).strip()
    if folded.startswith('the '):
        folded = folded[4:]
    return _COUNTRY_NAMES.get(folded, '')


def _parse_asn(raw):
    if isinstance(raw, int) and raw > 0:
        return raw
    m = re.search(r'(?:AS)?(\d{1,10})', str(raw or ''), re.I)
    return int(m.group(1)) if m and int(m.group(1)) > 0 else None


def _split_asn_org(raw):
    text = _clean_text(raw, 160)
    if not text:
        return None, ''
    m = re.match(r'^AS(\d{1,10})(?:\s+(.+))?$', text, re.I)
    if m:
        return int(m.group(1)), (m.group(2) or '').strip()[:120]
    return None, text[:120]


def _usage_from_str(raw):
    s = _clean_text(raw, 40).lower()
    if not s:
        return ''
    if s in ('isp', 'residential', 'consumer', 'home', 'fixed line isp'):
        return 'residential'
    if any(k in s for k in ('hosting', 'datacenter', 'data center', 'colo', 'server', 'cloud', 'vps')):
        return 'hosting'
    if any(k in s for k in ('business', 'corporate', 'enterprise', 'commercial')):
        return 'business'
    if any(k in s for k in ('mobile', 'wireless', 'cellular')):
        return 'mobile'
    if any(k in s for k in ('education', 'university', 'academic', 'research')):
        return 'education'
    if any(k in s for k in ('government', 'military', 'public sector')):
        return 'government'
    if 'cdn' in s or 'content delivery' in s:
        return 'cdn'
    return ''


def _rir_name(raw):
    text = _clean_text(raw, 30).upper()
    for name in _RIR_NAMES:
        if name in text:
            return name
    return ''


def _level_from_score(score):
    if score is None:
        return None
    return 'low' if score <= 25 else 'mid' if score <= 60 else 'high'


def _float_coord(value, bound):
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if -bound <= v <= bound else None


def _json_body(res):
    try:
        data = json.loads(res.get('body') or '')
        return data if isinstance(data, dict) else None
    except ValueError:
        return None


def _gate(res):
    if not isinstance(res, dict):
        return 'unexpected'
    err = res.get('error') or ''
    if err:
        return 'timeout' if err == 'timeout' else 'no_address' if err == 'dns' else 'error'
    status = int(res.get('status') or 0)
    if status == 429:
        return 'rate_limited'
    if waf_challenge(status, res.get('headers'), res.get('body') or ''):
        return 'waf'
    return ''


def parse_scamalytics(res):
    prob = _gate(res)
    if prob:
        return {'error': prob}
    status = int(res.get('status') or 0)
    if status in (403, 451):
        return {'error': 'waf'}
    if status != 200:
        return {'error': f'http_{status}'}
    body = res.get('body') or ''
    m = re.search(r'"score"\s*:\s*"?(\d{1,3})"?', body) or re.search(r'Fraud Score:\s*(\d{1,3})', body)
    if not m:
        return {'error': 'parse'}
    score = min(100, int(m.group(1)))
    rm = re.search(r'"risk"\s*:\s*"([^"]+)"', body)
    risk_str = (rm.group(1) if rm else '').strip().lower()
    level = {'low': 'low', 'medium': 'mid', 'high': 'high', 'very high': 'high'}.get(risk_str) or _level_from_score(score)
    flags = {}
    for label, key in (('Anonymizing VPN', 'VPN'), ('Tor Exit Node', 'Tor'), ('Server', 'Server'),
                       ('Public Proxy', 'Proxy'), ('Web Proxy', 'Proxy'), ('Search Engine Robot', 'Robot')):
        hit = _scamalytics_row(body, label)
        if hit is not None:
            flags[key] = flags.get(key, False) or hit
    return {'score': {'source': 'Scamalytics', 'value': float(score), 'level': level, 'display': f'{score}/100'}, 'flags': flags}


def _scamalytics_row(body, label):
    for m in re.finditer(re.escape(label), body):
        before = body[max(0, m.start() - 16):m.start()].rstrip()
        after = body[m.end():m.end() + 512]
        if not before.endswith('>') or not after.lstrip().startswith('<'):
            continue
        low = after.lower()
        cut = min([p for p in (low.find('</tr>'), low.find('<tr>'), low.find('<tr ')) if p >= 0] or [240])
        row = low[:cut]
        if '>yes<' in row or '"risk yes"' in row:
            return True
        if '>no<' in row or '"risk no"' in row:
            return False
    return None


def parse_proxycheck(res):
    prob = _gate(res)
    if prob:
        return {'error': prob}
    if int(res.get('status') or 0) != 200:
        return {'error': f'http_{res.get("status")}'}
    doc = _json_body(res)
    if not doc:
        return {'error': 'parse'}
    st = str(doc.get('status') or '').lower()
    if st in ('denied', 'error'):
        msg = str(doc.get('message') or '').lower()
        return {'error': 'rate_limited' if ('limit' in msg or 'queries' in msg) else 'error'}
    entry = next((v for k, v in doc.items() if k not in ('status', 'node', 'message', 'query time') and isinstance(v, dict)), None)
    if not entry:
        return {'error': 'parse'}
    asn = _parse_asn(entry.get('asn'))
    org = _clean_text(entry.get('provider') or entry.get('organisation'), 120)
    kind = _clean_text(entry.get('type'), 40)
    lk = kind.lower()
    usage = _usage_from_str(kind)
    proxy_yes = str(entry.get('proxy') or '').lower() == 'yes'
    vpn_yes = 'vpn' in lk or entry.get('vpn') is True or str(entry.get('vpn') or '').lower() in ('yes', '1')
    flags = {'VPN': vpn_yes, 'Tor': lk == 'tor', 'Proxy': proxy_yes and not vpn_yes and lk != 'tor'}
    if usage == 'hosting':
        flags['Server'] = True
    if 'compromised' in lk:
        flags['Abuser'] = True
    score_val = None
    try:
        if entry.get('risk') is not None:
            score_val = min(100, max(0, int(str(entry['risk']).strip())))
    except ValueError:
        score_val = None
    score = {'source': 'ProxyCheck', 'value': float(score_val) if score_val is not None else None,
             'level': _level_from_score(score_val), 'display': f'{score_val}/100' if score_val is not None else '—'}
    return {'asn': asn, 'org': org, 'asn_usage': usage, 'score': score, 'flags': flags}


def parse_ipapi(res):
    prob = _gate(res)
    if prob:
        return {'error': prob}
    if int(res.get('status') or 0) != 200:
        return {'error': f'http_{res.get("status")}'}
    doc = _json_body(res)
    if not doc:
        return {'error': 'parse'}
    if isinstance(doc.get('error'), str):
        return {'error': 'rate_limited' if 'limit' in doc['error'].lower() else 'error'}
    rir = _rir_name(doc.get('rir'))
    asn_field, comp_field = doc.get('asn'), doc.get('company')
    asn_obj = asn_field if isinstance(asn_field, dict) else {}
    comp_obj = comp_field if isinstance(comp_field, dict) else {}
    flat_asn, flat_org = _split_asn_org(asn_field) if isinstance(asn_field, str) else (None, '')
    asn = _parse_asn(asn_obj.get('asn')) or flat_asn
    org = _clean_text(asn_obj.get('org') or asn_obj.get('descr') or flat_org or comp_obj.get('name') or (comp_field if isinstance(comp_field, str) else ''), 120)
    reg_cc = _country_code(asn_obj.get('country'))
    loc = doc.get('location') if isinstance(doc.get('location'), dict) else {}
    geo_cc = _country_code(loc.get('country_code') or doc.get('country_code') or doc.get('country'))
    city = _clean_text(loc.get('city') or doc.get('city'), 60)
    region = _clean_text(loc.get('state') or doc.get('region') or doc.get('state'), 60)
    tz = _clean_text(loc.get('timezone') or doc.get('timezone'), 40)
    lat = _float_coord(loc.get('latitude') if 'latitude' in loc else doc.get('latitude'), 90)
    lon = _float_coord(loc.get('longitude') if 'longitude' in loc else doc.get('longitude'), 180)
    comp_usage = _usage_from_str(comp_obj.get('type'))
    asn_usage = _usage_from_str(asn_obj.get('type'))
    if not asn_usage and not comp_usage:
        if doc.get('is_mobile') is True:
            asn_usage = 'mobile'
        elif doc.get('is_datacenter') is True:
            asn_usage = 'hosting'
    raw_abuse = _clean_text(comp_obj.get('abuser_score') or asn_obj.get('abuser_score'), 60)
    score = None
    if raw_abuse:
        ratio_text = raw_abuse.split()[0]
        try:
            ratio = float(ratio_text)
        except ValueError:
            ratio = None
        if ratio is not None and ratio >= 0:
            low = raw_abuse.lower()
            lvl = 'high' if ('very high' in low or 'high' in low or ratio >= 0.05) else 'mid' if ('elevated' in low or 'medium' in low or ratio >= 0.01) else 'low'
            pct = min(100.0, round(ratio * 100, 2))
            score = {'source': 'ipapi.is', 'value': pct, 'level': lvl, 'display': f'{pct:g}%', 'kind': 'ratio', 'ratio': ratio_text}
    flags = {}
    for field, key in (('is_proxy', 'Proxy'), ('is_vpn', 'VPN'), ('is_tor', 'Tor'),
                       ('is_datacenter', 'Server'), ('is_abuser', 'Abuser'),
                       ('is_crawler', 'Robot'), ('is_bogon', 'Bogon')):
        if isinstance(doc.get(field), bool):
            flags[key] = doc[field]
    if 'Server' not in flags and (comp_usage or asn_usage) == 'hosting':
        flags['Server'] = True
    return {'rir': rir, 'asn': asn, 'org': org, 'registered_country': reg_cc, 'geo_country': geo_cc,
            'city': city, 'region': region, 'timezone': tz, 'lat': lat, 'lon': lon,
            'asn_usage': asn_usage, 'company_usage': comp_usage, 'score': score, 'flags': flags}


def parse_greynoise(res):
    prob = _gate(res)
    if prob:
        return {'error': prob}
    status = int(res.get('status') or 0)
    doc = _json_body(res)
    if status == 404 and doc is not None:
        return {'score': {'source': 'GreyNoise', 'value': None, 'level': 'low', 'kind': 'greynoise',
                          'display': '未观测到扫描', 'noise': False, 'riot': False, 'classification': 'not_observed'},
                'flags': {'Abuser': False}}
    if status != 200 or not doc:
        return {'error': f'http_{status}' if status else 'parse'}
    noise, riot = doc.get('noise'), doc.get('riot')
    if not isinstance(noise, bool) or not isinstance(riot, bool):
        msg = str(doc.get('message') or doc.get('error') or '').lower()
        return {'error': 'rate_limited' if ('limit' in msg or 'rate' in msg) else 'parse'}
    cls = str(doc.get('classification') or '').strip().lower()
    if riot or cls == 'benign':
        cls_key, lvl, disp = 'benign', 'low', '良性服务 (RIOT)' if riot else '良性扫描'
        abuser = False
    elif cls == 'malicious':
        cls_key, lvl, disp = 'malicious', 'high', '恶意扫描'
        abuser = True
    elif noise:
        cls_key, lvl, disp = 'unknown', 'mid', '公网扫描（意图不明）'
        abuser = False
    else:
        cls_key, lvl, disp = 'not_observed', 'low', '未观测到扫描'
        abuser = False
    return {'score': {'source': 'GreyNoise', 'value': None, 'level': lvl, 'kind': 'greynoise',
                      'display': disp, 'noise': noise, 'riot': riot, 'classification': cls_key,
                      'name': _clean_text(doc.get('name'), 60)},
            'flags': {'Abuser': abuser}}


def parse_shodan(res):
    prob = _gate(res)
    if prob:
        return {'error': prob}
    status = int(res.get('status') or 0)
    doc = _json_body(res)
    if status == 404 and doc is not None:
        return {'score': {'source': 'Shodan', 'value': None, 'level': 'low', 'kind': 'shodan',
                          'display': '0 端口 · 0 漏洞', 'ports': 0, 'vulns': 0, 'tags': [], 'flagged': False},
                'flags': {}}
    if status != 200 or not doc:
        return {'error': f'http_{status}' if status else 'parse'}
    ports = doc.get('ports')
    if not isinstance(ports, list):
        msg = str(doc.get('detail') or doc.get('message') or '').lower()
        return {'error': 'rate_limited' if ('limit' in msg or 'rate' in msg) else 'parse'}
    vulns = doc.get('vulns') if isinstance(doc.get('vulns'), list) else []
    tags = [str(t).strip().lower() for t in (doc.get('tags') or []) if isinstance(t, str) and t.strip()]
    flags = {}
    flagged = False
    for tag in tags:
        if tag in _SHODAN_THREAT_TAGS:
            flags[_SHODAN_THREAT_TAGS[tag]] = True
            flagged = True
        if tag in ('cloud', 'datacenter', 'hosting'):
            flags['Server'] = True
    n_ports, n_vulns = len(ports), len(vulns)
    lvl = 'high' if (flagged or n_vulns >= 3) else 'mid' if (n_vulns > 0 or n_ports >= 10) else 'low'
    parts = [f'{n_ports} 端口', f'{n_vulns} CVE' if n_vulns else '0 漏洞']
    if tags:
        parts.append(','.join(tags[:3]))
    hostnames = doc.get('hostnames') if isinstance(doc.get('hostnames'), list) else []
    return {'hostname': _clean_text(hostnames[0], 120) if hostnames else '',
            'score': {'source': 'Shodan', 'value': None, 'level': lvl, 'kind': 'shodan',
                      'display': ' · '.join(parts), 'ports': n_ports, 'portList': ports[:20],
                      'vulns': n_vulns, 'vulnList': [str(v) for v in vulns[:10]], 'tags': tags[:10], 'flagged': flagged},
            'flags': flags}


def parse_ripestat(rir_res, whois_res):
    rir, reg_cc, org, asn = '', '', '', None
    if rir_res and not _gate(rir_res) and int(rir_res.get('status') or 0) == 200:
        doc = _json_body(rir_res) or {}
        data = doc.get('data') if isinstance(doc.get('data'), dict) else {}
        for item in data.get('located_resources') or []:
            if isinstance(item, dict):
                cc = _country_code(item.get('location'))
                if cc:
                    reg_cc = cc
                    break
    if whois_res and not _gate(whois_res) and int(whois_res.get('status') or 0) == 200:
        doc = _json_body(whois_res) or {}
        data = doc.get('data') if isinstance(doc.get('data'), dict) else {}
        for auth in data.get('authorities') or []:
            r = _rir_name(auth)
            if r:
                rir = r
                break
        whois_cc = ''
        for record in data.get('records') or []:
            if not isinstance(record, list):
                continue
            kv = {}
            for row in record:
                if isinstance(row, dict) and isinstance(row.get('key'), str):
                    kv.setdefault(row['key'].lower(), str(row.get('value') or '').strip())
            status_val = (kv.get('status') or '').upper()
            # Filter out customer sub-allocations when falling back to whois country.
            customer_sub = any(tok in status_val for tok in ('ASSIGNED PA', 'SUB-ALLOCATED PA', 'ASSIGNED PI'))
            if not org:
                org = _clean_text(kv.get('org-name') or kv.get('orgname') or kv.get('descr') or kv.get('netname'), 120)
            if not asn and kv.get('origin'):
                asn = _parse_asn(kv.get('origin'))
            if not whois_cc and not customer_sub and kv.get('country'):
                whois_cc = _country_code(kv.get('country'))
        if not reg_cc:
            reg_cc = whois_cc
    return {'rir': rir, 'registered_country': reg_cc, 'org': org, 'asn': asn}


def parse_ipinfo(res):
    prob = _gate(res)
    if prob:
        return {'error': prob}
    if int(res.get('status') or 0) != 200:
        return {'error': f'http_{res.get("status")}'}
    doc = _json_body(res)
    if not doc:
        return {'error': 'parse'}
    asn, org = _split_asn_org(doc.get('org'))
    lat = lon = None
    loc_str = _clean_text(doc.get('loc'), 40)
    if ',' in loc_str:
        a, b = loc_str.split(',', 1)
        lat, lon = _float_coord(a, 90), _float_coord(b, 180)
    flags = {'Bogon': doc['bogon']} if isinstance(doc.get('bogon'), bool) else {}
    return {'asn': asn, 'org': org, 'hostname': _clean_text(doc.get('hostname'), 120),
            'geo_country': _country_code(doc.get('country')), 'city': _clean_text(doc.get('city'), 60),
            'region': _clean_text(doc.get('region'), 60), 'timezone': _clean_text(doc.get('timezone'), 40),
            'lat': lat, 'lon': lon, 'flags': flags}


def parse_cloudflare(res, expected_ip):
    prob = _gate(res)
    if prob:
        return {'error': prob}
    if int(res.get('status') or 0) != 200:
        return {'error': f'http_{res.get("status")}'}
    kv = {}
    for line in (res.get('body') or '').splitlines():
        if '=' in line:
            k, v = line.split('=', 1)
            kv[k.strip()] = v.strip()
    seen_ip, loc = kv.get('ip', ''), kv.get('loc', '')
    if not seen_ip or not loc:
        return {'error': 'parse'}
    try:
        if ipaddress.ip_address(seen_ip) != ipaddress.ip_address(expected_ip):
            return {}
    except ValueError:
        return {'error': 'parse'}
    return {'geo_country': _country_code(loc)}


def parse_dbip(res):
    prob = _gate(res)
    if prob:
        return {'error': prob}
    if int(res.get('status') or 0) != 200:
        return {'error': f'http_{res.get("status")}'}
    doc = _json_body(res)
    if not doc:
        return {'error': 'parse'}
    if isinstance(doc.get('errorCode'), str):
        err = doc['errorCode']
        return {'error': 'rate_limited' if ('LIMIT' in err or 'BLOCKED' in err) else 'error'}
    cc = _country_code(doc.get('countryCode'))
    if not cc:
        return {'error': 'parse'}
    return {'geo_country': cc, 'city': _clean_text(doc.get('city'), 60), 'region': _clean_text(doc.get('stateProv'), 60)}


def parse_ipwhois(res):
    prob = _gate(res)
    if prob:
        return {'error': prob}
    if int(res.get('status') or 0) != 200:
        return {'error': f'http_{res.get("status")}'}
    doc = _json_body(res)
    if not doc:
        return {'error': 'parse'}
    if doc.get('success') is False:
        msg = str(doc.get('message') or '').lower()
        return {'error': 'rate_limited' if 'limit' in msg else 'error'}
    conn = doc.get('connection') if isinstance(doc.get('connection'), dict) else {}
    tz = doc.get('timezone') if isinstance(doc.get('timezone'), dict) else {}
    return {'asn': _parse_asn(conn.get('asn')), 'org': _clean_text(conn.get('org') or conn.get('isp'), 120),
            'geo_country': _country_code(doc.get('country_code')), 'city': _clean_text(doc.get('city'), 60),
            'region': _clean_text(doc.get('region'), 60), 'timezone': _clean_text(tz.get('id'), 40),
            'lat': _float_coord(doc.get('latitude'), 90), 'lon': _float_coord(doc.get('longitude'), 180)}


def reverse_dnsbl_name(ip: str, zone: str) -> str:
    """RFC 5782 reversed query name for IPv4 octets or IPv6 nibbles."""
    addr = ipaddress.ip_address(ip)
    if addr.version == 4:
        rev = '.'.join(reversed(str(addr).split('.')))
    else:
        rev = '.'.join(reversed(addr.exploded.replace(':', '')))
    return f'{rev}.{zone}'


def classify_dnsbl_reply(reply: dict) -> str:
    """Classify one net.dns result into clean | listed | refused."""
    if not isinstance(reply, dict) or reply.get('error'):
        return 'refused'
    rcode = str(reply.get('rcode') or '').upper()
    if rcode == 'NXDOMAIN':
        return 'clean'
    if rcode != 'NOERROR':
        return 'refused'
    answers = reply.get('answers') or []
    if not answers:
        return 'clean'
    verdict = 'clean'
    for raw in answers:
        try:
            a = ipaddress.ip_address(str(raw))
        except ValueError:
            return 'refused'
        if a.version != 4:
            return 'refused'
        octets = a.packed
        # RFC 5782: 127.255.255.0/24 (and 127.255.*) are policy/query-refused codes, not listings.
        if octets[0] != 127 or octets[1] == 255:
            return 'refused'
        verdict = 'listed'
    return verdict


def summarize_dnsbl(zones, results):
    by_id = {r.get('id'): r for r in (results or []) if isinstance(r, dict)}
    listed_by, clean, refused = [], 0, 0
    for name, zone, *_ in zones:
        verdict = classify_dnsbl_reply(by_id.get(zone))
        if verdict == 'listed':
            listed_by.append(name)
        elif verdict == 'clean':
            clean += 1
        else:
            refused += 1
    total = len(zones)
    answered = clean + len(listed_by)
    return {'checked': total, 'clean': clean, 'listed': len(listed_by), 'listedBy': listed_by,
            'marked': 0, 'answered': answered, 'failed': refused, 'unknown': 0}


def summarize_mail_banners(results):
    by_id = {r.get('id'): r for r in (results or []) if isinstance(r, dict)}
    providers = []
    # Keep the legacy wire key for older clients. A 220 greeting says nothing about delivery.
    deliverable = rejected = blocked = 0
    for pid, name, _ in MAIL_PROVIDERS:
        r = by_id.get(pid) or {}
        code = int(r.get('code') or 0)
        err = str(r.get('error') or '')
        if code == 220:
            status = 'deliverable'
            deliverable += 1
        elif 400 <= code < 600:
            status = 'rejected'
            rejected += 1
        elif err == 'no_address':
            status = 'no_address'
        elif err in ('timeout', 'connect'):
            status = 'blocked'
            blocked += 1
        else:
            status = 'unknown'
        providers.append({'id': pid, 'name': name, 'status': status, 'code': code or None, 'banner': _clean_text(r.get('banner'), 120)})
    if deliverable > 0:
        port25, state = True, 'open'
    elif rejected > 0:
        port25, state = True, 'rejected'
    elif blocked > 0:
        port25, state = False, 'blocked'
    else:
        port25, state = False, 'unknown'
    return {'port25': port25, 'port25State': state, 'providers': providers,
            'deliverable': deliverable, 'rejected': rejected, 'blocked': blocked}


def build_http_requests(ip: str, family: int):
    """Build the two batches: family-bound Cloudflare trace and family-flexible 9-source queries."""
    cf_url = 'https://[2606:4700:4700::1111]/cdn-cgi/trace' if family == 6 else 'https://1.1.1.1/cdn-cgi/trace'
    cf_req = [{'id': 'cloudflare', 'url': cf_url, 'timeoutMs': 8000, 'responseHeaders': WAF_HEADERS, 'bodyLimit': 4096}]
    reqs = [
        {'id': 'scamalytics', 'url': f'https://scamalytics.com/ip/{ip}', 'headers': {'User-Agent': _UA},
         'timeoutMs': 12000, 'responseHeaders': WAF_HEADERS, 'bodyLimit': 65536},
        {'id': 'proxycheck', 'url': f'https://proxycheck.io/v2/{ip}?vpn=1&asn=1&risk=1', 'timeoutMs': 10000,
         'responseHeaders': WAF_HEADERS, 'bodyLimit': 16384},
        {'id': 'ipapi', 'url': f'https://api.ipapi.is/?q={ip}', 'timeoutMs': 10000,
         'responseHeaders': WAF_HEADERS, 'bodyLimit': 32768},
        {'id': 'ripestat_rir', 'url': f'https://stat.ripe.net/data/rir-stats-country/data.json?resource={ip}&sourceapp=openbear',
         'timeoutMs': 20000, 'responseHeaders': WAF_HEADERS, 'bodyLimit': 32768},
        {'id': 'ripestat_whois', 'url': f'https://stat.ripe.net/data/whois/data.json?resource={ip}&sourceapp=openbear',
         'timeoutMs': 20000, 'responseHeaders': WAF_HEADERS, 'bodyLimit': 65536},
        {'id': 'ipinfo', 'url': f'https://ipinfo.io/{ip}/json', 'headers': {'Accept': 'application/json'},
         'timeoutMs': 10000, 'responseHeaders': WAF_HEADERS, 'bodyLimit': 16384},
        {'id': 'dbip', 'url': f'https://api.db-ip.com/v2/free/{ip}', 'timeoutMs': 10000,
         'responseHeaders': WAF_HEADERS, 'bodyLimit': 8192},
        {'id': 'ipwhois', 'url': f'https://ipwho.is/{ip}', 'timeoutMs': 10000,
         'responseHeaders': WAF_HEADERS, 'bodyLimit': 16384},
    ]
    if family == 4:
        reqs.extend([
            {'id': 'greynoise', 'url': f'https://api.greynoise.io/v3/community/{ip}', 'timeoutMs': 10000,
             'responseHeaders': WAF_HEADERS, 'bodyLimit': 16384},
            {'id': 'shodan', 'url': f'https://internetdb.shodan.io/{ip}', 'timeoutMs': 10000,
             'responseHeaders': WAF_HEADERS, 'bodyLimit': 32768},
        ])
    return cf_req, reqs


def aggregate_direct(ip: str, family: int, raw_http: dict, dnsbl_summary: dict, mail_summary: dict, *, unlock_map=None):
    """Turn parsed responses from all 10 providers, DNSBL and SMTP checks into one IP quality summary."""
    from app.servers import ip_quality

    parsed = {
        'Scamalytics': parse_scamalytics(raw_http.get('scamalytics')),
        'ProxyCheck': parse_proxycheck(raw_http.get('proxycheck')),
        'ipapi.is': parse_ipapi(raw_http.get('ipapi')),
        'RIPEstat': parse_ripestat(raw_http.get('ripestat_rir'), raw_http.get('ripestat_whois')),
        'IPinfo': parse_ipinfo(raw_http.get('ipinfo')),
        'Cloudflare': parse_cloudflare(raw_http.get('cloudflare'), ip),
        'DB-IP': parse_dbip(raw_http.get('dbip')),
        'IPWHOIS': parse_ipwhois(raw_http.get('ipwhois')),
    }
    if family == 4:
        parsed['GreyNoise'] = parse_greynoise(raw_http.get('greynoise'))
        parsed['Shodan'] = parse_shodan(raw_http.get('shodan'))

    # 5 independent geolocation sources (ProxyCheck excluded because it mirrors DB-IP).
    geos = []
    for name in ('IPinfo', 'Cloudflare', 'IPWHOIS', 'DB-IP', 'ipapi.is'):
        d = parsed.get(name) or {}
        if d.get('geo_country'):
            geos.append({'source': name, 'country': d['geo_country'], 'region': d.get('region') or '', 'city': d.get('city') or ''})

    # Choose consensus operational geolocation for header/map, while keeping all 5 sources visible.
    geo_counts = {}
    for g in geos:
        geo_counts[g['country']] = geo_counts.get(g['country'], 0) + 1
    top_country = max(geo_counts, key=lambda c: (geo_counts[c], c == (parsed['IPinfo'].get('geo_country') or ''))) if geo_counts else ''
    primary_geo = next((g for g in geos if g['country'] == top_country and g['city']), None) or (geos[0] if geos else {})
    lat = next((parsed[n].get('lat') for n in ('IPinfo', 'IPWHOIS', 'ipapi.is') if parsed[n].get('lat') is not None), None)
    lon = next((parsed[n].get('lon') for n in ('IPinfo', 'IPWHOIS', 'ipapi.is') if parsed[n].get('lon') is not None), None)
    tz = next((parsed[n].get('timezone') for n in ('IPinfo', 'IPWHOIS', 'ipapi.is') if parsed[n].get('timezone')), '')
    rir = parsed['RIPEstat'].get('rir') or parsed['ipapi.is'].get('rir') or ''
    registered = parsed['RIPEstat'].get('registered_country') or parsed['ipapi.is'].get('registered_country') or ''

    asn = next((parsed[n].get('asn') for n in ('RIPEstat', 'ipapi.is', 'IPinfo', 'ProxyCheck', 'IPWHOIS') if parsed[n].get('asn')), None)
    org = next((parsed[n].get('org') for n in ('ipapi.is', 'IPinfo', 'RIPEstat', 'ProxyCheck', 'IPWHOIS') if parsed[n].get('org')), '')

    usage_map, company_map = {}, {}
    raw_asn_types, raw_comp_types = [], []
    for name in ('ipapi.is', 'ProxyCheck'):
        d = parsed.get(name) or {}
        if d.get('asn_usage'):
            usage_map[name] = USAGE_LABELS.get(d['asn_usage'], d['asn_usage'])
            raw_asn_types.append((name, d['asn_usage']))
        if d.get('company_usage'):
            company_map[name] = USAGE_LABELS.get(d['company_usage'], d['company_usage'])
            raw_comp_types.append((name, d['company_usage']))
    dual_isp = bool(raw_asn_types and raw_comp_types and raw_asn_types[0][1] == 'residential' and raw_comp_types[0][1] == 'residential')
    unique_asn_types = sorted({t for _, t in raw_asn_types})
    type_conflicts = [{'source': n, 'type': USAGE_LABELS.get(t, t)} for n, t in raw_asn_types] if len(unique_asn_types) > 1 else []

    scores = []
    score_order = ('Scamalytics', 'ProxyCheck', 'ipapi.is', 'GreyNoise', 'Shodan') if family == 4 else ('Scamalytics', 'ProxyCheck', 'ipapi.is')
    for name in score_order:
        d = parsed.get(name) or {}
        if d.get('score'):
            scores.append(d['score'])
        else:
            scores.append({'source': name, 'value': None, 'level': None, 'error': d.get('error') or 'unavailable'})

    known = [s['value'] for s in scores if s.get('value') is not None]

    # 7 risk factors cross-validated across all responding sources + local Bogon check.
    is_bogon = not ipaddress.ip_address(ip).is_global or ipaddress.ip_address(ip).is_multicast
    votes = {key: {} for key, _ in DIRECT_FACTORS}
    votes['Bogon']['RFC'] = is_bogon
    for name, d in parsed.items():
        for k, v in (d.get('flags') or {}).items():
            if k in votes and isinstance(v, bool):
                votes[k][name] = v
    factors = []
    for key, label in DIRECT_FACTORS:
        fv = votes[key]
        flagged = sorted(src for src, hit in fv.items() if hit is True)
        factors.append({'key': key, 'name': label, 'flagged': len(flagged), 'total': len(fv), 'by': flagged})

    kind = ''
    if top_country and registered:
        kind = '原生IP' if top_country == registered else '广播IP'

    # Reuse live unlock results for scene scoring when available.
    media = []
    if isinstance(unlock_map, dict):
        for uk, mk, mname in (('tiktok', 'TikTok', 'TikTok'), ('reddit', 'Reddit', 'Reddit'), ('openai', 'ChatGPT', 'ChatGPT')):
            entry = unlock_map.get(uk)
            if isinstance(entry, dict) and entry.get('state') in ('ok', 'blocked', 'limited'):
                st = '解锁' if entry['state'] == 'ok' else '屏蔽' if entry['state'] == 'blocked' else '仅自制'
                media.append({'key': mk, 'name': mname, 'status': st, 'region': entry.get('region') or '', 'type': entry.get('mode') or ''})

    mail = {**mail_summary, **dnsbl_summary}
    summary = {
        'source': 'direct',
        'location': {
            'lat': lat, 'lon': lon,
            'city': primary_geo.get('city') or '', 'subdivision': primary_geo.get('region') or '',
            'country': top_country, 'countryName': '',
            'registered': registered, 'registeredName': '',
            'rir': rir, 'timezone': tz, 'geos': geos,
        },
        'asn': str(asn) if asn else '', 'org': org, 'kind': kind,
        'usage': usage_map, 'company': company_map, 'dualIsp': dual_isp, 'typeConflicts': type_conflicts,
        'scores': scores,
        'risk': {'value': max(known) if known else None, 'level': _level_from_score(max(known)) if known else None, 'sources': len(known)},
        'factors': factors, 'media': media, 'mail': mail,
    }
    summary['purity'] = ip_quality.purity(summary)
    summary['scenes'] = ip_quality.scenes(summary, summary['purity']['value'])
    return summary


async def measure_direct(service, owner: int, server_id: str, ip: str, family: int, *, unlock_map=None) -> dict:
    """Run all 10 HTTP providers, DNSBL zones and 8 SMTP banner checks on the node in parallel."""
    cf_req, other_reqs = build_http_requests(ip, family)
    zones = [z for z in DNSBL_ZONES if (z[3] if family == 6 else z[2])]
    dns_queries = [{'id': z[1], 'name': reverse_dnsbl_name(ip, z[1]), 'type': 'A', 'timeoutMs': 4000} for z in zones]
    smtp_targets = [{'id': pid, 'host': mx, 'port': 25, 'timeoutMs': 5000} for pid, _, mx in MAIL_PROVIDERS]

    async def call_safe(method, params, timeout):
        try:
            return await service._node_call(owner, server_id, method, params, timeout=timeout)
        except Exception:
            return {}

    cf_reply, other_reply, dns_reply, smtp_reply = await asyncio.gather(
        call_safe('net.http', {'family': family, 'requests': cf_req}, 20),
        call_safe('net.http', {'family': 0, 'requests': other_reqs}, 45),
        call_safe('net.dns', {'queries': dns_queries}, 25),
        call_safe('net.smtp_banner', {'family': family, 'targets': smtp_targets}, 20),
    )

    if not any(isinstance(reply, dict) and reply.get('results')
               for reply in (cf_reply, other_reply, dns_reply, smtp_reply)):
        raise InstanceError('ip_quality_no_response', 502)

    raw_http = {}
    for reply in (cf_reply, other_reply):
        for item in (reply or {}).get('results') or []:
            if isinstance(item, dict) and item.get('id'):
                raw_http[item['id']] = item

    # RIPEstat cold-cache lookups often time out on the first hit and answer immediately on retry.
    retry_reqs = [r for r in other_reqs if r['id'] in ('ripestat_rir', 'ripestat_whois')
                  and (raw_http.get(r['id']) or {}).get('error') == 'timeout']
    if retry_reqs:
        retry_reply = await call_safe('net.http', {'family': 0, 'requests': retry_reqs}, 25)
        for item in (retry_reply or {}).get('results') or []:
            if isinstance(item, dict) and item.get('id'):
                raw_http[item['id']] = item

    dnsbl_summary = summarize_dnsbl(zones, (dns_reply or {}).get('results'))
    mail_summary = summarize_mail_banners((smtp_reply or {}).get('results'))
    summary = aggregate_direct(ip, family, raw_http, dnsbl_summary, mail_summary, unlock_map=unlock_map)
    return {'atMs': int(time.time() * 1000), 'family': f'IPv{family}', 'ip': ip, **summary}
