"""Authenticated OBd distribution. One signed core across platforms; no node required.

The only local source is the development build pointer and its own development.pub.
Never put it in the public release index or use its key on a GitHub asset. A caller
selects a digest, never a URL, filename, public key, or a manifest to be signed.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import logging
import re
import time
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from app import versioning
from app.instances.contracts import InstanceError
from app.servers import releases
from app.update import client_key

log = logging.getLogger(__name__)
BIN = Path(__file__).resolve().parents[2] / 'client' / 'bin'
PREFIX = 'client-v'
RETRY_SECONDS = 300
MAX_CORE = 8 << 20
MAX_MANIFEST = 4096  # immutable runtime's signed manifest limit
MAX_INDEX = 8192
INSTALLER_CHUNK = 256 << 10
TARGET = ('version', 'sha256', 'runtime', 'runtimeHash', 'runtimeVersion', 'bytes')
PLATFORMS = {'win-x64.exe': 'windows-amd64', 'mac-arm64.dmg': 'darwin-arm64',
             'linux-amd64.deb': 'linux-amd64', 'linux-x86_64.rpm': 'linux-amd64', 'linux-x86_64.AppImage': 'linux-amd64',
             'linux-arm64.deb': 'linux-arm64', 'linux-aarch64.rpm': 'linux-arm64', 'linux-arm64.AppImage': 'linux-arm64'}
INSTALLERS = tuple(PLATFORMS)


def valid_version(value):
    return (isinstance(value, str) and 0 < len(value) <= 64 and value.isascii()
            and versioning.valid(value) and str(versioning.parse(value)) == value)


def digest(value):
    return isinstance(value, str) and bool(re.fullmatch('[a-f0-9]{64}', value))


def valid_build(value):
    return (valid_version(value.get('version')) and digest(value.get('sha256')) and digest(value.get('runtimeHash'))
            and type(value.get('runtime')) is int and 1 <= value['runtime'] <= 2**31 - 1)


def _read(path, maximum):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > maximum:
        raise ValueError('invalid_asset')
    with path.open('rb') as f:
        raw = f.read(maximum + 1)
    if len(raw) > maximum:
        raise ValueError('invalid_asset')
    return raw


def _unique(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError('duplicate_manifest_field')
    return value


def _signed(record, maximum, local):
    """Re-verify persisted metadata too. Do not reserialize the signed bytes."""
    raw = record['manifest'].encode('utf-8')
    if not raw or len(raw) > maximum:
        raise ValueError('invalid_manifest')
    key = _read(BIN / 'development.pub', 256).decode('ascii').strip() if local else client_key.RELEASE_KEY
    public = base64.b64decode(key, validate=True)
    signature = base64.b64decode(record['signature'], validate=True)
    if (base64.b64encode(public).decode() != key or base64.b64encode(signature).decode() != record['signature']
            or local and key == client_key.RELEASE_KEY):
        raise ValueError('invalid_signature')
    Ed25519PublicKey.from_public_bytes(public).verify(signature, raw)
    value = json.loads(record['manifest'], object_pairs_hook=_unique)
    if (not isinstance(value, dict) or type(value.get('schema')) is not int or value['schema'] != 1
            or value.get('keyId') != hashlib.sha256(public).hexdigest()):
        raise ValueError('invalid_manifest')
    return value


def _verify(record, *, local=False):
    value = _signed(record, MAX_MANIFEST, local)
    if (value.keys() != {*TARGET, 'schema', 'keyId'} or not valid_build(value)
            or type(value['bytes']) is not int or not 1 <= value['bytes'] <= MAX_CORE
            or not valid_version(value['runtimeVersion']) or versioning.newer(value['runtimeVersion'], value['version'])
            or versioning.is_dev(value['version']) != local or not local and versioning.is_dev(value['runtimeVersion'])):
        raise ValueError('invalid_manifest')
    return {k: value[k] for k in TARGET}


def _installer_files(index, factory, *, local):
    """An installer signature names the *factory* core, not a later ASAR-only update."""
    if not isinstance(index, dict) or index.keys() != {'manifest', 'signature'}:
        raise ValueError('invalid_installer_index')
    value = _signed(index, MAX_INDEX, local)
    files = value['files']
    if (value.keys() != {'schema', 'kind', 'version', 'runtime', 'runtimeHash', 'coreSha256', 'keyId', 'files'}
            or value['kind'] != 'openbear-installers' or value['coreSha256'] != factory['sha256']
            or type(value['runtime']) is not int or factory['runtimeVersion'] != factory['version']
            or any(value[k] != factory[k] for k in ('version', 'runtime', 'runtimeHash'))
            or not isinstance(files, dict) or not files or files.keys() - PLATFORMS.keys()
            or (not local and files.keys() != PLATFORMS.keys())):
        raise ValueError('invalid_installer_index')
    for item in files.values():
        if (not isinstance(item, dict) or item.keys() != {'bytes', 'sha256'} or not digest(item['sha256'])
                or type(item['bytes']) is not int or not (1 << 20) <= item['bytes'] <= (512 << 20)):
            raise ValueError('invalid_installer_file')
    return files


_INVALID = (ValueError, KeyError, TypeError, AttributeError, InvalidSignature, RecursionError)


def _local():
    try:
        sha = json.loads(_read(BIN / 'current.json', 1024))['sha256']
        if not digest(sha) or BIN.is_symlink() or (BIN / sha).is_symlink():
            return None
        folder = BIN / sha
        record = {'manifest': _read(folder / 'manifest.json', MAX_MANIFEST).decode(),
                  'signature': _read(folder / 'manifest.sig', 256).decode('ascii').strip()}
        target = _verify(record, local=True)
        core = folder / 'core.asar'
        if sha == target['sha256'] and not core.is_symlink() and core.is_file() and core.stat().st_size == target['bytes']:
            return dict(record, target=target, local=True, notes='本机开发构建')
    except (*_INVALID, OSError):
        pass
    return None


def _development(key_id):
    # The fingerprint selects a compatible signer. Authentication is still the owner session.
    if not digest(key_id):
        raise InstanceError('client_development_disabled', 403)
    record = _local()
    if record and json.loads(record['manifest'])['keyId'] == key_id:
        return record
    return None


def _github_link(url, tag, name):
    from app.update.service import GITHUB_REPO
    suffix = f'/releases/download/{tag}/{name}'
    return (isinstance(url, str) and url.endswith(suffix)
            and url.removesuffix(suffix).lower() == f'https://github.com/{GITHUB_REPO}'.lower())


def _link(url, tag, name):
    return _github_link(url, tag, name) or releases.ALLOW_PLAIN_HTTP and releases._link(url)


def _public():
    # The API client may be authenticated; never reuse its headers for assets.
    return httpx.AsyncClient(timeout=20, follow_redirects=True, headers={'Accept-Encoding': 'identity'})


@asynccontextmanager
async def _installer_stream(http, url):
    # The release URL was checked against the exact tag and asset name. GitHub
    # hands off to its CDN; never forward credentials or follow a downgrade.
    for _ in range(5):
        dest = httpx.URL(url)
        if (dest.scheme != 'https' or dest.userinfo or dest.port is not None or dest.host not in {
                'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com',
                'github-releases.githubusercontent.com'}):
            raise ValueError('invalid_asset_origin')
        http.cookies.clear()
        async with http.stream('GET', dest, follow_redirects=False, auth=None, headers={'Accept-Encoding': 'identity'}) as response:
            if response.next_request:
                url = response.next_request.url
                continue
            response.raise_for_status()
            if response.status_code != 200 or response.headers.get('Content-Encoding', 'identity').lower() != 'identity':
                raise ValueError('invalid_asset_response')
            yield response
            return
    raise ValueError('too_many_redirects')


async def _asset(http, url, maximum, *, installer=False):
    async with (_installer_stream(http, url) if installer else http.stream('GET', url)) as response:
        response.raise_for_status()
        data = bytearray()
        async for chunk in response.aiter_bytes(65536):
            if len(data) + len(chunk) > maximum:
                raise ValueError('invalid_asset')
            data.extend(chunk)
        return bytes(data)


def _cached(record, prerelease):
    if not isinstance(record, dict) or (record.get('prerelease') and not prerelease):
        return None
    try:
        target = _verify(record)
        version = target['version']
        if versioning.offered(version, prerelease) and _link(record.get('url'), PREFIX + version, 'core.asar'):
            return dict(record, target=target, local=False)
    except _INVALID:
        pass
    return None


async def _release(api, public, version, state, *, metadata_only=False, runtime_for=None):
    tag = PREFIX + version
    response = await api.get(f'{releases._api()}/releases/tags/{tag}')
    if response.status_code == 404:
        state['withdrawn'].add(version)
        return None
    response.raise_for_status()
    row = response.json()
    if not isinstance(row, dict) or row.get('tag_name') != tag:
        raise ValueError('invalid_release')
    if row.get('draft'):
        state['withdrawn'].add(version)
        return None
    if metadata_only or (row.get('prerelease') and not state['prerelease']):
        return None
    links = {item['name']: item.get('browser_download_url') for item in row.get('assets') or []
             if isinstance(item, dict) and isinstance(item.get('name'), str)}
    if not all(_link(links.get(name), tag, name) for name in ('manifest.json', 'manifest.sig', 'core.asar')):
        return None
    record = {'notes': str(row.get('body') or '')[:8192], 'prerelease': bool(row.get('prerelease')),
              'url': links['core.asar'], 'manifest': (await _asset(public, links['manifest.json'], MAX_MANIFEST)).decode(),
              'signature': (await _asset(public, links['manifest.sig'], 256)).decode('ascii').strip()}
    target = _verify(record)
    previous = state['known'].get(version)
    if target['version'] != version or previous and previous != target['sha256']:
        raise ValueError('manifest_conflict')
    if runtime_for and any(runtime_for[k] != target[k] for k in ('runtimeVersion', 'runtime', 'runtimeHash')):
        return None
    state['withdrawn'].discard(version)
    state['known'].pop(version, None)
    state['known'][version] = target['sha256']
    if target['runtimeVersion'] == version:
        record['installers'] = {}
        for suffix in INSTALLERS:
            name = f'OBd-{version}-{suffix}'
            if _link(links.get(name), tag, name):
                record['installers'][suffix] = links[name]
        names = ('installers.json', 'installers.sig')
        if all(_github_link(links.get(n), tag, n) for n in names):
            record['indexUrls'] = [links[n] for n in names]
    return record


async def _installer_index(http, state):
    # Optional: an old release can still provide normal download links. Never
    # lose the verified ASAR or those links because this extra fetch failed.
    factory = state['installer'] or state['release']
    urls = factory.pop('indexUrls', None) if factory else None
    if not urls:
        return set()
    try:
        async with asyncio.timeout(12):
            index = {'manifest': (await _asset(http, urls[0], MAX_INDEX, installer=True)).decode(),
                     'signature': (await _asset(http, urls[1], 256, installer=True)).decode('ascii').removesuffix('\n')}
        files = _installer_files(index, _verify(factory), local=False)
        state['installerIndex'] = index
        return {item['sha256'] for item in files.values()}
    except _INVALID:
        pass
    except (httpx.HTTPError, httpx.InvalidURL, TimeoutError) as exc:
        if not isinstance(exc, httpx.HTTPStatusError) or exc.response.status_code not in (404, 410):
            state['indexError'] = 'github_unreachable'
    return set()


def _discovery_failed(state):
    return state.get('error') == 'github_unreachable' or state.get('installerError') or state.get('indexError')


def _local_factory(selected):
    target = selected['target']
    if target['runtimeVersion'] == target['version']:
        return selected
    folder = BIN / 'runtime'
    if folder.is_symlink():
        return None
    pointer = json.loads(_read(folder / f"{target['runtimeHash']}.json", 1024), object_pairs_hook=_unique)
    if not isinstance(pointer, dict) or pointer.keys() != {'sha256'} or not digest(pointer['sha256']):
        return None
    folder = BIN / pointer['sha256']
    if folder.is_symlink():
        return None
    factory = _verify({'manifest': _read(folder / 'manifest.json', MAX_MANIFEST).decode(),
                       'signature': _read(folder / 'manifest.sig', 256).decode('ascii').strip()}, local=True)
    if factory['sha256'] == pointer['sha256']:
        return {'target': factory}
    return None


def _checked_file(path, item):
    # Stream the descriptor we hashed. Reopening by name after verification
    # would also allow an unverified replacement (or a compressed sibling).
    if path.is_symlink() or not path.is_file() or path.stat().st_size != item['bytes']:
        return None
    file = path.open('rb')
    try:
        if hashlib.file_digest(file, 'sha256').hexdigest() == item['sha256']:
            file.seek(0)
            return file
    except BaseException:
        file.close()
        raise
    file.close()
    return None


async def _fetch_installer(url, item, temp):
    async with asyncio.timeout(releases.DOWNLOAD_DEADLINE), _public() as http, _installer_stream(http, url) as response:
        if response.headers.get('Content-Length', str(item['bytes'])) != str(item['bytes']):
            raise ValueError('invalid_installer_size')
        size, sha = 0, hashlib.sha256()
        with temp.open('xb') as out:
            async for chunk in response.aiter_bytes(INSTALLER_CHUNK):
                size += len(chunk)
                if size > item['bytes']:
                    raise ValueError('installer_too_large')
                sha.update(chunk)
                await asyncio.to_thread(out.write, chunk)
        if size != item['bytes'] or sha.hexdigest() != item['sha256']:
            raise ValueError('invalid_installer_body')


class ClientUpdates:
    def __init__(self, cache: Path, prerelease):
        self.cache = cache
        self.prerelease = prerelease
        self._checking = asyncio.Lock()
        self._downloading = asyncio.Lock()
        self._installer_downloads = {s: asyncio.Lock() for s in INSTALLERS}

    def state(self):
        return releases._read(self.cache / 'state.json')

    def stale(self):
        last = self.state()
        interval = RETRY_SECONDS if _discovery_failed(last) else releases.CHECK_EVERY
        return (last.get('prerelease') != self.prerelease() or 'installerIndex' not in last
                or time.time() - last.get('checkedAtMs', 0) / 1000 >= interval)

    async def loop(self):
        # Runs even with 主机 switched off. No prefetching on startup or channel changes.
        while True:
            try:
                last = self.state()
                due = (last.get('known') and not last.get('error') and
                       time.time() - last.get('historyAtMs', last.get('checkedAtMs', 0)) / 1000 >= releases.CHECK_EVERY)
                if due or self.stale():
                    await self.check(force=bool(due))
            except Exception:  # noqa: BLE001 - a full cache must not end the daily loop
                log.exception('客户端版本检查失败')
                await asyncio.sleep(300)
            await asyncio.sleep(releases.SWITCH_POLL)

    async def check(self, *, force=True, installed='', downloads=False, pending=''):
        before = self.state().get('checkedAtMs')
        async with self._checking:
            last = self.state()
            recent = (not downloads or ('installer' in last and
                      time.time() - last.get('checkedAtMs', 0) / 1000 < RETRY_SECONDS))
            if recent and not self.stale() and (not force or before != last.get('checkedAtMs')):
                return last
            wanted = self.prerelease()
            known = {v: sha for v, sha in (last.get('known') or {}).items() if valid_version(v) and digest(sha)}
            state = {'prerelease': wanted, 'checkedAtMs': int(time.time() * 1000), 'release': None,
                     'known': known, 'withdrawn': set(last.get('withdrawn') or []), 'error': '', 'installer': None,
                     'installerIndex': None,
                     'historyAtMs': last.get('historyAtMs', last.get('checkedAtMs', 0))}
            previous = _cached(last.get('release'), wanted)
            rejected, keep = set(), set()
            try:
                async with asyncio.timeout(45), releases._client(15) as api, _public() as public:
                    tags = await releases._tags(api, releases._api(), PREFIX)
                    offered = sorted((v for v in tags if valid_version(v) and versioning.offered(v, wanted)),
                                     key=releases.version_key, reverse=True)
                    visited = set()
                    for version in offered[:releases.MAX_CANDIDATES]:
                        visited.add(version)
                        try:
                            record = await _release(api, public, version, state)
                        except _INVALID:
                            record = None
                        if record:
                            state['release'] = record
                            break
                        rejected.add(version)
                    if state['release']:
                        target = _verify(state['release'])
                        base = target['runtimeVersion']
                        if base not in visited and versioning.offered(base, wanted):
                            visited.add(base)
                            try:
                                state['installer'] = await _release(api, public, base, state, runtime_for=target)
                            except _INVALID:
                                pass
                            except httpx.HTTPError:
                                state['installerError'] = 'github_unreachable'
                    # A page refresh must neither walk unrelated tags nor defer the daily withdrawal check.
                    if not downloads:
                        watch = set(known)
                        if installed in tags and valid_version(installed):
                            watch.add(installed)
                        if pending and valid_version(pending) and not versioning.is_dev(pending):
                            watch.add(pending)
                        for version in watch - visited:
                            await _release(api, public, version, state, metadata_only=True)
                        state['historyAtMs'] = state['checkedAtMs']
                    if not state['release']:
                        state['error'] = 'no_client_release'
                    else:
                        keep = await _installer_index(public, state)
            except (httpx.HTTPError, TimeoutError, RuntimeError, *_INVALID):
                state['error'] = 'github_unreachable'
                if previous and not state['release'] and previous['target']['version'] not in rejected | state['withdrawn']:
                    state['release'] = last['release']
                    state['discoveryFailed'] = True
            state['withdrawn'] = sorted(state['withdrawn'])
            state['known'] = dict(list(known.items())[-8:])
            releases._write(self.cache / 'state.json', state)
            active = _cached(state['release'], self.prerelease())
            for path in self.cache.glob('*.asar'):
                if digest(path.stem) and (not active or path.stem != active['target']['sha256']):
                    path.unlink(missing_ok=True)
            folder = self.cache / 'installers'
            if not _discovery_failed(state) and not folder.is_symlink():
                for path in folder.glob('*.bin'):
                    if digest(path.stem) and path.stem not in keep:
                        path.unlink(missing_ok=True)
            return state

    def _selected(self, state, dev, dev_key=None):
        public = _cached(state.get('release'), self.prerelease())
        if public and public['target']['version'] in (state.get('withdrawn') or []):
            public = None
        if dev and (local := _development(dev_key) if dev_key is not None else _local()):
            if not public or (versioning.newer(local['target']['version'], public['target']['version'])
                              and local['target']['sha256'] != public['target']['sha256']):
                return local
        return public

    def _factory(self, state, selected):
        target = selected['target']
        base = target['runtimeVersion']
        if selected['local']:
            record = _local_factory(selected)
        else:
            if state.get('discoveryFailed') or base in state['withdrawn'] or self.prerelease() != state['prerelease']:
                return None
            record = selected if base == target['version'] else _cached(state.get('installer'), self.prerelease())
        if (record and record['target']['version'] == base
                and all(record['target'][k] == target[k] for k in ('runtimeVersion', 'runtime', 'runtimeHash'))):
            return record
        return None

    async def installers(self, *, force=False):
        """Resolve only the public core and its signed, compatible runtime."""
        state = await self.check(force=force, downloads=True)
        record = self._selected(state, False)
        if not record:
            return {'ok': True, 'error': state['error'] or 'no_client_release'}
        target = record['target']
        version, base = target['version'], target['runtimeVersion']
        record = self._factory(state, record)
        missing = {'ok': True, 'error': state.get('installerError') or 'client_installers_unavailable'}
        if state.get('discoveryFailed'):
            return {'ok': True, 'error': 'github_unreachable'}
        if not record:
            return missing
        assets = record.get('installers') or {}
        files = {name: assets[name] for name in INSTALLERS
                 if isinstance(assets, dict) and _link(assets.get(name), PREFIX + base, f'OBd-{base}-{name}')}
        if not files:
            return missing
        return {'ok': True, 'version': version, 'runtimeVersion': base, 'files': files}

    def _package(self, state, selected, suffix):
        """Resolve only the approved factory for the *current* selected core."""
        local = selected['local']
        if not local and (state.get('discoveryFailed') or state.get('installerError') or state.get('indexError')):
            raise InstanceError('client_installer_check_failed', 503)
        try:
            record = self._factory(state, selected)
            if not record:
                return None
            factory = record['target']
            name = f"OBd-{factory['version']}-{suffix}"
            if local:
                folder = BIN / factory['sha256']
                index = {'manifest': _read(folder / 'installers.json', MAX_INDEX).decode(),
                         'signature': _read(folder / 'installers.sig', 256).decode('ascii').removesuffix('\n')}
                source = BIN.parent / 'dist' / PLATFORMS[suffix] / name
                if any(path.is_symlink() for path in (source, source.parent, source.parent.parent)) or not source.is_file():
                    return None
            else:
                index = state.get('installerIndex')
                source = record['installers'][suffix]
                if not _github_link(source, PREFIX + factory['version'], name):
                    return None
            item = _installer_files(index, factory, local=local)[suffix]
            if local and source.stat().st_size != item['bytes']:
                return None
            return index, item, source
        except (*_INVALID, OSError):
            return None

    def development_files(self, key_id):
        """Browse the trusted local build, not the winner of automatic update selection."""
        missing = {'ok': True, 'error': 'no_development_build'}
        record = _development(key_id)
        if not record:
            return missing
        target = record['target']
        if not releases.matches(BIN / target['sha256'] / 'core.asar', target):
            return missing
        files = []
        for suffix in INSTALLERS:
            package = self._package({}, record, suffix)
            if package and releases.matches(package[2], package[1]):
                files.append(suffix)
        if record != _development(key_id):
            raise InstanceError('client_core_changed', 409)
        return {'ok': True, 'files': files, **{k: target[k] for k in ('version', 'runtimeVersion', 'sha256')}}

    def development_file(self, key_id, sha, name):
        record = _development(key_id)
        unavailable = InstanceError('client_development_unavailable', 404)
        if not record or record['target']['sha256'] != sha:
            raise unavailable
        target = record['target']
        folder = BIN / sha
        try:
            if name in INSTALLERS:
                package = self._package({}, record, name)
                if not package:
                    raise unavailable
                _, item, source = package
                file, size, filename = _checked_file(source, item), item['bytes'], source.name
            elif name == 'core.asar':
                file, size, filename = _checked_file(folder / name, target), target['bytes'], name
            elif name in ('manifest.json', 'manifest.sig'):
                raw = _read(folder / name, MAX_MANIFEST if name == 'manifest.json' else 256)
                if ((name == 'manifest.json' and raw != record['manifest'].encode()) or
                        (name == 'manifest.sig' and raw.strip() != record['signature'].encode())):
                    raise unavailable
                file, size, filename = io.BytesIO(raw), len(raw), name
            else:
                raise unavailable
        except (ValueError, OSError):
            raise unavailable from None
        if not file:
            raise unavailable
        # Recheck the build pointer after hashing; a core-only rebuild can replace it mid-read.
        if record != _development(key_id) or (name in INSTALLERS and package != self._package({}, record, name)):
            file.close()
            raise InstanceError('client_core_changed', 409)
        return file, size, filename

    def offer(self, installed):
        state = self.state()
        return self._offer(installed, state, self._selected(state, installed['dev'], installed.get('devKeyId')))

    def _offer(self, installed, state, record):
        target = record['target'] if record else None
        withdrawn = installed['version'] in (state.get('withdrawn') or [])
        if not target:
            status = 'withdrawn' if withdrawn else 'unavailable'
        elif versioning.newer(installed['version'], target['version']):
            status = 'withdrawn' if withdrawn else 'ahead'
        elif target['runtime'] != installed['runtime'] or target['runtimeHash'] != installed['runtimeHash']:
            status = 'runtime'
        elif target['version'] != installed['version']:
            status = 'available'
        else:
            status = 'current' if target['sha256'] == installed['sha256'] else 'mismatch'
        result = {'ok': True, 'state': status, 'target': target, 'notes': record.get('notes', '') if record else '',
                'prerelease': self.prerelease(),
                **({'retryAfterSeconds': RETRY_SECONDS} if state.get('error') == 'github_unreachable' else {})}
        if installed.get('devKeyId'):
            result['devKeyId'] = installed['devKeyId']
        pending = installed.get('pending')
        if pending and pending in (state.get('withdrawn') or []):
            result['pendingWithdrawn'] = pending
        return result

    async def update(self, query):
        suffix = query.get('installer')
        if (suffix not in (None, 'none', *INSTALLERS) or not re.fullmatch(r'[1-9][0-9]{0,9}', query.get('runtime', ''))
                or query.get('dev', '0') not in ('0', '1') or query.get('check', '0') not in ('0', '1')):
            raise InstanceError('invalid_client_build')
        installed = dict(query, dev=query.get('dev') == '1', runtime=int(query['runtime']))
        dev_key = installed.get('devKeyId')
        pending = query.get('pending', '')
        if (not valid_build(installed) or pending and not valid_version(pending)
                or dev_key is not None and (not installed['dev'] or not digest(dev_key))):
            raise InstanceError('invalid_client_build')
        manual = query.get('check') == '1'
        # A fresh desktop can sign in before the controller's startup check finishes.
        # Join that check rather than reporting no update for the next 24 hours.
        if manual or (self.stale() and (pending or dev_key or not (installed['dev'] and _local()))):
            await self.check(force=manual, installed=installed['version'], pending=pending)
        state = self.state()
        selected = self._selected(state, installed['dev'], dev_key)
        result = self._offer(installed, state, selected)
        if result['state'] != 'runtime':
            return result
        if 'installer' not in query and installed['dev']:
            from app.update.client_bridge import bridge_for
            if bridge := bridge_for(installed, selected):
                return self._offer(installed, state, bridge)
        # The installed runtime accepts only a different, newer factory. A
        # newer ASAR may refer to a base older than the running client.
        target = selected['target']
        # Older development clients auto-install the public launcher and lose
        # their local trust identity. They can still fetch the package manually.
        if installed['dev'] and not selected['local'] and query.get('confirmPackage') != '1':
            return result
        if (suffix not in INSTALLERS or target['runtimeHash'] == installed['runtimeHash']
                or not versioning.newer(target['runtimeVersion'], installed['version'])):
            return result
        try:
            package = self._package(state, selected, suffix)
        except InstanceError:
            result['retryAfterSeconds'] = RETRY_SECONDS
            return result
        if package:
            index, item, source = package
            # A local packager can still be writing dist/. Don't claim that
            # platform is ready until the approved bytes actually exist.
            if not selected['local'] or await asyncio.to_thread(releases.matches, source, item):
                result['installer'] = index
        return result

    async def installer(self, sha, query):
        """Return a checked, rewound open file and its exact signed byte count."""
        dev_key = query.get('devKeyId')
        if (not digest(sha) or len(query) != len(set(query)) or set(query) - {'devKeyId'} != {'dev', 'installer', 'target'}
                or dev_key is not None and (not digest(dev_key) or query.get('dev') != '1')
                or not digest(query['target']) or query['installer'] not in INSTALLERS or query['dev'] not in ('0', '1')):
            raise InstanceError('invalid_client_installer')
        dev, suffix = query['dev'] == '1', query['installer']

        def current():
            state = self.state()
            selected = self._selected(state, dev, dev_key)
            if selected and selected['target']['sha256'] == query['target']:
                package = self._package(state, selected, suffix)
                if package and package[1]['sha256'] == sha:
                    return package
            raise InstanceError('client_installer_unavailable', 404)

        async with self._installer_downloads[suffix]:
            selected = self._selected(self.state(), dev, dev_key)
            if selected and not selected['local'] and self.stale():
                await self.check(force=False)
            expected = current()
            _, item, source = expected
            try:
                if isinstance(source, Path):
                    file = await asyncio.to_thread(_checked_file, source, item)
                else:
                    folder = self.cache / 'installers'
                    if folder.is_symlink():
                        raise ValueError('invalid_cache')
                    folder.mkdir(parents=True, exist_ok=True)
                    path = folder / f'{sha}.bin'
                    file = await asyncio.to_thread(_checked_file, path, item)
                    if file is None:
                        temp = folder / f'{suffix}.partial'
                        temp.unlink(missing_ok=True)
                        try:
                            await _fetch_installer(source, item, temp)
                            if current() != expected:
                                raise InstanceError('client_installer_changed', 409)
                            temp.replace(path)
                        finally:
                            temp.unlink(missing_ok=True)
                        file = await asyncio.to_thread(_checked_file, path, item)
                if file is None:
                    raise ValueError('installer_mismatch')
            except InstanceError:
                raise
            except (httpx.HTTPError, httpx.InvalidURL, OSError, ValueError):
                raise InstanceError('client_installer_download_failed', 502) from None
            try:
                if current() != expected:
                    raise InstanceError('client_installer_changed', 409)
                return file, item['bytes']
            except BaseException:
                file.close()
                raise

    def _record(self, sha):
        if digest(sha):
            state = self.state()
            for dev in (False, True):
                selected = self._selected(state, dev)
                if selected and selected['target']['sha256'] == sha:
                    return selected
                if dev and selected:
                    from app.update.client_bridge import bridge_record
                    bridge = bridge_record(sha, selected)
                    if bridge and bridge['target']['sha256'] == sha:
                        return bridge
        raise InstanceError('client_core_unavailable', 404)

    async def envelope(self, sha):
        # A node can reconnect before the daily loop's first check completes.
        # Never hand it a stale public pick until that check has run.
        if not self._record(sha)['local'] and self.stale():
            await self.check(force=False)
        async with self._downloading:
            record = self._record(sha)
            size = record['target']['bytes']
            path = BIN / sha / 'core.asar' if record['local'] else self.cache / f'{sha}.asar'
            try:
                data = await asyncio.to_thread(_read, path, size)
            except (OSError, ValueError):
                data = b''
            if len(data) != size or hashlib.sha256(data).hexdigest() != sha:
                if record['local']:
                    raise InstanceError('client_core_invalid', 502)
                temp = path.with_suffix('.partial')
                try:
                    async with asyncio.timeout(110), _public() as http:
                        data = await _asset(http, record['url'], size)
                    if len(data) != size or hashlib.sha256(data).hexdigest() != sha:
                        raise ValueError('invalid_core')
                    temp.unlink(missing_ok=True)
                    with temp.open('xb') as f:
                        f.write(data)
                    if record != self._record(sha):
                        raise InstanceError('client_core_changed', 409)
                    temp.replace(path)
                except InstanceError:
                    raise
                except (httpx.HTTPError, OSError, ValueError):
                    raise InstanceError('client_core_download_failed', 502) from None
                finally:
                    temp.unlink(missing_ok=True)
            if record != self._record(sha):
                raise InstanceError('client_core_changed', 409)
            return {'manifest': record['manifest'], 'signature': record['signature'], 'core': base64.b64encode(data).decode()}
