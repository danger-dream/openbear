"""Independent desktop-v releases. Only a signed-in request or maintenance of an
installed desktop fetches assets; the public node route never contacts GitHub."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import time

import httpx

from app import versioning
from app.servers import install, releases

PREFIX = 'desktop-v'
MANIFEST = 'manifest.json'
MAX_SIZE = 64 << 20
CLAIM_SECONDS = 600
_locks = {}


class PackageError(Exception):
    pass


def _valid(entry, target, version):
    return (isinstance(entry, dict) and entry.get('version') == version
            and entry.get('filename') == f'openbear-desktop-{target}.zip'
            and type(entry.get('size')) is int and 0 < entry['size'] <= MAX_SIZE
            and re.fullmatch(r'[0-9a-f]{64}', str(entry.get('sha256', ''))))


def _manifest(value, version):
    rows = value.get('targets') if isinstance(value, dict) else None
    return (isinstance(rows, dict) and value.get('schema') == 1 and value.get('version') == version
            and rows.keys() == install.DESKTOP_PACKAGES.keys()
            and all(_valid(row, key, version) for key, row in rows.items()))


def _offered(version):
    return (isinstance(version, str) and len(version) < 64 and versioning.offered(version, releases.taking_prereleases())
            and str(versioning.parse(version)) == version)


def _cached(state, target):
    root = releases.desktop_cache()
    version = state.get('latest')
    if not root or not _offered(version):
        return None
    directory = root / version
    value = releases._read(directory / MANIFEST)
    if not _manifest(value, version):
        return None
    entry = value['targets'][target]
    return dict(entry, target=target, source='github', path=directory / entry['filename'])


def selected(target):
    if target not in install.DESKTOP_PACKAGES:
        return None
    if entry := install.desktop_package_info(target):
        return entry
    root = releases.desktop_cache()
    return _cached(releases._read(root / 'state.json'), target) if root else None


def _claims(root, target):
    records = releases._read(root / f'prepared-{target}.json')
    now = time.time()
    return {v: at for v, at in records.items() if _offered(v) and type(at) in (int, float) and 0 <= now - at <= CLAIM_SECONDS}


def _prepared(info):
    # Only a verified prepare extends a handoff, never a public GET.
    if info['source'] == 'github':
        root, target = info['path'].parent.parent, info['target']
        claims = _claims(root, target)
        claims[info['version']] = time.time()
        releases._write(root / f'prepared-{target}.json', claims)
    return info


async def _retained(api, base, root, tags, latest):
    # Include a prepare that began against the previous manifest and is still downloading.
    versions = {releases._read(root / 'state.json').get('latest')}
    for target in install.DESKTOP_PACKAGES:
        versions.update(_claims(root, target))
    retained = []
    for version in (versions & tags) - {latest}:
        if not _offered(version):
            continue
        tag = PREFIX + version
        res = await api.get(f'{base}/releases/tags/{tag}')
        if res.status_code == 404:
            continue
        res.raise_for_status()
        row = res.json()
        if (isinstance(row, dict) and row.get('tag_name') == tag and not row.get('draft')
                and (not row.get('prerelease') or releases.taking_prereleases())):
            retained.append(version)
    return sorted(retained)


async def _discover(root):
    base = releases._api()
    # Only API requests use the repository credential. Asset redirects get no bearer token.
    async with releases._client(15) as api, httpx.AsyncClient(timeout=15, follow_redirects=True) as public:
        tags = await releases._tags(api, base, PREFIX)
        versions = sorted(filter(_offered, tags), key=releases.version_key, reverse=True)
        invalid = False
        for version in versions[:releases.MAX_CANDIDATES]:
            tag = PREFIX + version
            res = await api.get(f'{base}/releases/tags/{tag}')
            if res.status_code == 404:
                continue
            res.raise_for_status()
            row = res.json()
            if not isinstance(row, dict) or row.get('tag_name') != tag or row.get('draft'):
                continue
            if row.get('prerelease') and not releases.taking_prereleases():
                continue
            links = {a['name']: a['browser_download_url'] for a in row.get('assets') or []
                     if isinstance(a, dict) and isinstance(a.get('name'), str) and releases._link(a.get('browser_download_url'))}
            names = {f'openbear-desktop-{t}.zip' for t in install.DESKTOP_PACKAGES}
            if not {MANIFEST, *names} <= links.keys():
                invalid = True
                continue
            async with public.stream('GET', links[MANIFEST]) as manifest:
                manifest.raise_for_status()
                raw = bytearray()
                async for chunk in manifest.aiter_bytes(65536):
                    raw.extend(chunk)
                    if len(raw) > 65536:
                        raise PackageError('desktop_manifest_invalid')
            try:
                data = json.loads(raw)
            except ValueError:
                data = None
            if not _manifest(data, version):
                invalid = True
                continue
            directory = root / version
            previous = releases._read(directory / MANIFEST)
            if _manifest(previous, version) and previous['targets'] != data['targets']:
                raise PackageError('desktop_manifest_invalid')
            releases._write(directory / 'assets.json', {name: links[name] for name in names})
            releases._write(directory / MANIFEST, data)
            return version, await _retained(api, base, root, tags, version)
        if invalid:
            raise PackageError('desktop_manifest_invalid')
        return '', []


async def check():
    root = releases.desktop_cache()
    if not root:
        raise PackageError('desktop_cache_unavailable')
    async with _locks.setdefault('check', asyncio.Lock()):
        previous = releases._read(root / 'state.json')
        now, beta = time.time(), releases.taking_prereleases()
        ttl = 300 if previous.get('error') else releases.CHECK_EVERY
        if previous.get('prerelease') == beta and now - previous.get('checkedAt', 0) < ttl:
            return previous
        state = dict(checkedAt=now, prerelease=beta, latest='', error='')
        try:
            async with asyncio.timeout(45):
                state['latest'], state['retained'] = await _discover(root)
            if not state['latest']:
                state['error'] = 'desktop_package_unavailable'
        except (httpx.HTTPError, TimeoutError, RuntimeError, ValueError):
            state.update(latest=previous.get('latest', ''), retained=previous.get('retained', []), error='desktop_source_unreachable')
        except PackageError as exc:
            state['error'] = str(exc)
        releases._write(root / 'state.json', state)
        return state


def _matches(info):
    path = info['path']
    if path.is_symlink() or not path.is_file() or path.stat().st_size != info['size']:
        return False
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest() == info['sha256']


async def available(target, digest=None):
    """A previously prepared file, never an unauthenticated fetch trigger."""
    info = selected(target)
    if not info:
        return None
    if digest is None or info['sha256'] == digest:
        return info['path'] if await asyncio.to_thread(_matches, info) else None
    if info['source'] != 'github' or not re.fullmatch(r'[0-9a-f]{64}', digest):
        return None
    root = releases.desktop_cache()
    state = releases._read(root / 'state.json')
    for version in _claims(root, target):
        if version not in state.get('retained', []):
            continue
        prior = _cached({'latest': version}, target)
        if prior and prior['sha256'] == digest and await asyncio.to_thread(_matches, prior):
            return prior['path']
    return None


async def resolve(target):
    if target not in install.DESKTOP_PACKAGES:
        raise PackageError('desktop_platform_unsupported')
    if info := install.desktop_package_info(target):
        return info
    state = await check()
    info = _cached(state, target)
    if not info:
        raise PackageError(state.get('error') or 'desktop_package_unavailable')
    return info


async def prepare(target):
    info = await resolve(target)
    path = info['path']
    async with _locks.setdefault(target, asyncio.Lock()):
        if await asyncio.to_thread(_matches, info):
            return _prepared(info)
        if info['source'] != 'github':
            raise PackageError('desktop_checksum_mismatch')
        url = releases._read(path.parent / 'assets.json').get(path.name)
        if not releases._link(url):
            raise PackageError('desktop_manifest_invalid')
        tmp = path.with_suffix('.partial')
        h, size = hashlib.sha256(), 0
        try:
            async with asyncio.timeout(180), httpx.AsyncClient(timeout=40, follow_redirects=True) as client, client.stream('GET', url) as res:
                res.raise_for_status()
                with tmp.open('wb') as out:
                    async for chunk in res.aiter_bytes(1 << 18):
                        size += len(chunk)
                        if size > info['size']:
                            raise PackageError('desktop_checksum_mismatch')
                        h.update(chunk)
                        out.write(chunk)
            if size != info['size'] or h.hexdigest() != info['sha256']:
                raise PackageError('desktop_checksum_mismatch')
            tmp.replace(path)
            return _prepared(info)
        except (httpx.HTTPError, TimeoutError):
            raise PackageError('desktop_source_unreachable') from None
        finally:
            tmp.unlink(missing_ok=True)
