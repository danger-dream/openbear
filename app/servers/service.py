"""Servers page: one registry for SSH targets and monitored nodes, the node
hub and its metrics. SSH connection material stays in the instance registry."""
from __future__ import annotations

import asyncio
import base64
import contextlib
import copy
import datetime as dt
import ipaddress
import json
import logging
import os
import re
import secrets
import shlex
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import aiohttp
from aiohttp import WSMsgType, web
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app import versioning
from app.ddns.service import Ddns
from app.instances.contracts import InstanceError
from app.instances.servers import LOCAL, _ssh
from app.servers import compat, desktop_components, geo, install, node_packages, releases, remote
from app.servers import files as file_ops
from app.servers import front as fronts
from app.servers import ip_quality
from app.servers import latency as latencies
from app.servers import profile as profiles
from app.servers import reminders as reminder_rules
from app.servers.bench import Benchmarks
from app.servers.bgp import Bgp
from app.servers.checks import DOMESTIC, clean_switches, server_region
from app.servers.client_management import ClientManagement
from app.servers.front import Fronts
from app.servers.ip_intel import IpIntel
from app.servers.route import RouteChecks, retier, without_hops
from app.servers.unlock import UnlockChecks
from app.servers.unlock_full import FullUnlock
from app.servers.browser import NodeBrowsers
from app.servers.desktop import DesktopManager
from app.servers.hub import ADDRESS_FIELDS, REPORT_INTERVAL, NodeHub, clean_ip
from app.servers.mesh import PUBLIC_IPS, Mesh
from app.servers.metrics import DISK_RANGES, RANGES, TRAFFIC_UNITS, MetricsStore, clean_retention
from app.servers.net import NetTools
from app.servers.node_removal import Removals
from app.servers.onboarding import (
    MESH_ACCESS,
    MESH_ACCESS_FEATURE,
    Onboarding,
    clean_access,
    resolve,
    uses_mesh,
)
from app.servers.reminders import Reminders
from app.servers.schema import migrate
from app.servers.transfers import Transfers
from app.update.client import ClientUpdates
from app.webhooks.repository import many, one

log = logging.getLogger(__name__)

DEFAULT_TIMEZONE = 'Asia/Shanghai'
TERMINAL_IDLE_S = 30 * 60
TERMINAL_POLL_S = 60  # how often an idle terminal is looked at
EXEC_LOG_KEEP = 200
# host.top, host.details and host.kill: the busiest processes, the machine in detail, ending a process.
HOST_FEATURE = 'host'
PROCESS_SORTS = ('cpu', 'mem', 'io', 'conn', 'net')
PROCESS_LIMIT = 10
BATCH_PARALLEL = 8
FILE_CHUNK = 1024 * 1024
EDIT_LIMIT = 4 * 1024 * 1024
MAX_EDITS = 100
JOB_WAIT_MAX = 300
JOB_COMMAND_MAX = 8000
JOB_STDIN_MAX = 1024 * 1024
JOB_ORIGIN_KEEP = 500
# How often records of background jobs still saying started are looked up on their nodes, and how
# long after its start a job its node does not list is taken as forgotten rather than just started.
JOB_END_SWEEP_S = 60
JOB_GONE_MS = 10 * 60_000
# Stopping a node's jobs and the server's benchmarks before it is deleted or uninstalled takes at most this long altogether.
WORK_STOP_TIMEOUT = 30
# Output kept in memory while job_wait looks for a pattern; a match must fit in it.
JOB_MATCH_WINDOW = 256 * 1024
# job_wait asks the node at most this often, even while every answer brings more output.
JOB_WAIT_ROUND_S = 0.5
# How long one look for the pattern may take. It runs in its own process: re holds the GIL, so a
# pattern that backtracks without end would stop every thread of the controller, not only its own.
JOB_MATCH_TIMEOUT_S = 2
_MATCHER = ('import json,re,sys\n'
            'd=json.load(sys.stdin)\n'
            'm=re.compile(d["p"],re.M).search(d["s"])\n'
            'print(json.dumps(m and [m.start(),m.end()]))')
# A node's location is looked up at most this often, however often its address changes.
GEO_EVERY_S = 600
# How long an update waits for the node to come back running the build it was sent.
NODE_CONFIRM_S = 120
# How long a listing waits for the check 接收测试版 changing starts, before answering with the
# pick it has (the check goes on and the next listing has it).
SWITCH_WAIT_S = 15
# Automatic node updates: how often every node is looked at, how long after a node comes
# online it is, and how long a build that failed to go onto a node is left alone.
AUTO_UPDATE_EVERY = 600
AUTO_UPDATE_DELAY = 30
AUTO_UPDATE_RETRY = 6 * 3600
# Update states a node can be brought out of by installing the target build.
UPDATABLE = frozenset({'required', 'available', 'mismatch'})


def stale_location(stored, info):
    """Whether the flag's country or the addresses' network (ASN, operator) was looked up for
    other addresses than the node reports now."""
    ip, ips = info.get('ipv4') or info.get('ipv6'), [info.get('ipv4') or '', info.get('ipv6') or '']
    return bool(ip) and ((stored.get('geo') or {}).get('ip') != ip or (stored.get('network') or {}).get('ips') != ips)


def short_build(build):
    """The first 12 hex digits of a build's sha256, as shown to people and the model."""
    return str(build or '')[:12]


def _judged(result, judge):
    """The outcome of a command that ran to its end, by judge when the caller gave one."""
    if judge and result.get('outcome') in ('ok', 'failed'):
        result['outcome'] = 'ok' if judge(result) else 'failed'


def _job_outcome(job):
    """A background job's end for its record by its exit code, '' while it runs. Stopped is a stop
    asked for; interrupted, its machine restarted under it, says nothing of how it would have gone."""
    state = job.get('state')
    if state == 'running' or not state:
        return ''
    if state == 'stopped':
        return 'stopped'
    if state == 'exited':
        return 'ok' if job.get('exitCode') == 0 else 'failed'
    return 'unknown'


def node_facts(session=None, stored=None):
    """What deciding about a node's version needs: from its live session, else as last recorded.
    features is None when it is not known which the node has (recorded before they were kept)."""
    if session is not None:
        top = getattr(session, 'protocol', 1)
        return {'version': session.version, 'build': session.build, 'info': session.info, 'features': session.features,
                'protocol': (getattr(session, 'protocol_min', top), top)}
    stored = stored or {}
    features = stored.get('features')
    top = stored.get('protocol', 1)
    return {'version': stored.get('version', ''), 'build': stored.get('build', ''), 'info': stored.get('info') or {},
            'features': frozenset(features) if isinstance(features, list) else None, 'protocol': (stored.get('protocolMin', top), top)}


def mesh_reason(sid, access):
    """Why a server cannot choose ap-mesh ('' when it can), by mesh.access(): local, not_member
    (not in the applied mesh) or node_outdated (a member whose node lacks MESH_ACCESS_FEATURE)."""
    _, members, eligible = access
    return 'local' if sid == LOCAL else '' if sid in eligible else 'node_outdated' if sid in members else 'not_member'


def update_state(built, facts, withdrawn=frozenset()):
    """Where a node stands against the build this controller would put on it.

    First whether it runs exactly that build (by sha256); only when it does not, the version,
    features and protocol say which way it is off and how urgent that is:
      current   runs the target build (or, not saying its build, the target version)
      required  lacks a feature this controller needs, speaks no protocol in common with it,
                or runs a withdrawn version
      available the target is newer (by app.versioning: a development build moves on to a
                later development build or release), or the node runs an unknown version
      mismatch  same version, another build
      ahead     newer than the target
      ''        no target build for its platform, and nothing it must have
    downgrade: the target is older than the node. That is never updatable (so never automatic)
    except off a withdrawn version; only asked for explicitly (update_node downgrade=True).
    """
    info = facts.get('info') or {}
    binary = ((built or {}).get('binaries') or {}).get(install.binary_name(install.platform_of(info), info.get('arch', '')))
    version, build = str(facts.get('version') or ''), str(facts.get('build') or '')
    target, source = (built or {}).get('version', ''), (built or {}).get('source', '')
    missing = releases.missing_features(facts.get('features'))
    protocol_ok = compat.common(compat.PROTOCOL, facts.get('protocol') or (1, 1)) is not None
    pulled = version in withdrawn
    downgrade = bool(binary) and versioning.valid(target) and versioning.newer(version, target)
    if binary and build and binary['sha256'] == build:
        state = 'current'
    elif not protocol_ok or missing or pulled:
        state = 'required'
    elif not binary:
        state = ''
    elif versioning.newer(target, version):
        state = 'available'
    elif downgrade:
        state = 'ahead'
    elif not build:
        state = 'current'
    else:
        state = 'mismatch'
    return {'state': state, 'updatable': state in UPDATABLE and bool(binary) and (not downgrade or pulled), 'downgrade': state != 'current' and downgrade,
            'missing': missing, 'protocolOk': protocol_ok, 'withdrawn': pulled, 'target': {'version': target, 'source': source, 'build': short_build(binary['sha256'])} if binary else None}


def node_source(built, facts):
    """Where the build a node runs comes from: local (this controller's node/bin), release,
    prerelease (beta/rc), dev, or unknown. Judged by the target's sha256 when it matches, else
    by the version the node reports."""
    info = facts.get('info') or {}
    binary = ((built or {}).get('binaries') or {}).get(install.binary_name(install.platform_of(info), info.get('arch', '')))
    if binary and facts.get('build') and binary['sha256'] == facts['build'] and built.get('source') == 'local':
        return 'local'
    version = versioning.parse(facts.get('version'))
    if version is None:
        return 'unknown'
    return {'dev': 'dev', 'beta': 'prerelease', 'rc': 'prerelease'}.get(version.stage, 'release')


def _listed_order(item):
    # Servers without a node always come after those with one.
    return not item['node'], not item['local'] and 'sort' not in item['profile'], item['profile'].get('sort', 0), item['name'].lower()


def now_ms():
    return int(time.time() * 1000)


def _run_view(run):
    """A 全部更新 run as the page reads it: done counts the results in."""
    return {**run, 'active': list(run['active']), 'items': list(run['items']), 'done': len(run['items'])}


def dumps(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


# Command output cut to fit keeps its start and, larger, its end, with this mark where the
# middle was: the same one new nodes put in output over their own cap.
CLIP_MARK = '\n…（省略 {} 字节）…\n'


def clip_output(text, limit):
    """(text, cut): text within about limit characters, its first fifth and the rest from the
    end around a mark naming how many bytes (UTF-8) were left out."""
    text = text or ''
    if len(text) <= limit:
        return text, False
    head = limit // 5
    tail = max(1, limit - head - len(CLIP_MARK) - 8)
    omitted = len(text[head:len(text) - tail].encode('utf-8', errors='replace'))
    return text[:head] + CLIP_MARK.format(omitted) + text[len(text) - tail:], True


# What the node's Go net.IP IsLoopback/IsPrivate accept; Python's is_private
# also covers link-local, documentation and reserved ranges the node refuses.
# As the node allows: loopback, private networks and 100.64.0.0/10 (the mesh's addresses).
PLAIN_HTTP_NETWORKS = tuple(ipaddress.ip_network(n) for n in ('127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10',
                                                               '::1/128', 'fc00::/7'))


def node_url(raw):
    """Same policy as the node: https, or http only to loopback/private literals."""
    value = str(raw or '').strip().rstrip('/')
    if not value:
        return ''
    # The URL goes into install commands and the node's own parser; neither
    # takes whitespace, control or quoting characters.
    if any(ord(c) <= 32 or ord(c) == 127 or c in '"\'<>\\^`{|}' for c in value):
        raise InstanceError('invalid_node_url')
    parts = urlsplit(value)
    try:
        parts.port
    except ValueError:
        raise InstanceError('invalid_node_url') from None
    if parts.scheme not in {'http', 'https'} or not parts.hostname or '@' in parts.netloc or parts.query or parts.fragment:
        raise InstanceError('invalid_node_url')
    if parts.scheme == 'http' and parts.hostname != 'localhost':
        try:
            ip = ipaddress.ip_address(parts.hostname)
        except ValueError:
            raise InstanceError('node_url_requires_https') from None
        if ip.version == 6 and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        if not any(ip in network for network in PLAIN_HTTP_NETWORKS if network.version == ip.version):
            raise InstanceError('node_url_requires_https')
    return value


_STUN_ENTRY = re.compile(r'^(?:stun:)?(\[[0-9a-fA-F:.]{2,45}\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(?::(\d{1,5}))?$')
# What asks STUN (remote desktop, dynamic DNS) asks at most this many: a node's dynamic DNS probe takes no more.
MAX_STUN = 4
DEFAULT_STUN = ('stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302')


def clean_stun_servers(raw):
    """Normalize the STUN servers the user entered to stun:host:port (default port 3478); empty list means automatic."""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_STUN:
        raise InstanceError('invalid_stun_servers')
    out = []
    for item in raw:
        if not isinstance(item, str):
            raise InstanceError('invalid_stun_servers')
        text = item.strip()
        if not text:
            continue
        m = _STUN_ENTRY.fullmatch(text)
        if not m:
            raise InstanceError('invalid_stun_servers')
        host, port_s = m.group(1), m.group(2)
        if host.startswith('['):
            try:
                ipaddress.ip_address(host[1:-1])
            except ValueError:
                raise InstanceError('invalid_stun_servers') from None
        port = int(port_s) if port_s else 3478
        if not 1 <= port <= 65535:
            raise InstanceError('invalid_stun_servers')
        url = f'stun:{host}:{port}'
        if url not in out:
            out.append(url)
    return out


def stun_for_family(urls, family):
    # DNS names resolve on the probing node, not necessarily on the controller's network.
    result = []
    for url in urls:
        host = url.removeprefix('stun:').rpartition(':')[0].strip('[]')
        try:
            ip = ipaddress.ip_address(host)
        except ValueError:
            pass
        else:
            if (ip.version == 6) != (family == 'v6'):
                continue
        result.append(url)
    return result


class ServerService:
    def __init__(self, db, host, instances):
        self.db, self.host, self.instances = db, host, instances
        self.hub = NodeHub(self)
        self.metrics = MetricsStore(Path(db.path).expanduser().parent / 'server-metrics.db')
        self.installs = {}
        self.tasks = set()
        self.geo_pending = set()
        self.geo_at = {}  # server id -> monotonic time of its last location lookup
        self.network_gate = asyncio.Semaphore(4)
        self.access_applying = set()
        self.http = None
        self.identity = None
        self.jobs = {}
        self.file_jobs = {}
        self.transfers = Transfers(self)
        self.reminders = Reminders(self)
        self.onboarding = Onboarding(self)
        self.browsers = NodeBrowsers(self)
        self.mesh = Mesh(self)
        self.ddns = Ddns(self)
        self.net = NetTools(self)
        self.bench = Benchmarks(self)
        self.unlock = UnlockChecks(self)
        self.unlock_full = FullUnlock(self)
        self.route = RouteChecks(self)
        self.ipchecks = ip_quality.IpChecks(self)
        self.front = Fronts(self)
        self.latency = latencies.Latency(self)
        self.bgp = Bgp(self)
        self.intel = IpIntel(self)
        self.desktop = DesktopManager(self)
        self.components = desktop_components.Components(self)
        self.removals = Removals(self)
        self.client_updates = ClientUpdates(Path(db.path).expanduser().parent / 'client-bin', self.prerelease)
        self.clients = ClientManagement(self)
        # Node updates under way, relays updating one at a time, and builds that would not
        # go onto a node automatically: (server id, sha256) -> when it last failed.
        self.node_updates = set()
        self.node_downloads = {}  # server -> (binary name, running node's User-Agent, requested digest)
        self.auto_dispatch = {}
        self.relay_updates = asyncio.Lock()
        # owner -> the last 全部更新 from the page (start_node_updates).
        self.update_runs = {}
        self.auto_failed = {}
        self.auto_pending = set()

    @property
    def registry(self):
        return self.instances.servers

    async def start(self):
        self.instances.require_controller()
        await self.registry.migrate()
        await migrate(self.db)
        await self.transfers.load()
        await self._load_identity()
        await self._metrics_settings(await self.settings())
        await self.metrics.start()
        self.http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=20), cookie_jar=aiohttp.DummyCookieJar(), trust_env=False)
        await self.latency.start()
        self.reminders.start()
        await self.browsers.refresh()
        await self.mesh.start()
        await self.ddns.start()
        await self.bench.start()
        releases.configure(Path(self.db.path).expanduser().parent / 'node-bin', prerelease=self.prerelease)
        if not os.environ.get('PYTEST_CURRENT_TEST') and os.environ.get('OPENBEAR_DISABLE_UPDATE_CHECK') != '1':
            self.spawn(self.client_updates.loop())
            self.spawn(releases.loop(self.servers_enabled))
            self.spawn(self._auto_update_loop())
        if not os.environ.get('PYTEST_CURRENT_TEST'):
            self.spawn(self.unlock.loop())
            self.spawn(self.unlock_full.loop())
            self.spawn(self.route.loop())
            self.spawn(self.ipchecks.loop())
            self.spawn(self._disk_loop())
            self.spawn(self._job_ends_loop())

    # ----- switches (system settings) -----
    def _config(self, section):
        return getattr(getattr(self.host, 'config', None), section, None)

    def servers_enabled(self):
        """The 主机 feature is on. Node version checks, update reminders and automatic updates
        only run then; node connections, the mesh and billing reminders run either way."""
        features = self._config('features')
        return features.enabled('servers') if features is not None else True

    def prerelease(self):
        return getattr(self._config('updates'), 'prerelease', False) is True

    def auto_update_enabled(self):
        return self.servers_enabled() and getattr(self._config('updates'), 'auto_update_nodes', False) is True

    # ----- node versions -----
    @staticmethod
    def update_state(built, facts, withdrawn=frozenset()):
        return update_state(built, facts, withdrawn)

    def outdated(self, built, session):
        """The node can be brought to the target build (see update_state)."""
        return bool(session) and update_state(built, node_facts(session), releases.withdrawn())['updatable']

    async def ensure_builds(self):
        """A node build to install: with no local or cached one, ask GitHub now."""
        await self.follow_prerelease()
        if not install.manifest().get('binaries'):
            await releases.check()
        return install.manifest()

    async def follow_prerelease(self):
        """After 接收测试版 changed, pick the node version for the new setting now, so pages and
        updates never see the old pick dropped with nothing in its place (主机 on only)."""
        if self.servers_enabled():
            await releases.follow_switch(SWITCH_WAIT_S)

    async def node_release(self, *, check=False, follow=True):
        if check:
            await releases.check()
            self.spawn(releases.prefetch())
        elif follow:
            await self.follow_prerelease()
        built, last = install.manifest(), releases.state()
        imported = built.get('source') == 'github' and (releases.cache_dir(built['version']) / 'offline.json').is_file()
        return {'ok': True, 'release': {'offlinePackages': True, 'imported': imported, 'version': built.get('version', ''), 'source': built.get('source', ''), 'available': bool(built.get('binaries')),
                                        'latest': last.get('latest', ''), 'incompatible': last.get('incompatible', ''), 'lacking': last.get('lacking', ''),
                                        'checkedAtMs': last.get('checkedAtMs', 0), 'error': last.get('error', ''),
                                        'prerelease': self.prerelease(), 'autoUpdate': self.auto_update_enabled(), 'localProblem': install.local_problem(),
                                        'localVersion': install.local_manifest().get('version', ''), 'desktopPackages': install.desktop_packages(),
                                        'required': [{'name': f, 'label': releases.FEATURE_LABELS.get(f, f)} for f in releases.REQUIRED_FEATURES]}}

    async def _load_identity(self):
        """The key nodes pin at enrollment; stored sealed like other credentials."""
        row = await one(self.db.conn, 'SELECT sealed FROM server_identity WHERE id=1')
        if not row:
            sealed = self.instances.vault.seal({'seed': base64.b64encode(secrets.token_bytes(32)).decode()})
            async with self.db.write_transaction(label='server-identity') as conn:
                await conn.execute('INSERT OR IGNORE INTO server_identity VALUES(1,?)', (sealed,))
            row = await one(self.db.conn, 'SELECT sealed FROM server_identity WHERE id=1')
        seed = base64.b64decode(self.instances.vault.open(row['sealed'])['seed'])
        self.identity = Ed25519PrivateKey.from_private_bytes(seed)
        self.identity_public = base64.b64encode(self.identity.public_key().public_bytes_raw()).decode()

    async def close(self):
        await self.transfers.close()
        await self.hub.close()
        for task in list(self.tasks):
            task.cancel()
        if self.tasks:
            await asyncio.gather(*self.tasks, return_exceptions=True)
        await self.metrics.close()
        if self.http:
            await self.http.close()
            self.http = None

    def spawn(self, coro):
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    # ----- settings -----
    async def settings(self):
        row = await one(self.db.conn, 'SELECT settings_json FROM server_settings WHERE id=1')
        value = json.loads(row['settings_json']) if row else {}
        points = value.get('accessPoints')
        if points is None:
            # Before access points there was one address for every node.
            points = [{'id': 'default', 'name': '默认', 'url': value['nodeUrl']}] if value.get('nodeUrl') else []
        default = value.get('defaultAccess') or (points[0]['id'] if points else '')
        return {'accessPoints': points, 'defaultAccess': default, 'timezone': value.get('timezone') or DEFAULT_TIMEZONE,
                'reminders': reminder_rules.clean({}, value.get('reminders')), 'checks': clean_switches({}, value.get('checks')),
                'frontPort': value.get('frontPort') or fronts.DEFAULT_PORT, 'retention': clean_retention({}, value.get('retention')),
                'latency': latencies.clean_settings({}, value.get('latency')),
                'ipcheckDays': value['ipcheckDays'] if value.get('ipcheckDays') in ip_quality.EVERY_DAYS else 7,
                'stun': value.get('stun') if isinstance(value.get('stun'), list) else []}

    async def stun_servers(self, owner, *, mesh=None, family=None):
        """The STUN servers remote desktop and dynamic DNS ask, as stun:host:port: the mesh members
        serving STUN, else the ones the user entered, else public ones."""
        if mesh is None:
            mesh = await self.mesh.stun_servers(owner)
        if family:
            mesh = stun_for_family(mesh, family)
        if mesh:
            return list(mesh)[:MAX_STUN]
        custom = (await self.settings())['stun']
        if family:
            custom = stun_for_family(custom, family)
        return list(custom or DEFAULT_STUN)[:MAX_STUN]

    async def _metrics_settings(self, settings):
        if self.metrics.conn is None:
            self.metrics.zone = ZoneInfo(settings['timezone'])
        else:
            await self.metrics.change_timezone(settings['timezone'])
        self.metrics.retention = dict(settings['retention'])

    async def settings_view(self, owner, value=None):
        """settings with meshAccess, the built-in access point over the mesh, what latency targets there are, and
        what IP 情报 reads with (worked out, not stored)."""
        return {**(value or await self.settings()), 'meshAccess': (await self.mesh.access(owner))[0], 'latencyCatalog': self.latency.view(),
                'ipIntel': await self.intel.view(owner), 'meshStun': await self.mesh.stun_servers(owner)}

    async def mesh_point(self, owner, server_id):
        """The mesh access point as resolve() takes it for one server, or None when it cannot use it now."""
        return self.mesh.access_point(await self.mesh.access(owner), server_id)

    async def _check_mesh_access(self, owner, server_id, patch):
        """ap-mesh may be chosen only for a server in the applied mesh, the controller's own machine
        aside, whose node takes a mesh address (an older one has to be updated first)."""
        if 'access' in patch and uses_mesh(patch):
            reason = mesh_reason(server_id, await self.mesh.access(owner)) if server_id else 'not_member'
            if reason == 'node_outdated':
                raise InstanceError('mesh_access_node_outdated', 409)
            if reason:
                raise InstanceError('mesh_access_requires_member', 409)

    async def save_settings(self, data, owner=None):
        # Settings and the metrics migration must follow the same order across callers.
        if not hasattr(self, '_settings_lock'):
            self._settings_lock = asyncio.Lock()
        async with self._settings_lock:
            saving = asyncio.create_task(self._save_settings(data, owner))
            try:
                return await asyncio.shield(saving)
            except asyncio.CancelledError:
                # Once either database is written, finish aligning them before another
                # caller can save settings (or shutdown can cancel the metrics writer).
                await saving
                raise

    async def _save_settings(self, data, owner=None):
        if not isinstance(data, dict) or set(data) - {'accessPoints', 'defaultAccess', 'timezone', 'reminders', 'checks', 'frontPort', 'retention', 'latency', 'ipIntel', 'ipcheckDays', 'stun'}:
            raise InstanceError('invalid_server_settings')
        intel = data.get('ipIntel')
        if intel is not None and (not isinstance(intel, dict) or set(intel) - {'httpblKey'}):
            raise InstanceError('invalid_server_settings')
        value = await self.settings()
        before = copy.deepcopy(value)
        if 'accessPoints' in data or 'defaultAccess' in data:
            value['accessPoints'], value['defaultAccess'] = clean_access(data.get('accessPoints', value['accessPoints']),
                                                                         data.get('defaultAccess', value['defaultAccess']), node_url)
        if 'reminders' in data:
            value['reminders'] = reminder_rules.clean(data['reminders'], value['reminders'])
        if 'checks' in data:
            value['checks'] = clean_switches(data['checks'], value['checks'])
        if 'frontPort' in data:
            if type(data['frontPort']) is not int or not 1 <= data['frontPort'] <= 65535:
                raise InstanceError('invalid_front_port')
            if data['frontPort'] != before['frontPort']:
                await self.front.check_port_change()
            value['frontPort'] = data['frontPort']
        if 'timezone' in data:
            try:
                ZoneInfo(str(data['timezone']))
            except (ZoneInfoNotFoundError, ValueError):
                raise InstanceError('invalid_timezone') from None
            value['timezone'] = str(data['timezone'])
        if 'retention' in data:
            try:
                value['retention'] = clean_retention(data['retention'], value['retention'])
            except ValueError as exc:
                raise InstanceError(str(exc)) from None
        if 'latency' in data:
            value['latency'] = latencies.clean_settings(data['latency'], value['latency'])
        if 'ipcheckDays' in data:
            if data['ipcheckDays'] not in ip_quality.EVERY_DAYS or type(data['ipcheckDays']) is not int:
                raise InstanceError('invalid_ipcheck_days')
            value['ipcheckDays'] = data['ipcheckDays']
        if 'stun' in data:
            value['stun'] = clean_stun_servers(data['stun'])
        # Kept in the vault, not the settings: written first, so a bad key leaves the rest unsaved too.
        if intel and 'httpblKey' in intel:
            await self.intel.save_httpbl_key(intel['httpblKey'])
        async with self.db.write_transaction(label='server-settings') as conn:
            await conn.execute('INSERT OR REPLACE INTO server_settings VALUES(1,?)', (dumps(value),))
        try:
            await self._metrics_settings(value)
        except Exception:
            async with self.db.write_transaction(label='server-settings-restore') as conn:
                await conn.execute('INSERT OR REPLACE INTO server_settings VALUES(1,?)', (dumps(before),))
            raise
        if before['retention'] != value['retention']:
            self.metrics.prune_soon()
        # A front measures its exits on the front port.
        if (before['latency'], before['frontPort']) != (value['latency'], value['frontPort']):
            self.latency.soon_all()
        if owner is not None and (before['accessPoints'], before['defaultAccess']) != (value['accessPoints'], value['defaultAccess']):
            await self._access_moved(owner, before, value)
        if owner is not None and before['frontPort'] != value['frontPort']:
            self.front.soon(owner)
        return {'ok': True, 'settings': await self.settings_view(owner, value) if owner is not None else value}

    async def _access_moved(self, owner, before, after):
        """Nodes whose addresses new access points change are pending, as after a change on the
        server itself: moved by the page's push, or on their next connection."""
        access, prof = await self.mesh.access(owner), await self._profiles(owner)

        def urls(settings, sid):
            return tuple(p['url'] if p else '' for p in resolve(settings, prof.get(sid, {}), self.mesh.access_point(access, sid)))
        for sid in await self._nodes(owner):
            old, new = urls(before, sid), urls(after, sid)
            if sid == LOCAL or old == new:
                continue
            # No access point before: it uses the address it enrolled with, known only while online.
            live = self.hub.sessions.get(sid)
            if not old[0] and (live is None or live.endpoint in new):
                continue
            await self.mark_access_pending(sid, True)

    def local_url(self):
        return f'http://127.0.0.1:{self.host.config.web.port}'

    async def zone(self):
        return ZoneInfo((await self.settings())['timezone'])

    # ----- listing -----
    async def _profiles(self, owner):
        return {r['server_id']: json.loads(r['profile_json']) for r in await many(self.db.conn, 'SELECT * FROM server_profiles WHERE owner=?', (owner,))}

    async def _nodes(self, owner):
        return {r['server_id']: r for r in await many(self.db.conn, 'SELECT * FROM server_nodes WHERE owner=?', (owner,))}

    async def _traffic(self, server_id, prof, zone):
        t = prof.get('traffic') or {}
        billing = prof.get('billing') or {}
        mode = profiles.traffic_mode(t)
        anchor = billing.get('expiresAt') or billing.get('startedAt')
        day = billing.get('billingDay') if billing.get('expiresAt') else None
        reset = t.get('resetDay') if mode == 'fixed' and t.get('resetDay') else (day or (dt.date.fromisoformat(anchor).day if anchor else 1))
        today = dt.datetime.now(zone).date()
        start = profiles.period_start(reset, today)
        start_ts = int(dt.datetime.combine(start, dt.time(), zone).timestamp())
        rx, tx = await self.metrics.traffic_since(server_id, start_ts)
        kind = t.get('type') or 'max'
        used = profiles.traffic_used(kind, rx, tx)
        # A calibration holds for its period and way of counting: what was entered, plus what was counted since.
        cal, calibrated = prof.get('trafficCalibration') or {}, None
        if cal.get('period') == start.isoformat() and cal.get('type') == kind:
            # What the period had counted when calibrated, to the byte: minutes are whole, the calibration is not.
            # One saved before that was kept (or under another time zone) counts from the minute after it.
            if cal.get('start') == start_ts and isinstance(cal.get('counted'), list):
                since = max(rx - cal['counted'][0], 0), max(tx - cal['counted'][1], 0)
            else:
                since = await self.metrics.traffic_since(server_id, cal['at'])
            used = cal['used'] + profiles.traffic_used(kind, *since)
            calibrated = {'atMs': cal['at'] * 1000, 'used': cal['used']}
        price = (t.get('price') or 0) if mode == 'metered' else 0
        return {'periodStart': start.isoformat(), 'resetDay': reset, 'rx': rx, 'tx': tx, 'type': kind, 'mode': mode, 'used': used, 'calibrated': calibrated,
                'limit': (t.get('limit') or 0) if mode in ('billing', 'fixed') else 0,
                **({'price': price, 'cost': round(used / 1024 ** 3 * price, 2)} if mode == 'metered' else {})}

    async def _item(self, server, prof, node, zone, settings, access, built=None, withdrawn=None, meshes=None, *, include_checks=True,
                    route_hops=True):
        sid = server['id']
        local = sid == LOCAL
        ssh = None
        if not local and server.get('auth') != 'none':
            ssh = {k: server.get(k) for k in ('host', 'port', 'username', 'auth', 'keyLabel', 'status', 'checkedAtMs', 'error', 'os', 'docker', 'publicIp',
                                              'platform', 'relay')}
        stored = json.loads(node['info_json']) if node else {}
        live = self.hub.live(sid)
        view = None
        if node:
            version = (live or {}).get('version') or stored.get('version', '')
            built = install.manifest() if built is None else built
            latest = built.get('version', '')
            session = self.hub.sessions.get(sid)
            facts = node_facts(session if live else None, stored)
            update = update_state(built, facts, releases.withdrawn() if withdrawn is None else withdrawn)
            outdated = bool(live and update['updatable'])
            view = {'enrolledAtMs': node['enrolled_ms'], 'lastSeenAtMs': node['seen_ms'], 'online': bool(live),
                    'uninstallPending': bool(stored.get('uninstallPending')), 'uninstalling': sid in self.removals.active,
                    'uninstallFailed': bool(stored.get('uninstallFailed')),
                    'version': version, 'latest': latest, 'updateAvailable': outdated,
                    'newBuild': outdated and latest == version,
                    'build': short_build(facts['build']), 'source': node_source(built, facts), 'update': update,
                    'caps': (live or {}).get('caps') or stored.get('caps', {}),
                    'info': stored.get('info', {}), 'geo': stored.get('geo'), 'network': stored.get('network'),
                    # A check switched off, a server in mainland China or a front: its results are kept, not shown.
                    **{key: ({k: v for k, v in ((self._route_view(stored.get(key), route_hops) if key == 'route' else stored.get(key)) or {}).items()
                              if k != 'v'} or None)
                       if include_checks and settings['checks'][key] and server_region(prof, stored) != DOMESTIC and not fronts.is_front(prof) else None
                       for key in ('unlock', 'route')},
                    'endpoint': session.endpoint if session else '', 'onBackup': bool(session and session.on_backup),
                    'joinPending': await self._join_view(node['owner'], stored.get('joinPending'))}
            if stored.get('client') and (client := self.clients.view(node, stored)):
                view['client'] = client
        if fronts.is_front(prof):
            # A front's addresses are its exits' accesses (primary, backup), whatever the access points.
            points = [await self.front.point(e, settings['frontPort']) for e in fronts.exits(prof)]
            primary, backup = points[0], points[1] if len(points) > 1 else None
        else:
            primary, backup = (None, None) if local else resolve(settings, prof, self.mesh.access_point(access, sid))
        # Only a hint: a lost mesh path then leaves the node no other way to reach the controller.
        warnings = ['mesh_no_backup'] if primary and primary['id'] == MESH_ACCESS and not backup else []
        return {'id': sid, 'name': (prof.get('alias') or '本机') if local else server['name'], 'local': local, 'ssh': ssh,
                'usedBy': server.get('usedBy', []), 'profile': prof, 'node': view,
                'region': server_region(prof, stored), 'meshAddress': (meshes or {}).get(sid, ''),
                'traffic': await self._traffic(sid, prof, zone) if node else None,
                'access': {'primary': primary, 'backup': backup, 'pending': bool(stored.get('accessPending')),
                           'meshEligible': not mesh_reason(sid, access), 'meshReason': mesh_reason(sid, access), 'warnings': warnings},
                'live': live, 'install': self.installs.get(sid)}

    @staticmethod
    def _route_view(route, hops):
        route = retier(route)
        return route if hops else without_hops(route)

    async def _join_view(self, owner, pending):
        """A server that joined looking like another one, until the owner settles it (onboarding.settle_join)."""
        if not pending:
            return None
        try:
            name = (await self.registry.get(owner, pending['serverId']))['name']
        except InstanceError:
            name = ''
        return {'serverId': pending['serverId'], 'name': name, 'code': pending.get('code', ''), 'atMs': pending.get('atMs', 0)}

    async def list(self, owner, *, include_checks=True):
        servers = await self.registry.all(owner)
        await self.follow_prerelease()
        prof, nodes, zone, settings = await self._profiles(owner), await self._nodes(owner), await self.zone(), await self.settings()
        built, withdrawn = install.manifest(), releases.withdrawn()
        access, meshes = await self.mesh.access(owner), await self.mesh.addresses(owner)
        # The hop-by-hop traces are most of a listing; the detail view reads them per server.
        items = [await self._item(s, prof.get(s['id'], {}), nodes.get(s['id']), zone, settings, access, built, withdrawn, meshes,
                                  include_checks=include_checks, route_hops=False) for s in servers]
        items.sort(key=_listed_order)
        view_settings = {**settings, 'meshAccess': access[0]}
        if include_checks:
            view_settings['latencyCatalog'] = self.latency.view()
            view_settings['ipIntel'] = await self.intel.view(owner)
            view_settings['meshStun'] = await self.mesh.stun_servers(owner)
        return {'ok': True, 'items': items, 'settings': view_settings,
                'node': (await self.node_release(follow=False))['release']}

    async def brief(self, owner):
        """The servers in the listing's order with only what picking them by id, group or being online takes:
        {id, name, local, profile, node (whether it has one), live}; no traffic, versions or accesses."""
        servers, prof, nodes = await self.registry.all(owner), await self._profiles(owner), await self._nodes(owner)
        items = []
        for s in servers:
            sid, p = s['id'], prof.get(s['id'], {})
            items.append({'id': sid, 'name': (p.get('alias') or '本机') if sid == LOCAL else s['name'], 'local': sid == LOCAL, 'profile': p,
                          'node': sid in nodes, 'live': self.hub.live(sid)})
        items.sort(key=_listed_order)
        return items

    async def get(self, owner, server_id):
        server = await self.registry.get(owner, server_id)
        prof = (await self._profiles(owner)).get(server_id, {})
        node = await one(self.db.conn, 'SELECT * FROM server_nodes WHERE server_id=? AND owner=?', (server_id, owner))
        await self.follow_prerelease()
        item = await self._item(server, prof, node, await self.zone(), await self.settings(), await self.mesh.access(owner),
                                meshes=await self.mesh.addresses(owner))
        rows = await many(self.db.conn, 'SELECT started_ms,ended_ms,ip,reason FROM server_terminal_log WHERE server_id=? AND owner=? ORDER BY started_ms DESC LIMIT 10', (server_id, owner))
        item['terminalLog'] = [{'startedAtMs': r['started_ms'], 'endedAtMs': r['ended_ms'], 'ip': r['ip'], 'reason': r['reason']} for r in rows]
        rows = await many(self.db.conn, 'SELECT source,command,started_ms,duration_ms,exit_code,outcome,conversation_uuid,conversation_title FROM server_exec_log '
                                        'WHERE server_id=? AND owner=? ORDER BY id DESC LIMIT 20', (server_id, owner))
        item['execLog'] = [{'source': r['source'], 'command': r['command'], 'startedAtMs': r['started_ms'], 'durationMs': r['duration_ms'],
                            'exitCode': r['exit_code'], 'outcome': r['outcome'],
                            **({'conversationUuid': r['conversation_uuid'], 'conversationTitle': r['conversation_title']} if r['conversation_uuid'] else {})}
                           for r in rows]
        return item

    async def live(self, owner):
        owned = {r['server_id'] for r in await many(self.db.conn, 'SELECT server_id FROM server_nodes WHERE owner=?', (owner,))}
        return {'ok': True, 'at': now_ms(), 'items': {sid: self.hub.live(sid) for sid in list(self.hub.sessions) if sid in owned}}

    async def series(self, owner, server_id, span, after=0):
        """after (live only): just the samples after that unix time, for a page adding to what it has."""
        if span != 'live' and span not in RANGES:
            raise InstanceError('invalid_range')
        await self.registry.get(owner, server_id)
        if span == 'live':
            return {'ok': True, **self._recent(server_id, after)}
        return {'ok': True, **await self.metrics.series(server_id, span)}

    async def traffic_stats(self, owner, server_id, unit):
        if unit not in TRAFFIC_UNITS:
            raise InstanceError('invalid_unit')
        await self.registry.get(owner, server_id)
        return {'ok': True, **await self.metrics.traffic_stats(server_id, unit)}

    async def disks(self, owner, server_id, span):
        """Partitions and their use over a span; sampled now when the last hourly sample is missing or old."""
        if span not in DISK_RANGES:
            raise InstanceError('invalid_range')
        await self.registry.get(owner, server_id)
        if (await self.metrics.disk_sampled(server_id) or 0) <= time.time() - 3600 and server_id in self.hub.sessions:
            with contextlib.suppress(InstanceError, ConnectionError, TimeoutError, LookupError):
                await self._sample_disks(server_id)
        return {'ok': True, **await self.metrics.disks(server_id, span)}

    async def storage(self):
        return {'ok': True, 'retention': (await self.settings())['retention'], **await self.metrics.storage()}

    async def ip_quality(self, owner, server_id, family=None):
        await self.registry.get(owner, server_id)
        kept = await self.ipchecks._kept(server_id)
        result = await ip_quality.latest(
            self.db.conn, owner, server_id,
            ips=kept.get('ips'),
            family=family,
            direct_supported=self.ipchecks.direct_capable(server_id),
            direct_running=self.ipchecks.direct_running.get(server_id),
        )
        session = self.hub.sessions.get(server_id)
        if session and kept.get('directFailures'):
            current = ip_quality._public_ips(session.info)
            result['failedFamilies'] = [fam for fam, ip in current.items() if ip and
                                        kept['directFailures'].get(fam, {}).get('ip') == ip]
        return result

    async def run_ip_quality(self, owner, server_id, family=None):
        await self.registry.get(owner, server_id)
        return await self.ipchecks.run_direct(owner, server_id, family=family)

    async def compact_storage(self):
        """立即清理并压缩: what the days kept no longer cover goes, and the file gives its free pages back."""
        await self.metrics.prune()
        return await self.storage()

    async def _sample_disks(self, server_id):
        session = self.hub.sessions.get(server_id)
        if not session or HOST_FEATURE not in session.features:
            return
        reply = await self.hub.call(server_id, 'host.details', {}, 45)
        mounts = (reply.get('result') or {}).get('mounts') if reply.get('ok') else None
        if isinstance(mounts, list):
            await self.metrics.write_disks(server_id, mounts)

    async def _disk_loop(self):
        """Each online node's partitions once an hour, a few nodes at a time."""
        gate = asyncio.Semaphore(3)

        async def one_node(server_id):
            async with gate:
                with contextlib.suppress(Exception):
                    if (await self.metrics.disk_sampled(server_id) or 0) <= time.time() - 3600:
                        await self._sample_disks(server_id)
        while True:
            await asyncio.sleep(600)
            await asyncio.gather(*(one_node(sid) for sid in list(self.hub.sessions)))

    def _recent(self, server_id, after=0):
        """The last ten minutes of live samples, kept in memory by the hub."""
        session = self.hub.sessions.get(server_id)
        samples = [s for s in session.recent if s[0] > after] if session else []
        pct = lambda u: round(u['used'] * 100 / u['total'], 2) if u['total'] else 0  # noqa: E731
        points = {'t': [t for t, _ in samples]}
        for key, pick in (('cpu', lambda m: m['cpu']), ('steal', lambda m: m['steal']), ('iowait', lambda m: m['iowait']),
                          ('mem', lambda m: pct(m['mem'])), ('swap', lambda m: m['swap']['used']), ('disk', lambda m: pct(m['disk'])),
                          ('load', lambda m: m['load'][0]), ('rxRate', lambda m: m['net']['rxRate']), ('txRate', lambda m: m['net']['txRate']),
                          ('ioRead', lambda m: m['io']['readRate']), ('ioWrite', lambda m: m['io']['writeRate']),
                          ('tcp', lambda m: m['tcp']), ('udp', lambda m: m['udp']), ('proc', lambda m: m['processes'])):
            points[key] = [pick(m) for _, m in samples]
        end = int(time.time())
        return {'range': 'live', 'step': REPORT_INTERVAL, 'start': end - 600, 'end': end, 'points': points}

    # ----- registry changes -----
    async def _save_profile(self, owner, server_id, data):
        row = await one(self.db.conn, 'SELECT profile_json FROM server_profiles WHERE server_id=? AND owner=?', (server_id, owner))
        value = profiles.clean(data, json.loads(row['profile_json']) if row else {})
        await self._write_profile(owner, server_id, value)
        return value

    async def _write_profile(self, owner, server_id, value):
        async with self.db.write_transaction(label='server-profile') as conn:
            await conn.execute('INSERT OR REPLACE INTO server_profiles VALUES(?,?,?,?)', (server_id, owner, dumps(value), now_ms()))

    async def create(self, owner, data):
        if not isinstance(data, dict) or set(data) - {'name', 'profile', 'ssh'}:
            raise InstanceError('invalid_server')
        ssh = data.get('ssh')
        if ssh is not None and not isinstance(ssh, dict):
            raise InstanceError('invalid_server')
        front = None
        if data.get('profile'):
            cleaned = profiles.clean(data['profile'])
            # A server being added is not in the mesh yet.
            await self._check_mesh_access(owner, None, cleaned)
            front = cleaned.get('front')
            await self.front.check(owner, None, front)
        # A front's login is proved through its exits (or its relay), as it is always used.
        exits = [e['serverId'] for e in front['exits']] if front else None
        result = await self.registry.save(owner, {**(ssh or {'auth': 'none'}), 'name': data.get('name')}, exits=exits)
        server_id = result['item']['id']
        if data.get('profile'):
            await self._save_profile(owner, server_id, data['profile'])
        if front:
            self.front.soon(owner)
        return {'ok': True, 'item': await self.get(owner, server_id)}

    async def update(self, owner, server_id, data):
        """accessApply now (default) moves an online node first and saves nothing when it
        refuses; later saves the addresses for the node's next connection."""
        if not isinstance(data, dict) or set(data) - {'name', 'profile', 'accessApply'}:
            raise InstanceError('invalid_server')
        apply = data.get('accessApply', 'now')
        if apply not in ('now', 'later'):
            raise InstanceError('invalid_access_apply')
        await self.registry.get(owner, server_id)
        patch = dict(data.get('profile') or {})
        if 'name' in data:
            if server_id == LOCAL:
                patch['alias'] = data['name']
            elif not isinstance(data['name'], str) or not 1 <= len(data['name'].strip()) <= 60:
                raise InstanceError('server_name_required')
        current = (await self._profiles(owner)).get(server_id, {})
        merged = profiles.clean(patch, current) if patch else current
        if 'access' in patch:
            await self._check_mesh_access(owner, server_id, {'access': merged['access']})
        if 'front' in patch:
            await self.front.check(owner, server_id, merged.get('front'))
            if server_id == LOCAL and merged.get('front'):
                raise InstanceError('invalid_front')
        result, pending = {'ok': True}, None
        enrolled = server_id != LOCAL and await one(self.db.conn, 'SELECT 1 FROM server_nodes WHERE server_id=? AND owner=?', (server_id, owner))
        wanted = await self.onboarding.access(owner, server_id, merged, strict=False) if enrolled else None
        if enrolled and wanted != await self.onboarding.access(owner, server_id, current, strict=False):
            pending = True
            if apply == 'now' and server_id in self.hub.sessions:
                if not wanted['url']:
                    raise InstanceError('front_exit_not_ready' if wanted['front'] else 'node_url_required', 409)
                push = await self.onboarding.push_one(owner, server_id, wanted)
                # A lost connection may have moved the node; it is settled on reconnect.
                if not push['ok'] and push['error'] != 'node_connection_lost':
                    raise InstanceError(push['error'], 409)
                result['accessPush'], pending = push, not push['ok']
        if 'name' in data and server_id != LOCAL:
            await self.registry.save(owner, {'name': data['name']}, server_id)
        if patch:
            await self._write_profile(owner, server_id, merged)
        if fronts.exits(merged) != fronts.exits(current):
            self.front.soon(owner)
            self.mesh._reconcile_soon(owner)
        # What it measures follows its own list, its country and whether it is a front.
        if any(merged.get(k) != current.get(k) for k in ('latency', 'region', 'front')):
            self.latency.soon(server_id)
        if pending is not None:
            await self.mark_access_pending(server_id, pending)
            result['accessPending'] = pending
            if pending and apply == 'now' and server_id in self.hub.sessions:
                self._apply_access_soon(server_id)
        return {**result, 'item': await self.get(owner, server_id)}

    async def mark_access_pending(self, server_id, pending):
        row = await one(self.db.conn, 'SELECT info_json FROM server_nodes WHERE server_id=?', (server_id,))
        if row and bool(json.loads(row['info_json']).get('accessPending')) != pending:
            await self._merge_node_info(server_id, {'accessPending': pending})

    def _apply_access_soon(self, server_id):
        if server_id in self.access_applying:
            return
        self.access_applying.add(server_id)

        async def apply():
            try:
                row = await one(self.db.conn, 'SELECT owner FROM server_nodes WHERE server_id=?', (server_id,))
                if row:
                    await self.onboarding.push(row['owner'], [server_id])
            finally:
                self.access_applying.discard(server_id)
        self.spawn(apply())

    async def order(self, owner, data):
        ids = data.get('ids') if isinstance(data, dict) else None
        owned = {s['id'] for s in await self.registry.all(owner)}
        if not isinstance(ids, list) or not ids or len(ids) != len(set(ids)) or not all(isinstance(i, str) and i in owned for i in ids):
            raise InstanceError('invalid_server_order')
        current = await self._profiles(owner)
        for index, server_id in enumerate(ids):
            if current.get(server_id, {}).get('sort') != index:
                await self._write_profile(owner, server_id, profiles.clean({'sort': index}, current.get(server_id, {})))
        return await self.list(owner)

    async def delete(self, owner, server_id, *, stop_work=True):
        """Stop work before forgetting the server. A duplicate registration being settled is only
        detached: its machine may still be the original server's."""
        if server_id == LOCAL:
            raise InstanceError('local_server_fixed', 409)
        await self.registry.get(owner, server_id)
        # Refused before anything on the node is stopped.
        if (await self.registry.usage(owner)).get(server_id):
            raise InstanceError('server_in_use', 409)
        forgotten = False
        try:
            work = await self._stop_work(owner, server_id) if stop_work else None
            front = fronts.is_front((await self._profiles(owner)).get(server_id))
            await self.registry.delete(owner, server_id)
            forgotten = True
            async with self.db.write_transaction(label='server-forget') as conn:
                for table in ('server_profiles', 'server_nodes', 'server_enrollments', 'server_terminal_log', 'server_exec_log', 'server_job_origins', 'mesh_layout',
                              'server_unlock_full', 'server_ip_quality', 'server_desktop_configs'):
                    await conn.execute(f'DELETE FROM {table} WHERE server_id=? AND owner=?', (server_id, owner))
            await self.hub.disconnect(server_id)
            self.spawn(self.mesh.leave(owner, server_id))
            await self.bench.forget_server(owner, server_id)
            await self.metrics.forget(server_id)
            self.latency.sent.pop(server_id, None)
            self.spawn(self.latency.moved(server_id))
            self.installs.pop(server_id, None)
            if front:
                self.front.soon(owner)
            return {'ok': True, **({'work': work} if work else {})}
        finally:
            if stop_work and not forgotten:
                self.bench.resume_server(server_id)

    # ----- enrollment (see onboarding.py) -----
    async def enrollment(self, owner, server_id, *, browser=False):
        return await self.onboarding.enrollment(owner, server_id, browser=browser)

    async def enroll(self, data):
        return await self.onboarding.enroll(data)

    async def settle_join(self, owner, server_id, data):
        return await self.onboarding.settle_join(owner, server_id, data)

    async def install(self, owner, server_id, *, browser=False, force=False):
        return await self.onboarding.install(owner, server_id, browser=browser, force=force)

    async def revoke(self, owner, server_id, *, uninstall=False, enrolled=None):
        return await self.removals.revoke(owner, server_id, uninstall=uninstall, enrolled=enrolled)

    async def _stop_work(self, owner, server_id):
        """Fence benchmark producers, then confirm the node jobs stopped within one budget.
        Online uncertainty aborts removal. If offline, report unconfirmed work to the caller.
        The caller releases the benchmark fence if removal is aborted or the server record is retained."""
        enrolled = await one(self.db.conn, 'SELECT 1 FROM server_nodes WHERE owner=? AND server_id=?', (owner, server_id))
        online = server_id in self.hub.sessions
        report = {'offline': not online, 'stopped': [], 'failed': []}
        if not online:
            report['note'] = '节点离线，没能停止它上面仍在运行的任务'
        deadline = asyncio.get_running_loop().time() + WORK_STOP_TIMEOUT

        async def attempt(kind, item_id, label, stop):
            try:
                if asyncio.get_running_loop().time() >= deadline:
                    raise TimeoutError
                async with asyncio.timeout_at(deadline):
                    await stop()
            except TimeoutError:
                error = 'timeout'
            except InstanceError as exc:
                error = exc.error
            except Exception as exc:
                error = type(exc).__name__
            else:
                return
            report['failed'].append({'kind': kind, 'id': item_id, 'label': label, 'error': error})

        async def stop_benchmarks():
            result = await self.bench.stop_server(owner, server_id)
            if result.get('ok') is not True:
                raise InstanceError('bench_run_active', 409)
            report['stopped'].extend({'kind': 'bench', 'id': rid, 'label': rid} for rid in result['runs'])

        await attempt('bench', '', '停止评测及在途启动', stop_benchmarks)
        if not online and server_id in self.hub.sessions:
            online = True
            report['offline'] = False
            report.pop('note', None)
        if not online:
            return report if enrolled or report['stopped'] or report['failed'] else None

        jobs = []

        async def list_jobs():
            session = self.hub.sessions.get(server_id)
            # Pre-jobs nodes cannot have these independent tasks. Only their explicit
            # feature absence permits skipping: an advertised jobs API failing must
            # still abort removal (including unsupported_method/node_update_required).
            if session is not None and 'jobs' not in session.features:
                return
            jobs.extend((await self.jobs_list(owner, server_id))['jobs'])

        await attempt('jobs', '', '列出后台任务', list_jobs)

        async def stop_job(job):
            result = await self.job_stop(owner, server_id, job['id'], log=f'强制停止后台任务 {job["id"]}（移除节点前）：{job["command"]}')
            stopped = result.get('job', {})
            # A terminal state alone says the runner ended, not that its children did.
            # Once a node has explicitly reported this capability, require it to clear;
            # allow an already-sent kill to finish within the existing removal deadline.
            has_stop_capability = type(job.get('canStop')) is bool or type(stopped.get('canStop')) is bool
            while stopped.get('canStop') is True:
                await asyncio.sleep(0.1)
                stopped = (await self.job_status(owner, server_id, job['id'], limit=1))['job']
            if (stopped.get('state') not in {'exited', 'stopped', 'interrupted'}
                    or has_stop_capability and stopped.get('canStop') is not False):
                raise InstanceError('job_stop_unconfirmed', 409)
            report['stopped'].append({'kind': 'job', 'id': job['id'], 'label': job['command'][:200]})

        for job in jobs:
            if job['state'] == 'running' or job.get('canStop') is True:
                await attempt('job', job['id'], job['command'][:200], lambda: stop_job(job))
        if report['failed']:
            error = InstanceError('server_work_stop_failed', 409)
            error.errors = report['failed']
            raise error
        return report

    # ----- billing -----
    async def set_expiry(self, owner, server_id, date, day):
        """A renewal's new expiry, keeping the billing day (profile.billing_day)."""
        await self._save_profile(owner, server_id, {'billing': {'expiresAt': date, 'billingDay': day}})

    async def renew(self, owner, server_id):
        """Advance the expiry by one billing cycle, from the current expiry date."""
        await self.registry.get(owner, server_id)
        billing = (await self._profiles(owner)).get(server_id, {}).get('billing') or {}
        if not billing.get('cycle') or billing['cycle'] <= 0:
            raise InstanceError('billing_cycle_required', 409)
        base = dt.date.fromisoformat(billing['expiresAt']) if billing.get('expiresAt') else dt.datetime.now(await self.zone()).date()
        day = billing.get('billingDay') or base.day
        await self.set_expiry(owner, server_id, profiles.add_cycle(base, billing['cycle'], day).isoformat(), day)
        return {'ok': True, 'item': await self.get(owner, server_id)}

    async def calibrate_traffic(self, owner, server_id, data):
        """This period's usage as the provider shows it, {used} or {remaining} in bytes; None clears it.
        Counted on from now until the period or the way it is counted changes."""
        await self.registry.get(owner, server_id)
        if not await one(self.db.conn, 'SELECT 1 FROM server_nodes WHERE server_id=? AND owner=?', (server_id, owner)):
            raise InstanceError('node_required', 409)
        current = (await self._profiles(owner)).get(server_id, {})
        merged = {k: v for k, v in current.items() if k != 'trafficCalibration'}
        if data is not None:
            if not isinstance(data, dict) or set(data) not in ({'used'}, {'remaining'}):
                raise InstanceError('invalid_traffic_calibration')
            value = data.get('used', data.get('remaining'))
            if type(value) is not int or not 0 <= value <= 2**60:
                raise InstanceError('invalid_traffic_calibration')
            zone = await self.zone()
            traffic = await self._traffic(server_id, merged, zone)
            if 'remaining' in data:
                if not traffic['limit']:
                    raise InstanceError('traffic_limit_required', 409)
                if value > traffic['limit']:
                    raise InstanceError('invalid_traffic_calibration')
                value = traffic['limit'] - value
            start_ts = int(dt.datetime.combine(dt.date.fromisoformat(traffic['periodStart']), dt.time(), zone).timestamp())
            merged['trafficCalibration'] = {'period': traffic['periodStart'], 'type': traffic['type'], 'at': int(time.time()), 'used': value,
                                            'start': start_ts, 'counted': [traffic['rx'], traffic['tx']]}
        await self._write_profile(owner, server_id, merged)
        return {'ok': True, 'item': await self.get(owner, server_id)}

    # ----- node maintenance -----
    async def update_node(self, owner, server_id, *, source='web', downgrade=False):
        """Install this controller's node build on one node; it restarts itself. Reported as
        updated only once the node is back running that build (confirmed); a node that does
        not come back on it in time is reported as "file replaced, not confirmed running".
        A target older than the node goes on only with downgrade=True."""
        await self.registry.get(owner, server_id)
        session = self.hub.sessions.get(server_id)
        if not session:
            raise InstanceError('node_offline', 409)
        if not session.caps.get('exec'):
            raise InstanceError('node_update_needs_exec', 409)
        if server_id in self.node_updates:
            raise InstanceError('node_update_running', 409)
        if source == 'auto' and self._desktop_busy(server_id, session):
            return {'ok': True, 'changed': False, 'state': 'busy'}
        self.node_updates.add(server_id)
        try:
            return await self._update_node(owner, server_id, session, source, downgrade)
        finally:
            self.node_updates.discard(server_id)
            if source == 'auto':
                self.auto_dispatch.pop(server_id, None)

    def legacy_download(self, name, agent):
        # N-1 sends no digest, only openbear-node/<running version>. This is
        # a selection hint, not authorization. Never guess on conflicting pins.
        pins = {sha for file, ua, sha in self.node_downloads.values() if name == file and agent == ua}
        return pins.pop() if len(pins) == 1 else ''

    async def _send_update(self, owner, server_id, session, name, build):
        if self.hub.sessions.get(server_id) is not session or not node_packages.allowed(build):
            raise InstanceError('node_package_changed', 409)
        meta = build['binaries'][name]
        self.node_downloads[server_id] = (name, 'openbear-node/' + session.version, meta['sha256'])
        try:
            return await self._node_call(owner, server_id, 'update', {'version': build['version'], 'name': name,
                                         'sha256': meta['sha256'], 'size': meta['bytes']}, timeout=330)
        finally:
            self.node_downloads.pop(server_id, None)

    async def _update_node(self, owner, server_id, session, source, downgrade=False):
        preferred = await self.ensure_builds()
        name = install.binary_name(install.platform_of(session.info), session.info.get('arch', ''))
        built, _ = await asyncio.to_thread(node_packages.resolve, preferred, name)
        if built and built['version'] != preferred['version'] and not versioning.newer(built['version'], session.version):
            # Never substitute an older build for a specific downgrade, or for
            # a repair at the current version. Try the exact release instead.
            if (preferred['source'] != 'github' or not releases.has_link(preferred['version'], name)
                    or not await releases.fetch(name)):
                raise InstanceError('node_backup_too_old', 503)
            built = preferred
        binary = (built.get('binaries') or {}).get(name)
        if not binary:
            raise InstanceError('node_binary_missing', 503)
        status = update_state(built, node_facts(session), releases.withdrawn())
        if not self._wanted(status, downgrade):
            return {'ok': True, 'changed': False, 'state': status['state'], 'from': session.version, 'to': built['version'], 'build': short_build(session.build),
                    **({'downgrade': True} if status['downgrade'] else {})}
        # The node downloads it from here; a release binary is fetched from GitHub first.
        if not await install.fetch_binary(name, binary['sha256']):
            raise InstanceError('node_download_failed', 503)
        if source == 'auto':
            if self._desktop_busy(server_id, session):
                return {'ok': True, 'changed': False, 'state': 'busy'}
            self.auto_dispatch[server_id] = session
        started = now_ms()
        try:
            result = await self._send_update(owner, server_id, session, name, built)
        except InstanceError as exc:
            # A proxy may strip the N-1 User-Agent, or parallel nodes may share
            # it. Retry once only after a definite rejection and a verified switch
            # from the fallback to this very request's original preferred file.
            if (exc.error != 'checksum_mismatch' or built == preferred or preferred != install.manifest()
                    or name not in preferred['binaries'] or preferred['binaries'][name]['sha256'] == binary['sha256']
                    or not await asyncio.to_thread(node_packages.stored, preferred, name)):
                raise
            status = update_state(preferred, node_facts(session), releases.withdrawn())
            if not self._wanted(status, downgrade) or status['downgrade']:
                raise
            binary = preferred['binaries'][name]
            result = await self._send_update(owner, server_id, session, name, preferred)
        changed = bool(result.get('changed'))
        confirmed = await self._confirm_build(server_id, session, binary['sha256']) if changed else True
        what = f"{result.get('from', '')} → {result.get('to', '')}" if result.get('from') != result.get('to') else f"{result.get('to', '')} 的新构建"
        await self._log(owner, server_id, source, f"{'降级' if status['downgrade'] else '更新'}节点 {what}" + ('' if confirmed else '（文件已替换，未确认运行）'), started,
                        {'exitCode': 0 if confirmed else None, 'outcome': 'ok' if confirmed else 'unknown', 'durationMs': now_ms() - started})
        return {'ok': True, 'changed': changed, 'confirmed': confirmed, 'state': 'updated' if confirmed else 'unconfirmed',
                'from': result.get('from', ''), 'to': result.get('to', ''), 'build': short_build(binary['sha256']),
                **({'downgrade': True} if status['downgrade'] else {}),
                **({} if confirmed else {'note': '文件已替换，未确认运行：节点没有在限定时间内用新程序重新连上'})}

    async def _confirm_build(self, server_id, before, sha256):
        """The node reconnected (a new session, after the one the update went to) and says it runs sha256.
        Its own word: authenticated as this node's, but nothing here can check what a node runs,
        so pages and tools give it as what the node reports."""
        deadline = time.monotonic() + NODE_CONFIRM_S
        while time.monotonic() < deadline:
            session = self.hub.sessions.get(server_id)
            if session is not None and session is not before and session.build == sha256:
                return True
            await asyncio.sleep(0.5)
        return False

    async def _relays(self, owner):
        """Servers that relay for the applied mesh: they update last, one at a time."""
        try:
            doc = await self.mesh._load(owner, 'applied')
        except Exception:  # noqa: BLE001 - without a mesh every node is an ordinary one
            return set()
        return {m.get('serverId') for m in doc.get('members') or [] if m.get('role') == 'relay'}

    async def update_nodes(self, owner, server_ids=None, *, source='web', auto=False, downgrade=False):
        """Update every online node that can be (or those of server_ids): ordinary nodes first,
        a few at a time, then mesh relays one after another, each back on its new build before
        the next goes, so the mesh never loses more than one relay at once. downgrade=True also
        takes the nodes the target is older than (only ever asked for explicitly)."""
        plan = await self._update_plan(owner, server_ids, auto=auto, downgrade=downgrade)
        return {'ok': True, 'items': await self._run_updates(owner, plan, source=source, auto=auto, downgrade=downgrade)}

    async def _update_plan(self, owner, server_ids, *, auto, downgrade):
        """(build, the nodes update_nodes takes, the relays among all) for update_nodes."""
        owned = {r['server_id'] for r in await many(self.db.conn, 'SELECT server_id FROM server_nodes WHERE owner=?', (owner,))}
        built = await self.ensure_builds()
        gone = releases.withdrawn()
        # A node that refuses commands cannot update itself; it is reinstalled where it runs.
        targets = [sid for sid, s in list(self.hub.sessions.items())
                   if sid in owned and (server_ids is None or sid in server_ids) and s.caps.get('exec') and sid not in self.node_updates
                   and self._wanted(update_state(built, node_facts(s), gone), downgrade and not auto) and (not auto or self._auto_due(sid, s, built))]
        return built, targets, await self._relays(owner)

    async def _run_updates(self, owner, plan, *, source, auto, downgrade, run=None):
        """The items of update_nodes. run, a 全部更新 the page follows: the nodes updating now
        (active) and each result as it comes (items)."""
        built, targets, relays = plan
        gate = asyncio.Semaphore(4)

        async def one_node(sid, relay=False):
            session = self.hub.sessions.get(sid)
            if run is not None:
                run['active'].append(sid)
            try:
                result = {'serverId': sid, **await self.update_node(owner, sid, source='auto' if auto else source, downgrade=downgrade and not auto)}
            except InstanceError as exc:
                result = {'serverId': sid, 'ok': False, 'error': exc.error}
            finally:
                if run is not None:
                    run['active'].remove(sid)
            if auto:
                self._auto_record(sid, session, built, result)
            if relay:
                result['relay'] = True
            if run is not None:
                run['items'].append(result)
            return result

        async def ordinary(sid):
            async with gate:
                return await one_node(sid)
        items = list(await asyncio.gather(*(ordinary(sid) for sid in targets if sid not in relays)))
        for sid in (sid for sid in targets if sid in relays):
            async with self.relay_updates:
                items.append(await one_node(sid, relay=True))
        return items

    # ----- 全部更新 from the page, in the background -----
    async def start_node_updates(self, owner):
        """Start 全部更新, or join the one running: the request returns at once and the page
        follows node_update_run, however long the relays take one after another."""
        run = self.update_runs.get(owner)
        if run and run['running']:
            return {'ok': True, 'run': _run_view(run)}
        run = self.update_runs[owner] = {'id': secrets.token_hex(6), 'running': True, 'startedAt': now_ms(), 'finishedAt': 0,
                                         'total': 0, 'active': [], 'items': [], 'error': ''}
        try:
            plan = await self._update_plan(owner, None, auto=False, downgrade=False)
        except BaseException as exc:
            run.update(running=False, finishedAt=now_ms(), error=getattr(exc, 'error', '') or 'node_update_failed')
            raise
        run['total'] = len(plan[1])

        async def go():
            try:
                await self._run_updates(owner, plan, source='web', auto=False, downgrade=False, run=run)
            except Exception as exc:  # noqa: BLE001 - the page says it failed; each node keeps what it reached
                log.exception('node updates stopped')
                run['error'] = getattr(exc, 'error', '') or 'node_update_failed'
            finally:
                run.update(running=False, finishedAt=now_ms())
        if plan[1]:
            self.spawn(go())
        else:
            run.update(running=False, finishedAt=now_ms())
        return {'ok': True, 'run': _run_view(run)}

    def node_update_run(self, owner):
        """The last 全部更新 started from the page, running or how it ended; None before any."""
        run = self.update_runs.get(owner)
        return {'ok': True, 'run': _run_view(run) if run else None}

    @staticmethod
    def _wanted(status, downgrade):
        return status['updatable'] or downgrade and status['downgrade']

    # ----- automatic node updates (自动更新节点) -----
    @staticmethod
    def _target_sha(built, session):
        binary = (built.get('binaries') or {}).get(install.binary_name(install.platform_of(session.info), session.info.get('arch', '')))
        return binary['sha256'] if binary else ''

    def _desktop_busy(self, sid, session):
        return (self.hub.sessions.get(sid) is not session or sid in self.removals.active
                or desktop_components.in_use(session)
                or any(getattr(t.browser, 'desktop_stream', False) for t in session.terminals.values()))

    def _auto_due(self, sid, session, built):
        """Not a build that already failed to go onto this node in the last hours."""
        if self._desktop_busy(sid, session):
            return False
        failed = self.auto_failed.get((sid, self._target_sha(built, session)))
        return failed is None or time.time() - failed >= AUTO_UPDATE_RETRY

    def _auto_record(self, sid, session, built, result):
        key = (sid, self._target_sha(built, session)) if session else None
        if result.get('error') == 'desktop_busy':
            return
        if key and (not result.get('ok') or result.get('confirmed') is False):
            self.auto_failed[key] = time.time()
        elif key:
            self.auto_failed.pop(key, None)

    async def auto_update(self, server_ids=None):
        """With 自动更新节点 on (and 主机 on): bring every online node that can be to the target build."""
        if not self.auto_update_enabled():
            return []
        results = []
        for row in await many(self.db.conn, 'SELECT DISTINCT owner FROM server_nodes'):
            results += (await self.update_nodes(row['owner'], server_ids, source='auto', auto=True))['items']
        return results

    async def _auto_update_loop(self):
        await asyncio.sleep(AUTO_UPDATE_DELAY * 2)
        while True:
            with contextlib.suppress(Exception):
                await self.auto_update()
            with contextlib.suppress(Exception):
                await self.maintain_desktops()
            await asyncio.sleep(AUTO_UPDATE_EVERY)

    def _auto_soon(self, server_id):
        """A node that just came online is caught up shortly after, once its hello has settled."""
        session = self.hub.sessions.get(server_id)
        desktop = session and desktop_components.legacy(session) and os.environ.get('OPENBEAR_DISABLE_UPDATE_CHECK') != '1'
        if server_id in self.auto_pending or server_id in self.node_updates or not (self.auto_update_enabled() or desktop):
            return
        self.auto_pending.add(server_id)

        async def later():
            try:
                await asyncio.sleep(AUTO_UPDATE_DELAY)
                await self.auto_update([server_id])
                if desktop:
                    await self.maintain_desktops([server_id])
            except Exception:  # noqa: BLE001 - the periodic pass tries again
                pass
            finally:
                self.auto_pending.discard(server_id)
        self.spawn(later())

    async def push_node_url(self, owner):
        """Move online nodes to their configured access points; each proves the new address first."""
        return await self.onboarding.push(owner)

    # ----- node callbacks -----
    async def node_seen(self, server_id, *, connected):
        async with self.db.write_transaction(label='server-node-seen') as conn:
            await conn.execute('UPDATE server_nodes SET seen_ms=? WHERE server_id=?', (now_ms(), server_id))
        self.ddns.node_seen(server_id, connected)

    async def node_hello(self, server_id, info, caps, version):
        row = await one(self.db.conn, 'SELECT owner,info_json FROM server_nodes WHERE server_id=?', (server_id,))
        if not row:
            return
        stored = json.loads(row['info_json'])
        # Hello carries no machine id; keep the one recorded at enrollment.
        machine = (stored.get('info') or {}).get('machineId')
        if machine:
            info = {**info, 'machineId': machine}
        # A node process just started says hello before it has looked up its public addresses
        # (it sends them in a later hello, and never blanks a known one): keep the last known
        # ones until then. Configs dialing it are built from this one.
        prior = stored.get('info') or {}
        # A value recorded before addresses were checked on arrival is kept only when it is one.
        known = {k: prior[k] for k in PUBLIC_IPS if not info.get(k) and clean_ip(prior.get(k), ADDRESS_FIELDS[k])}
        # The exit services abroad saw belongs with the IPv4 it was looked up with.
        if 'ipv4' in known and clean_ip(prior.get('ipv4Proxy'), 4):
            known['ipv4Proxy'] = prior['ipv4Proxy']
        elif info.get('ipv4Proxy'):
            # The node takes the address services in China see for its own; for a server the
            # user puts outside China, the one services abroad see is (a proxy back home).
            region = ((await self._profiles(row['owner'])).get(server_id) or {}).get('region') or ''
            if region and region.upper() != 'CN':
                info = {**info, 'ipv4': info['ipv4Proxy'], 'ipv4Proxy': info['ipv4']}
        if known:
            info = {**info, **known}
        # What reads the live session sees the addresses the record keeps.
        if (live := self.hub.sessions.get(server_id)) is not None:
            live.info = info
        # The build (sha256 of its executable), features and protocol go into the record too, so
        # a node's version can be judged and shown while it is offline.
        session = self.hub.sessions.get(server_id)
        identity = {}
        if session is not None:
            top = getattr(session, 'protocol', 1)
            identity = {'build': session.build, 'features': sorted(session.features), 'protocol': top, 'protocolMin': getattr(session, 'protocol_min', top)}
            if fronts.FEATURE in session.features:
                identity['frontAccess'] = getattr(session, 'front_access', {})
        value = {**stored, 'info': info, 'caps': caps, 'version': version, **identity}
        if value != stored:
            await self._merge_node_info(server_id, {'info': info, 'caps': caps, 'version': version, **identity})
        if caps.get('browser') != (stored.get('caps') or {}).get('browser'):
            await self.browsers.refresh()
        # A node updated to (or back from) one that takes a mesh address: one that chose ap-mesh
        # gets its addresses again.
        if session is not None and server_id != LOCAL and \
                (MESH_ACCESS_FEATURE in session.features) != (MESH_ACCESS_FEATURE in (stored.get('features') or ())) and \
                uses_mesh((await self._profiles(row['owner'])).get(server_id)):
            await self.mark_access_pending(server_id, True)
            stored['accessPending'] = True
        if stored.get('accessPending'):
            self._apply_access_soon(server_id)
        if stale_location(stored, info) and server_id not in self.geo_pending:
            self.geo_pending.add(server_id)
            self.spawn(self._locate(server_id))
        self.mesh.node_hello(server_id)
        await self.front.node_hello(server_id)
        # Its probes live only in the node's memory: sent again on every hello.
        self.ddns.node_hello(server_id)
        self.latency.node_hello(server_id)
        before = stored.get('info') or {}
        if (info.get('ipv4'), info.get('ipv6')) != (before.get('ipv4'), before.get('ipv6')):
            self.spawn(self.latency.moved(server_id))
        if stored.get('uninstallPending'):
            self.removals.connected(row['owner'], session, stored['uninstallPending'])
            return
        if stored.get('client'):
            self.clients.resume(row['owner'], server_id, stored['client'])
        # 自动更新节点: one that was offline when its update came catches up now.
        self._auto_soon(server_id)
        # A new server, or a new address that may be served or routed differently: checked at once.
        zone = await self.zone()
        for checks in (self.unlock, self.unlock_full, self.route, self.ipchecks):
            if checks.capable(server_id) and checks.due(server_id, stored, info, zone):
                checks.soon(server_id)

    async def _merge_node_info(self, server_id, patch):
        async with self.db.write_transaction(label='server-node-info') as conn:
            row = await (await conn.execute('SELECT info_json FROM server_nodes WHERE server_id=?', (server_id,))).fetchone()
            if row:
                await conn.execute('UPDATE server_nodes SET info_json=? WHERE server_id=?', (dumps({**json.loads(row['info_json']), **patch}), server_id))

    async def _locate(self, server_id):
        """Once per GEO_EVERY_S per node: one whose address keeps changing is looked up again
        when the time is up, at the address it has then."""
        try:
            wait = self.geo_at.get(server_id, -GEO_EVERY_S) + GEO_EVERY_S - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            row = await one(self.db.conn, 'SELECT info_json FROM server_nodes WHERE server_id=?', (server_id,))
            stored = json.loads(row['info_json']) if row else {}
            info = stored.get('info') or {}
            if not stale_location(stored, info):
                return
            self.geo_at[server_id] = time.monotonic()
            ip, ips, patch = info.get('ipv4') or info.get('ipv6'), [info.get('ipv4') or '', info.get('ipv6') or ''], {}
            if (stored.get('geo') or {}).get('ip') != ip:
                found = await geo.lookup(self.http, ip)
                if found:
                    patch['geo'] = found
            if (stored.get('network') or {}).get('ips') != ips:
                wanted = [v for v in ips if geo.public_address(v)]
                # Every node says hello at once after a restart: a few lookups at a time.
                async with self.network_gate:
                    found = await geo.fetch_networks(self.http, wanted) if wanted else {}
                if found or not wanted:
                    patch['network'] = {'ips': ips, 'v4': found.get(ips[0]), 'v6': found.get(ips[1])}
            if patch:
                await self._merge_node_info(server_id, patch)
        finally:
            self.geo_pending.discard(server_id)

    # ----- web terminal -----
    async def terminal(self, request, owner, server_id):
        """Relay one browser terminal; the shell lives exactly as long as this socket."""
        node = await one(self.db.conn, 'SELECT server_id FROM server_nodes WHERE server_id=? AND owner=?', (server_id, owner))
        ws = web.WebSocketResponse(heartbeat=25, max_msg_size=1024 * 1024)
        await ws.prepare(request)

        async def refuse(reason):
            if not ws.closed:
                await ws.send_json({'type': 'status', 'state': 'closed', 'reason': reason})
                await ws.close()
            return ws
        if not node:
            return await refuse('node_not_enrolled')
        try:
            cols = max(10, min(500, int(request.query.get('cols', 80))))
            rows = max(5, min(300, int(request.query.get('rows', 24))))
        except ValueError:
            cols, rows = 80, 24
        try:
            terminal = await self.hub.open_terminal(server_id, ws, cols, rows)
        except (LookupError, PermissionError) as exc:
            return await refuse(str(exc))
        last_input, reason, log_id = time.monotonic(), '', None
        try:
            await ws.send_json({'type': 'status', 'state': 'open'})
            terminal.ready.set()
            async with self.db.write_transaction(label='server-terminal-open') as conn:
                cursor = await conn.execute('INSERT INTO server_terminal_log(owner,server_id,started_ms,ip) VALUES(?,?,?,?)', (owner, server_id, now_ms(), (request.remote or '')[:64]))
                log_id = cursor.lastrowid
            while not terminal.closed:
                try:
                    message = await ws.receive(timeout=TERMINAL_POLL_S)
                except TimeoutError:
                    # Idle: neither typed into nor printing (a build or a tail -f keeps it open).
                    if time.monotonic() - max(last_input, getattr(terminal, 'output_at', 0)) > TERMINAL_IDLE_S:
                        reason = 'idle'
                        break
                    continue
                if message.type == WSMsgType.BINARY:
                    last_input = time.monotonic()
                    await terminal.input(message.data)
                elif message.type == WSMsgType.TEXT:
                    try:
                        data = json.loads(message.data)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(data, dict) and data.get('type') == 'resize' and all(isinstance(data.get(k), int) for k in ('cols', 'rows')):
                        await terminal.resize(max(10, min(500, data['cols'])), max(5, min(300, data['rows'])))
                else:
                    break
        except (ConnectionError, RuntimeError):
            pass
        finally:
            # aiohttp cancels this handler when the browser disconnects; the
            # shell must still be stopped and the session logged.
            async def end():
                await terminal.close(reason or 'closed')
                if log_id is not None:
                    async with self.db.write_transaction(label='server-terminal-close') as conn:
                        await conn.execute('UPDATE server_terminal_log SET ended_ms=?,reason=? WHERE id=?', (now_ms(), terminal.reason, log_id))
                with contextlib.suppress(ConnectionError, RuntimeError):
                    await refuse(terminal.reason)
            await asyncio.shield(self.spawn(end()))
        return ws

    # ----- saved terminal commands -----
    async def commands(self, owner):
        rows = await many(self.db.conn, 'SELECT id,name,command,sort FROM server_commands WHERE owner=? ORDER BY sort,id', (owner,))
        return {'ok': True, 'items': [dict(r) for r in rows]}

    async def save_command(self, owner, data, command_id=None):
        if not isinstance(data, dict) or set(data) - {'name', 'command'}:
            raise InstanceError('invalid_command')
        name, text = data.get('name'), data.get('command')
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 60:
            raise InstanceError('command_name_required')
        if not isinstance(text, str) or not text.strip() or len(text) > 8000:
            raise InstanceError('command_text_required')
        async with self.db.write_transaction(label='server-command') as conn:
            if command_id is None:
                last = await (await conn.execute('SELECT COALESCE(MAX(sort),0) FROM server_commands WHERE owner=?', (owner,))).fetchone()
                await conn.execute('INSERT INTO server_commands(owner,name,command,sort,updated_ms) VALUES(?,?,?,?,?)', (owner, name.strip(), text, last[0] + 1, now_ms()))
            else:
                cursor = await conn.execute('UPDATE server_commands SET name=?,command=?,updated_ms=? WHERE id=? AND owner=?', (name.strip(), text, now_ms(), command_id, owner))
                if not cursor.rowcount:
                    raise InstanceError('command_not_found', 404)
        return await self.commands(owner)

    async def delete_command(self, owner, command_id):
        async with self.db.write_transaction(label='server-command-delete') as conn:
            await conn.execute('DELETE FROM server_commands WHERE id=? AND owner=?', (command_id, owner))
        return await self.commands(owner)

    async def order_commands(self, owner, data):
        ids = data.get('ids') if isinstance(data, dict) else None
        if not isinstance(ids, list) or not all(type(i) is int for i in ids):
            raise InstanceError('invalid_command_order')
        async with self.db.write_transaction(label='server-command-order') as conn:
            for index, command_id in enumerate(ids):
                await conn.execute('UPDATE server_commands SET sort=? WHERE id=? AND owner=?', (index, command_id, owner))
        return await self.commands(owner)

    # ----- calls through a node -----
    async def _node_call(self, owner, server_id, method, params, *, timeout=60, guard=None):
        fields = '*' if guard else 'public_key,enrolled_ms'
        node = await one(self.db.conn, f'SELECT {fields} FROM server_nodes WHERE server_id=? AND owner=?', (server_id, owner))
        if not node:
            raise InstanceError('node_not_enrolled', 404)
        self.removals.check(server_id, node, self.hub.sessions.get(server_id))
        if method == 'update' and server_id in self.auto_dispatch and self._desktop_busy(server_id, self.auto_dispatch[server_id]):
            raise InstanceError('desktop_busy', 409)
        if guard:
            guard(node)
        # Reserve the same live session NodeHub will send to, after the database
        # await. No yield between this check and the automatic updater's busy flag.
        desktop = self.hub.sessions.get(server_id) if method == 'desktop.userExec' else None
        if desktop:
            if server_id in self.auto_dispatch:
                raise InstanceError('desktop_busy', 409)
            desktop.desktop_users = getattr(desktop, 'desktop_users', 0) + 1
        try:
            reply = await self.hub.call(server_id, method, params, timeout)
        except LookupError:
            raise InstanceError('node_offline', 409) from None
        except (ConnectionError, TimeoutError):
            error = InstanceError('node_connection_lost', 502)
            error.effect_state = 'unknown'
            raise error from None
        finally:
            if desktop:
                desktop.desktop_users -= 1
        if not reply.get('ok'):
            error = str(reply.get('error') or 'node_error')[:60]
            raise InstanceError(error, {'not_found': 404, 'permission_denied': 403, 'capability_disabled': 403}.get(error, 409))
        return reply.get('result') if isinstance(reply.get('result'), dict) else {}

    async def _log(self, owner, server_id, source, command, started, result, origin=None, *, job_id='', job_judge=''):
        """origin: {conversationUuid, title, turnUuid} of the tool call that did it. job_id: a background
        job's, whose end is written into this record (_jobs_ended); job_judge 'caller' when the code that
        started it says how it ended (job_ended)."""
        origin = origin or {}
        async with self.db.write_transaction(label='server-exec-log') as conn:
            await conn.execute('INSERT INTO server_exec_log(owner,server_id,source,command,started_ms,duration_ms,exit_code,outcome,'
                               'conversation_uuid,conversation_title,turn_uuid,job_id,job_judge) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
                               (owner, server_id, source, command[:2000], started, int(result.get('durationMs') or now_ms() - started),
                                result.get('exitCode'), result.get('outcome', ''), origin.get('conversationUuid') or '',
                                (origin.get('title') or '')[:200], origin.get('turnUuid') or '', job_id, job_judge))
            await conn.execute('DELETE FROM server_exec_log WHERE server_id=? AND id NOT IN (SELECT id FROM server_exec_log WHERE server_id=? ORDER BY id DESC LIMIT ?)',
                               (server_id, server_id, EXEC_LOG_KEEP))

    async def exec(self, owner, server_id, command, *, timeout=120, cwd='', stdin='', source='web', log=None, shell='', ssh_fallback=False, origin=None, judge=None,
                   bypass=False, env=None):
        """Run one command; every attempt is logged (command text, never output). shell='sh'
        keeps the controller's own machine-read commands on plain /bin/sh. With ssh_fallback a
        server whose node is not connected runs it over its saved SSH login instead. judge: for a
        program whose exit code does not say how it went, result -> whether it ended as it should
        (its report read), which the record shows; else exit code 0 is success. env: credential
        values for the command's environment, which the node masks in its output."""
        node = await one(self.db.conn, 'SELECT server_id FROM server_nodes WHERE server_id=? AND owner=?', (server_id, owner))

        async def over_ssh(error, status):
            target = await self._ssh_target(owner, server_id) if ssh_fallback else None
            if not target:
                raise InstanceError(error, status)
            return await self._exec_ssh(owner, server_id, target, command, timeout=timeout, cwd=cwd, stdin=stdin, source=source, log=log, origin=origin,
                                        judge=judge, env=env)
        if not node:
            return await over_ssh('node_not_enrolled', 404)
        session = self.hub.sessions.get(server_id)
        if not session:
            return await over_ssh('node_offline', 409)
        if env and 'exec.env' not in session.features:
            raise InstanceError('node_update_required', 409)
        started = now_ms()
        # bypass: past a transparent proxy on the node, as its own checks go (a node before it ignores it).
        params = {'command': command, 'timeout': timeout, 'cwd': cwd, 'stdin': stdin, **({'shell': shell} if shell else {}), **({'bypass': True} if bypass else {}),
                  **({'env': env} if env else {})}
        try:
            reply = await self.hub.call(server_id, 'exec', params, timeout + 15)
        except LookupError:
            # Gone before the call was sent: nothing ran.
            return await over_ssh('node_offline', 409)
        except (ConnectionError, TimeoutError):
            result = {'ok': False, 'error': 'node_connection_lost', 'effectState': 'unknown', 'outcome': 'unknown'}
        else:
            if not reply.get('ok'):
                result = {'ok': False, 'error': str(reply.get('error', 'node_error'))[:80], 'effectState': 'not_started', 'outcome': 'refused'}
            else:
                value = reply.get('result') if isinstance(reply.get('result'), dict) else {}
                timed_out = bool(value.get('timedOut'))
                result = {'ok': value.get('exitCode') == 0 and not timed_out, 'effectState': 'unknown' if timed_out else 'observed',
                          'outcome': 'timeout' if timed_out else 'ok' if value.get('exitCode') == 0 else 'failed',
                          **{k: value.get(k) for k in ('exitCode', 'stdout', 'stderr', 'truncated', 'timedOut', 'durationMs')},
                          **({'shell': value['shell']} if isinstance(value.get('shell'), str) and value['shell'] else {})}
        _judged(result, judge)
        await self._log(owner, server_id, source, log or command, started, result, origin)
        return result

    async def _ssh_target(self, owner, server_id):
        """The saved SSH login's connection material, or None without one."""
        if server_id == LOCAL:
            return None
        try:
            return await self.registry.target(owner, server_id)
        except InstanceError as exc:
            if exc.error == 'server_ssh_unavailable':
                return None
            raise

    async def _exec_ssh(self, owner, server_id, target, command, *, timeout, cwd, stdin, source, log, origin=None, judge=None, env=None):
        """One run over SSH, never retried: after a drop or a timeout the result is unknown."""
        if stdin:
            # The script itself travels on the remote shell's stdin.
            raise InstanceError('ssh_fallback_stdin_unsupported')
        platform = await self.registry.platform(target)
        line, body = remote.script(command, platform, cwd, env=env)
        started = now_ms()
        raw = await _ssh(self.db, target, line, stdin=body, timeout=timeout, **self.registry._tunnel(target),
                         **({"mask_env": env} if env else {}))
        await self.registry.remember_host_key(server_id, raw.get('knownHosts', ''))
        result = {**remote.result(raw, platform), 'durationMs': now_ms() - started}
        _judged(result, judge)
        await self._log(owner, server_id, f'{source}-ssh', log or command, started, result, origin)
        return result

    # ----- the node's browser -----
    async def browser_status(self, owner, server_id):
        session = self.hub.sessions.get(server_id)
        if not session or not session.caps.get('browser'):
            await self.registry.get(owner, server_id)
            return {'ok': True, 'browser': {'enabled': bool(session and session.caps.get('browser')), 'online': bool(session)}}
        return {'ok': True, 'browser': {'enabled': True, 'online': True, **await self._node_call(owner, server_id, 'browser.status', {}, timeout=15)}}

    async def set_browser(self, owner, server_id, data):
        """Turn the node's browser on or off. The node allows this only when it runs commands,
        which already gives full control of the machine; otherwise it is set where it runs."""
        if (not isinstance(data, dict) or set(data) - {'enabled', 'endpoint', 'download'} or type(data.get('enabled')) is not bool
                or type(data.get('download', False)) is not bool):
            raise InstanceError('invalid_browser_settings')
        endpoint, download = data.get('endpoint', ''), data.get('download', False) and not data.get('endpoint')
        if not isinstance(endpoint, str) or len(endpoint) > 300 or endpoint and urlsplit(endpoint).scheme not in {'ws', 'wss', 'http', 'https'}:
            raise InstanceError('invalid_browser_endpoint')
        if data['enabled'] and server_id == LOCAL:
            raise InstanceError('browser_local_default', 409)
        result = await self._node_call(owner, server_id, 'browser.config', {'enabled': data['enabled'], 'endpoint': endpoint, 'download': download}, timeout=30)
        how = f'（连接 {endpoint}）' if endpoint else '（测试版 Chrome）' if download else ''
        await self._log(owner, server_id, 'web', f"{'开启' if data['enabled'] else '关闭'}浏览器{how if data['enabled'] else ''}",
                        now_ms(), {'exitCode': 0, 'outcome': 'ok'})
        return {'ok': True, 'browser': result}

    async def restart_browser(self, owner, server_id):
        return {'ok': True, 'browser': await self._node_call(owner, server_id, 'browser.restart', {}, timeout=60)}

    async def update_browser(self, owner, server_id, data, *, source='web', origin=None):
        return await self.browsers.update(owner, server_id, data, source=source, origin=origin)

    async def maintain_desktops(self, server_ids=None):
        """Already enabled components update quietly. Never enable a new desktop here."""
        if not self.servers_enabled():
            return
        for sid, session in list(self.hub.sessions.items()):
            if server_ids is not None and sid not in server_ids:
                continue
            current = getattr(session, 'desktop_status', None) or {}
            if (not current.get('installed') or not current.get('version') or not desktop_components.legacy(session)
                    or not session.caps.get('exec') or session.incompatible or desktop_components.in_use(session)):
                continue
            row = await one(self.db.conn, 'SELECT owner FROM server_nodes WHERE server_id=?', (sid,))
            if row:
                try:
                    await self.components.install(row['owner'], sid, automatic=True)
                except InstanceError as exc:
                    if exc.error != 'desktop_busy':
                        log.warning('桌面组件自动维护未完成 %s: %s', sid, exc.error)

    # ----- the node as the instances' and gateway's command channel -----
    async def node_channels(self, owner, server_id=None):
        """Enrolled Linux nodes; ready ones run instance and gateway commands instead of SSH."""
        sql, args = 'SELECT server_id, info_json FROM server_nodes WHERE owner=?', (owner,)
        if server_id:
            sql, args = sql + ' AND server_id=?', (owner, server_id)
        out = {}
        for row in await many(self.db.conn, sql, args):
            stored = json.loads(row['info_json'])
            session = self.hub.sessions.get(row['server_id'])
            info = session.info if session else stored.get('info', {})
            if install.platform_of(info) != 'linux':
                continue
            caps = session.caps if session else stored.get('caps', {})
            out[row['server_id']] = {'online': bool(session), 'exec': caps.get('exec') is True,
                                     'address': self._node_address(session, info), 'publicIp': clean_ip(info.get('ipv4'), 4)}
        return out

    @staticmethod
    def _node_address(session, info):
        """Where the controller reaches the server: the source of a direct private connection
        (a WG access point); behind a proxied access point only the node's public IPv4 is known."""
        try:
            ip = ipaddress.ip_address(session.remote if session else '')
        except ValueError:
            return clean_ip(info.get('ipv4'), 4)
        return session.remote if ip.is_private and not ip.is_loopback else clean_ip(info.get('ipv4'), 4)

    async def run_command(self, owner, server_id, command, *, stdin=b'', timeout=120, source='instance'):
        """Same result shape as the instance registry's SSH runs. Node exec input is text,
        theirs may be a binary archive, so input goes through a private file."""
        if not stdin:
            result = await self.exec(owner, server_id, command, timeout=timeout, source=source, shell='sh')
        else:
            path, upload = f'/tmp/.openbear-input-{secrets.token_hex(8)}', secrets.token_hex(12)
            for offset in range(0, len(stdin), FILE_CHUNK):
                await self._write_chunk(owner, server_id, path, stdin[offset:offset + FILE_CHUNK], upload, offset,
                                        offset + FILE_CHUNK >= len(stdin), '600', False)
            # The name goes before the command starts; the opened file stays readable,
            # so a killed command leaves nothing behind.
            wrapped = f'{{ rm -f {path}; sh -c {shlex.quote(command)}; }} < {path}'
            result = await self.exec(owner, server_id, wrapped, timeout=timeout, source=source, log=command, shell='sh')
        return {'ok': bool(result.get('ok')), 'exitCode': result.get('exitCode'), 'timedOut': bool(result.get('timedOut')),
                'effectState': result.get('effectState', 'unknown'), 'stdout': result.get('stdout') or '',
                'stderr': result.get('stderr') or '', 'truncated': bool(result.get('truncated')), 'knownHosts': '',
                **({'error': result['error']} if result.get('error') else {})}

    async def exec_batch(self, owner, data):
        if not isinstance(data, dict) or set(data) - {'serverIds', 'command', 'timeout'}:
            raise InstanceError('invalid_exec')
        ids, command, timeout = data.get('serverIds'), data.get('command'), data.get('timeout', 120)
        if not isinstance(ids, list) or not 1 <= len(ids) <= 100 or not all(isinstance(i, str) for i in ids) or len(set(ids)) != len(ids):
            raise InstanceError('invalid_exec_targets')
        if not isinstance(command, str) or not command.strip() or len(command) > 8000:
            raise InstanceError('command_text_required')
        if type(timeout) is not int or not 1 <= timeout <= 3600:
            raise InstanceError('invalid_exec_timeout')
        for sid in ids:
            await self.registry.get(owner, sid)
        cutoff = now_ms() - 3600000
        for job_id in [k for k, j in self.jobs.items() if j['createdAtMs'] < cutoff][:]:
            self.jobs.pop(job_id, None)
        while len(self.jobs) >= 30:
            self.jobs.pop(next(iter(self.jobs)))
        job = {'id': secrets.token_hex(8), 'owner': owner, 'command': command, 'timeout': timeout, 'createdAtMs': now_ms(),
               'items': {sid: {'state': 'running'} for sid in ids}}
        self.jobs[job['id']] = job
        gate = asyncio.Semaphore(BATCH_PARALLEL)

        async def run_one(sid):
            async with gate:
                try:
                    result = await self.exec(owner, sid, command, timeout=timeout, source='batch')
                except InstanceError as exc:
                    result = {'ok': False, 'error': exc.error, 'effectState': 'not_started'}
                except Exception:
                    result = {'ok': False, 'error': 'exec_failed', 'effectState': 'unknown'}
            for key in ('stdout', 'stderr'):
                if isinstance(result.get(key), str) and len(result[key]) > 65536:
                    result[key], result['truncated'] = clip_output(result[key], 65536)[0], True
            job['items'][sid] = {'state': 'done', **result}
        for sid in ids:
            self.spawn(run_one(sid))
        return {'ok': True, 'job': self._job(job)}

    @staticmethod
    def _job(job):
        items = [{'serverId': sid, **value} for sid, value in job['items'].items()]
        return {'id': job['id'], 'command': job['command'], 'timeout': job['timeout'], 'createdAtMs': job['createdAtMs'],
                'done': all(i['state'] == 'done' for i in items), 'items': items}

    async def exec_job(self, owner, job_id):
        job = self.jobs.get(job_id)
        if not job or job['owner'] != owner:
            raise InstanceError('exec_job_not_found', 404)
        return {'ok': True, 'job': self._job(job)}

    # ----- files through a node -----
    async def list_files(self, owner, server_id, path):
        return {'ok': True, **await self._node_call(owner, server_id, 'fs.list', {'path': path or '/'})}

    async def file_op(self, owner, server_id, data):
        """Start one file operation; long ones outlive a proxy's read timeout, so the page polls."""
        if not isinstance(data, dict) or not isinstance(data.get('op'), str):
            raise InstanceError('invalid_file_op')
        await self.registry.get(owner, server_id)
        session = self.hub.sessions.get(server_id)
        command, timeout = file_ops.command(data['op'], data, install.platform_of(session.info if session else {}))
        cutoff = now_ms() - 3600000
        for job_id in [k for k, j in self.file_jobs.items() if j['state'] in ('done', 'failed') and j['createdAtMs'] < cutoff]:
            self.file_jobs.pop(job_id, None)
        while len(self.file_jobs) >= 50:
            terminal = next((k for k, j in self.file_jobs.items() if j['state'] in ('done', 'failed')), None)
            if terminal is None:
                raise InstanceError('file_jobs_busy', 409)
            self.file_jobs.pop(terminal)
        job = {'id': secrets.token_hex(8), 'owner': owner, 'serverId': server_id, 'op': data['op'], 'createdAtMs': now_ms(), 'state': 'running'}
        self.file_jobs[job['id']] = job

        async def run():
            try:
                failed = file_ops.outcome(await self.exec(owner, server_id, command, timeout=timeout, source='files', shell='sh'))
            except InstanceError as exc:
                failed = (exc.error, '')
            except Exception:
                failed = ('file_op_failed', '')
            job.update(state='failed' if failed else 'done', error=failed[0] if failed else '', detail=failed[1] if failed else '')
        self.spawn(run())
        return {'ok': True, 'job': self._file_job(job)}

    @staticmethod
    def _file_job(job):
        return {k: job[k] for k in ('id', 'op', 'state', 'error', 'detail', 'createdAtMs') if k in job}

    async def file_op_job(self, owner, server_id, job_id):
        job = self.file_jobs.get(job_id)
        if not job or job['owner'] != owner or job['serverId'] != server_id:
            raise InstanceError('file_job_not_found', 404)
        return {'ok': True, 'job': self._file_job(job)}

    async def stat_file(self, owner, server_id, path):
        return await self._node_call(owner, server_id, 'fs.stat', {'path': path})

    async def read_file(self, owner, server_id, path, offset=0, limit=FILE_CHUNK):
        result = await self._node_call(owner, server_id, 'fs.read', {'path': path, 'offset': offset, 'limit': limit})
        result['data'] = base64.b64decode(result.get('data') or '')
        return result

    async def write_file(self, owner, server_id, path, chunks, *, mode='', mkdirs=False, no_replace=False, source='web', label='写入文件'):
        """Write an async iterable of byte chunks; the target changes only after the last one."""
        if no_replace:
            self._require_file_process_feature(server_id, 'fs.write.noReplace')
        started, upload, offset = now_ms(), secrets.token_hex(12), 0
        pending = None
        async for chunk in chunks:
            if pending is not None:
                await self._write_chunk(owner, server_id, path, pending, upload, offset, False, mode, mkdirs, no_replace)
                offset += len(pending)
            pending = chunk
        await self._write_chunk(owner, server_id, path, pending or b'', upload, offset, True, mode, mkdirs, no_replace)
        size = offset + len(pending or b'')
        await self._log(owner, server_id, source, f'{label} {path}（{size} 字节）', started, {'exitCode': 0, 'outcome': 'ok'})
        return {'ok': True, 'path': path, 'size': size}

    # ----- node methods newer than protocol 1 -----
    async def _host_call(self, owner, server_id, method, params, *, timeout):
        """A host.* call: the process list and the details need no command execution, so an older node
        is told apart by its features whatever its consent."""
        session = self.hub.sessions.get(server_id)
        if session and HOST_FEATURE not in session.features:
            raise InstanceError('node_update_required', 409)
        try:
            return await self._node_call(owner, server_id, method, params, timeout=timeout)
        except InstanceError as exc:
            if exc.error == 'unsupported_method':
                raise InstanceError('node_update_required', 409) from None
            raise

    async def processes(self, owner, server_id, sort):
        """The busiest processes by sort, and for net the traffic by interface and by container."""
        if sort not in PROCESS_SORTS:
            raise InstanceError('invalid_sort')
        await self.registry.get(owner, server_id)
        return {'ok': True, **await self._host_call(owner, server_id, 'host.top', {'sort': sort, 'limit': PROCESS_LIMIT}, timeout=20)}

    async def unlock_check(self, owner, server_id):
        """Check the services now (详情页「重新检测」); the full check follows by itself."""
        return await self.unlock.run_now(owner, server_id)

    async def route_check(self, owner, server_id):
        """Trace the routes back to China now (详情页「重新检测」)."""
        return await self.route.run_now(owner, server_id)

    async def host_details(self, owner, server_id):
        await self.registry.get(owner, server_id)
        return {'ok': True, 'details': await self._host_call(owner, server_id, 'host.details', {}, timeout=45)}

    async def kill_process(self, owner, server_id, data, *, source='web'):
        """End a process; the node waits for it to go and refuses pid 1 and itself. name only labels the log line."""
        if not isinstance(data, dict):
            raise InstanceError('invalid_pid')
        pid, force, name = data.get('pid'), data.get('force', False), data.get('name', '')
        identity = data.get('identity')
        if type(pid) is not int or pid < 1 or type(force) is not bool or not isinstance(name, str):
            raise InstanceError('invalid_pid')
        await self.registry.get(owner, server_id)
        started = now_ms()
        self._require_file_process_feature(server_id, 'host.processIdentity')
        if not isinstance(identity, str) or not identity or len(identity) > 256:
            raise InstanceError('process_identity_required', 409)
        result = await self._host_call(owner, server_id, 'host.killIdentity', {'pid': pid, 'force': force, 'identity': identity}, timeout=30)
        exited = bool(result.get('exited'))
        await self._log(owner, server_id, source, f"{'强制结束' if force else '结束'}进程 {name[:80] or pid}（PID {pid}）" + ('' if exited else '，未退出'),
                        started, {'exitCode': 0 if exited else None, 'outcome': 'ok' if exited else 'failed'})
        return {'ok': True, 'pid': pid, 'identity': identity, 'exited': exited}

    async def _call_newer(self, owner, server_id, feature, method, params, *, timeout=60):
        """A node call that an older node build lacks: refused up front, never emulated."""
        session = self.hub.sessions.get(server_id)
        if session and session.caps.get('exec') and feature not in session.features:
            raise InstanceError('node_update_required', 409)
        try:
            return await self._node_call(owner, server_id, method, params, timeout=timeout)
        except InstanceError as exc:
            if exc.error == 'unsupported_method':
                raise InstanceError('node_update_required', 409) from None
            raise

    async def edit_file(self, owner, server_id, path, edits, *, source='web', label='修改文件'):
        """Exact replacements made by the node between one read and one atomic write:
        all of them, or none when any edit is missing, ambiguous or overlaps another."""
        if not isinstance(edits, list) or not 1 <= len(edits) <= MAX_EDITS:
            raise InstanceError('invalid_edits')
        clean, size = [], 0
        for e in edits:
            if (not isinstance(e, dict) or set(e) - {'old', 'new', 'replaceAll'} or not isinstance(e.get('old'), str) or not e['old']
                    or not isinstance(e.get('new'), str) or type(e.get('replaceAll', False)) is not bool):
                raise InstanceError('invalid_edits')
            size += len(e['old'].encode()) + len(e['new'].encode())
            clean.append({'old': e['old'], 'new': e['new'], 'replaceAll': e.get('replaceAll', False)})
        if size > EDIT_LIMIT:
            raise InstanceError('invalid_edits')
        await self.registry.get(owner, server_id)
        session = self.hub.sessions.get(server_id)
        platform = install.platform_of(session.info if session else {})
        target = file_ops.unprotected([file_ops.path(path, platform)], platform)[0]
        started, text = now_ms(), f'{label} {target}（{len(clean)} 处）'
        try:
            result = await self._call_newer(owner, server_id, 'fs.edit', 'fs.edit', {'path': target, 'edits': clean})
        except InstanceError as exc:
            if exc.error not in {'node_offline', 'node_not_enrolled', 'node_update_required', 'node_connection_lost'}:
                await self._log(owner, server_id, source, text, started, {'outcome': 'refused'})
            raise
        if result.get('failures'):
            await self._log(owner, server_id, source, text, started, {'outcome': 'refused'})
            return {'ok': False, 'error': 'edit_not_applied', 'path': target, 'failures': result['failures'][:MAX_EDITS]}
        await self._log(owner, server_id, source, text, started, {'exitCode': 0, 'outcome': 'ok'})
        return {'ok': True, 'path': target, **{k: result[k] for k in ('changed', 'replacements', 'size', 'diff', 'diffTruncated', 'lineEndings') if k in result}}

    # ----- background jobs on a node -----
    @staticmethod
    def _job_view(job):
        job = job if isinstance(job, dict) else {}
        return {'id': str(job.get('id') or ''), 'command': str(job.get('command') or ''), 'cwd': str(job.get('cwd') or ''),
                'shell': str(job.get('shell') or ''), 'state': str(job.get('state') or ''), 'exitCode': job.get('exitCode'),
                # None explicitly means an N-1 node did not report residual-process capability.
                'canStop': job.get('canStop') if type(job.get('canStop')) is bool else None,
                **({'signal': str(job['signal'])} if job.get('signal') else {}),
                'startedAtMs': job.get('startedAt') or 0, 'endedAtMs': job.get('endedAt') or None, 'durationMs': job.get('durationMs')}

    @staticmethod
    def _job_log(log):
        log = log if isinstance(log, dict) else {}
        return {'data': str(log.get('data') or ''), **{k: int(log.get(k) or 0) for k in ('offset', 'next', 'size', 'first')}}

    async def job_start(self, owner, server_id, command, *, cwd='', stdin='', source='web', log=None, origin=None, bypass=False, judged=False, env=None):
        """Start a command that runs on apart from this connection; returns at once. log: what the
        command record says instead of the command itself; origin as in _log, kept with the job.
        The record says how the job ended once this controller sees it end (_jobs_ended): by its exit
        code, or with judged by what the caller says (job_ended), for a script whose exit code does
        not tell. env: credential values for its environment, never written on the node's disk."""
        if not isinstance(command, str) or not command.strip() or len(command) > JOB_COMMAND_MAX:
            raise InstanceError('command_required')
        if not isinstance(cwd, str) or len(cwd) > 4096 or not isinstance(stdin, str) or len(stdin.encode()) > JOB_STDIN_MAX:
            raise InstanceError('invalid_job')
        await self.registry.get(owner, server_id)
        started = now_ms()
        try:
            result = await self._call_newer(owner, server_id, 'exec.env' if env else 'jobs', 'job.start',
                                            {'command': command, 'cwd': cwd, 'stdin': stdin, **({'bypass': True} if bypass else {}), **({'env': env} if env else {})},
                                            timeout=30)
        except InstanceError as exc:
            if exc.error not in {'node_offline', 'node_not_enrolled', 'node_update_required'}:
                await self._log(owner, server_id, source, log or f'后台任务：{command}', started,
                                {'outcome': 'unknown' if exc.error == 'node_connection_lost' else 'refused'}, origin)
            raise
        job = self._job_view(result)
        await self._log(owner, server_id, source, f'{log}（后台任务 {job["id"]}）' if log else f'后台任务 {job["id"]}：{command}', started,
                        {'outcome': 'started'}, origin, job_id=job['id'], job_judge='caller' if judged else '')
        if job['id']:
            await self._job_origin(owner, server_id, job['id'], source, origin or {})
        return {'ok': True, 'job': job}

    async def _jobs_ended(self, owner, server_id, jobs):
        """Write the end of each of jobs that has ended into its record still saying started. One whose
        caller judges it (job_start judged) is left to the caller once it exited; a stop, or a restart
        under it, is how it ended whoever judges."""
        ended = {j['id']: j for j in jobs if j.get('id') and _job_outcome(j)}
        if not ended:
            return
        rows = await many(self.db.conn, "SELECT id,job_id,job_judge,started_ms FROM server_exec_log WHERE server_id=? AND owner=? "
                                        f"AND outcome='started' AND job_id IN ({','.join('?' * len(ended))})", (server_id, owner, *ended))
        for row in rows:
            job = ended[row['job_id']]
            outcome = _job_outcome(job)
            if row['job_judge'] == 'caller' and outcome in ('ok', 'failed'):
                continue
            await self._end_record(row, outcome, job.get('exitCode'), job.get('endedAtMs'))

    async def job_ended(self, owner, server_id, job_id, outcome, exit_code=None, ended_ms=None):
        """How a job started with judged went, as its caller found (outcome ok, failed, stopped or
        unknown), into its record; a record that already says how it ended is left as it is."""
        row = await one(self.db.conn, "SELECT id,started_ms FROM server_exec_log WHERE server_id=? AND owner=? AND job_id=? AND outcome='started' "
                                      'ORDER BY id DESC LIMIT 1', (server_id, owner, job_id))
        if row:
            await self._end_record(row, outcome, exit_code, ended_ms)

    async def _end_record(self, row, outcome, exit_code, ended_ms):
        async with self.db.write_transaction(label='server-exec-log-end') as conn:
            await conn.execute("UPDATE server_exec_log SET outcome=?,exit_code=?,duration_ms=CASE WHEN ? THEN ? ELSE duration_ms END "
                               "WHERE id=? AND outcome='started'", (outcome, exit_code, bool(ended_ms), max(0, (ended_ms or 0) - row['started_ms']), row['id']))

    async def _job_ends_loop(self):
        while True:
            await asyncio.sleep(JOB_END_SWEEP_S)
            with contextlib.suppress(Exception):
                await self.sweep_job_ends()

    async def sweep_job_ends(self):
        """The records of background jobs still saying started that no one has looked at since: what
        each online node says of them now. One its node no longer lists ended long enough ago that
        the node forgot it (it keeps its last 50): how it went is not known."""
        servers = await many(self.db.conn, "SELECT DISTINCT owner,server_id FROM server_exec_log WHERE outcome='started' AND job_id!=''")
        for server in servers:
            owner, server_id = server['owner'], server['server_id']
            if server_id not in self.hub.sessions:
                continue
            try:
                listed = {j['id'] for j in (await self.jobs_list(owner, server_id))['jobs']}
            except InstanceError:
                continue
            rows = await many(self.db.conn, "SELECT id,job_id,started_ms FROM server_exec_log WHERE server_id=? AND owner=? AND outcome='started' "
                                            "AND job_id!='' AND started_ms<?", (server_id, owner, now_ms() - JOB_GONE_MS))
            for row in rows:
                if row['job_id'] not in listed:
                    await self._end_record(row, 'unknown', None, None)

    async def _job_origin(self, owner, server_id, job_id, source, origin):
        async with self.db.write_transaction(label='server-job-origin') as conn:
            await conn.execute('INSERT OR REPLACE INTO server_job_origins(server_id,job_id,owner,source,conversation_uuid,conversation_title,turn_uuid,created_ms) '
                               'VALUES(?,?,?,?,?,?,?,?)', (server_id, job_id, owner, source, origin.get('conversationUuid') or '',
                                                         (origin.get('title') or '')[:200], origin.get('turnUuid') or '', now_ms()))
            # A node keeps 50 finished jobs per server; this leaves room for long-running ones besides.
            await conn.execute('DELETE FROM server_job_origins WHERE server_id=? AND job_id NOT IN (SELECT job_id FROM server_job_origins '
                               'WHERE server_id=? ORDER BY created_ms DESC LIMIT ?)', (server_id, server_id, JOB_ORIGIN_KEEP))

    async def job_origins(self, owner, server_ids):
        """{(server_id, job_id): {source, conversationUuid, title, turnUuid}} for the jobs started through job_start."""
        ids = list(server_ids)
        if not ids:
            return {}
        rows = await many(self.db.conn, f'SELECT * FROM server_job_origins WHERE owner=? AND server_id IN ({",".join("?" * len(ids))})', (owner, *ids))
        return {(r['server_id'], r['job_id']): {'source': r['source'], 'conversationUuid': r['conversation_uuid'], 'title': r['conversation_title'],
                                                'turnUuid': r['turn_uuid']} for r in rows}

    async def jobs_list(self, owner, server_id):
        await self.registry.get(owner, server_id)
        result = await self._call_newer(owner, server_id, 'jobs', 'job.list', {}, timeout=30)
        jobs = [self._job_view(j) for j in result.get('jobs') or []]
        await self._jobs_ended(owner, server_id, jobs)
        return {'ok': True, 'jobs': jobs}

    async def job_status(self, owner, server_id, job_id, *, offset=None, limit=None):
        """The job and part of its output: the tail, or from offset (bytes the job ever wrote)."""
        if not isinstance(job_id, str) or not re.fullmatch(r'[a-z0-9]{6,40}', job_id):
            raise InstanceError('job_not_found', 404)
        if offset is not None and (type(offset) is not int or offset < 0) or limit is not None and (type(limit) is not int or limit < 1):
            raise InstanceError('invalid_offset')
        params = {'id': job_id, **({'offset': offset} if offset is not None else {}), **({'limit': limit} if limit else {})}
        result = await self._call_newer(owner, server_id, 'jobs', 'job.status', params, timeout=30)
        job = self._job_view(result.get('job'))
        await self._jobs_ended(owner, server_id, [job])
        return {'ok': True, 'job': job, 'log': self._job_log(result.get('log'))}

    async def job_stop(self, owner, server_id, job_id, *, source='web', log=None, origin=None):
        """End the job's whole process group (Windows: process tree)."""
        if not isinstance(job_id, str) or not re.fullmatch(r'[a-z0-9]{6,40}', job_id):
            raise InstanceError('job_not_found', 404)
        started = now_ms()
        result = await self._call_newer(owner, server_id, 'jobs', 'job.stop', {'id': job_id}, timeout=45)
        job = self._job_view(result.get('job'))
        await self._jobs_ended(owner, server_id, [job])
        if result.get('stopped'):
            await self._log(owner, server_id, source, log or f'停止后台任务 {job_id}：{job["command"]}', started, {'exitCode': job['exitCode'], 'outcome': 'ok'},
                            origin)
        return {'ok': True, 'stopped': bool(result.get('stopped')), 'job': job}

    async def job_wait(self, owner, server_id, job_id, *, until=None, offset=0, timeout=60, tail=8000):
        """Wait until the job ends, its output from offset matches until, or timeout seconds
        pass; reason says which. next is where newer output starts, for another wait."""
        if type(timeout) is not int or not 1 <= timeout <= JOB_WAIT_MAX:
            raise InstanceError('invalid_timeout')
        if type(offset) is not int or offset < 0:
            raise InstanceError('invalid_offset')
        pattern = None
        if until is not None:
            if not isinstance(until, str) or not until or len(until) > 500:
                raise InstanceError('invalid_pattern')
            try:
                pattern = re.compile(until, re.M)
            except re.error:
                raise InstanceError('invalid_pattern') from None
        deadline, position, window, looked = time.monotonic() + timeout, offset, '', False
        while True:
            round_start = time.monotonic()
            status = await self.job_status(owner, server_id, job_id, offset=position, limit=JOB_MATCH_WINDOW)
            job, log = status['job'], status['log']
            if log['offset'] > position:
                window = ''  # older output was dropped by the node's log limit
            if pattern:
                window += log['data']
                # Output already looked at holds no match: only new output is looked for again.
                found = await self._search(until, window) if log['data'] or not looked else None
                looked = True
                if found:
                    # Resume after the match: the output past it has not been looked at by the caller.
                    after = log['next'] - len(window[found[1]:].encode())
                    return {'ok': True, 'reason': 'matched', 'match': window[found[0]:found[1]][:500], 'next': after, 'job': job}
                window = window[-JOB_MATCH_WINDOW:]
            progressed = log['next'] > position
            position = max(position, log['next'])
            if progressed and position < log['size'] and time.monotonic() < deadline:
                await asyncio.sleep(max(0.0, round_start + JOB_WAIT_ROUND_S - time.monotonic()))
                continue
            if job['state'] != 'running':
                reason = 'exited'
                break
            if time.monotonic() >= deadline:
                reason = 'timeout'
                break
            await asyncio.sleep(1)
        last = await self.job_status(owner, server_id, job_id, limit=tail) if tail else {'log': {'data': ''}}
        return {'ok': True, 'reason': reason, 'next': position, 'job': last.get('job', job), 'tail': last['log']['data']}

    @staticmethod
    async def _search(pattern, text):
        """(start, end) of pattern's first match in text, or None; refused as pattern_timeout when
        looking takes longer than JOB_MATCH_TIMEOUT_S."""
        proc = await asyncio.create_subprocess_exec(sys.executable, '-I', '-S', '-c', _MATCHER, stdin=asyncio.subprocess.PIPE,
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(json.dumps({'p': pattern, 's': text}).encode()), JOB_MATCH_TIMEOUT_S)
        except TimeoutError:
            raise InstanceError('pattern_timeout') from None
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        found = json.loads(out or b'null') if proc.returncode == 0 else None
        return tuple(found) if found else None

    def _require_file_process_feature(self, server_id, feature):
        session = self.hub.sessions.get(server_id)
        if session and feature not in session.features:
            raise InstanceError('node_update_required', 409)

    async def _write_chunk(self, owner, server_id, path, data, upload, offset, done, mode, mkdirs, no_replace=False):
        if no_replace:
            self._require_file_process_feature(server_id, 'fs.write.noReplace')
        params = {'path': path, 'data': base64.b64encode(data).decode(), 'upload': upload,
                  'offset': offset, 'done': done, 'mode': mode, 'mkdirs': mkdirs}
        if no_replace:
            params['noReplace'] = True
        try:
            await self._node_call(owner, server_id, 'fs.writeSafe' if no_replace else 'fs.write', params, timeout=120)
        except InstanceError as exc:
            if no_replace and exc.error == 'unsupported_method':
                raise InstanceError('node_update_required', 409) from None
            raise
