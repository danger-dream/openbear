"""Short-lived desktop relay credentials, scoped to one destination on the mesh."""
from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import re
import secrets

from app.servers import mesh_geo, mesh_path
from app.servers.mesh_config import address, endpoint_host, front_exits, is_site, public_port

FEATURE = 'mesh.turn'
LIFETIME = 4 * 3600


def configure(configs, facts, service):
    """Only the relay itself receives its key. Keep it out of the editable document and facts."""
    for sid, config in configs.items():
        me = config['self']
        fact = facts.get(sid, {})
        if not me.get('stun') or FEATURE not in fact.get('features', ()) or front_exits(facts, sid):
            continue
        # Stable across reconciles, distinct per network and enrolled machine.
        context = f"OpenBear/desktop-turn/v1\0{config['network']['id']}\0{sid}\0{fact.get('publicKey', '')}"
        me['turnKey'] = hashlib.sha256(service.identity.sign(context.encode())).hexdigest()
    return configs


def config_view(config):
    """A diagnostic copy only; the original is delivered to the node and hashed unchanged."""
    if not config or 'turnKey' not in (config.get('self') or {}):
        return config
    return {**config, 'self': {k: v for k, v in config['self'].items() if k != 'turnKey'}}


def credential(key, target, now):
    user = f'{now // 1000 + LIFETIME}:{secrets.token_hex(12)}:{target}'
    password = base64.b64encode(hmac.digest(key.encode(), user.encode(), 'sha256')).decode()
    return {'username': user, 'credential': password}


def viewer_region(source, hint, cached):
    """No third-party lookup of the viewer's address. Use local data when available;
    the browser's locale is just a tie breaker when nothing is known about the IP."""
    if cached and cached.get('country'):
        return cached['country']
    store = mesh_geo.store()
    if store and store.sets:
        try:
            ip = ipaddress.ip_address(source)
        except ValueError:
            ip = None
        if ip and ip.is_global:
            candidates = {str(ipaddress.ip_network((ip, bits), strict=False)) for bits in range(ip.max_prefixlen + 1)}
            for name, nets in store.sets.items():
                if not candidates.isdisjoint(nets):
                    return {'香港特别行政区': 'HK', '澳门特别行政区': 'MO', '台湾省': 'TW'}.get(name, 'CN')
    return hint if isinstance(hint, str) and re.fullmatch('[A-Z]{2}', hint) else ''


def _targets(members, sid, lan):
    # Never take a forwarding target from the browser or its SDP. A gateway
    # export alone is not sufficient: it must contain an enrolled desktop IP.
    if sid in members:
        yield sid, ipaddress.ip_address(members[sid]['address'])
        return
    for host in lan:
        ip = ipaddress.ip_address(host)
        for gateway, member in members.items():
            subnets = (member.get('gateway') or {}).get('subnets', ())
            if any(ip in ipaddress.ip_network(n) for n in subnets):
                yield gateway, ip


def select(doc, configs, facts, confirmed, statuses, sid, lan, region, now):
    members = {m['serverId']: m for m in doc['members'] if not m.get('removing') and m['address']}
    roles = {k: m['role'] for k, m in members.items()}
    targets = list(_targets(members, sid, lan))
    ranked = []
    for key, member in members.items():
        fact = facts.get(key, {})
        me = configs.get(key, {}).get('self', {})
        if (key not in confirmed or not me.get('turnKey') or not member.get('stun') or not member['listen']['udp']
                or FEATURE not in fact.get('features', ()) or not fact.get('online') or fact.get('incompatible')
                or front_exits(facts, key) or is_site(member) or member.get('announce') is False):
            continue
        host, port = endpoint_host(member, facts), public_port(member, 'udp')
        if not host or not port:
            continue
        for dest, target in targets:
            if dest != sid and key != dest and not any(target in ipaddress.ip_network(r) for r in me.get('gatewayRoutes', ())):
                continue
            path = mesh_path.find(key, dest, roles, statuses, configs, now) if key != dest else {'rttMs': 0}
            rtt = path['rttMs']
            ranked.append((rtt is None, rtt or 0, key, address(host, port), str(target)))
    # Reserve the shortest measured mesh path even when the browser reaches
    # the controller through a proxy. The second slot covers its apparent region
    # only with a reachable relay (unless no relay has a measured path yet).
    ranked.sort()
    nearby = next((item for item in ranked if (not item[0] or ranked[0][0]) and region and facts[item[2]].get('region') == region), None)
    if nearby and nearby != ranked[0]:
        ranked.insert(1, nearby)
    result, used = [], set()
    for _, _, key, endpoint, target in ranked:
        if endpoint in used:
            continue
        used.add(endpoint)
        me = configs[key]['self']
        result.append({'urls': f'turn:{endpoint}?transport=udp', 'name': facts[key]['name'], 'address': me['address'],
                       **credential(me['turnKey'], target, now)})
        if len(result) == 2:
            break
    return result
