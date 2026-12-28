"""Offline node packages share the release cache, never arbitrary download URLs."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import tempfile
from pathlib import Path

from app import versioning
from app.instances.contracts import InstanceError
from app.servers import releases

HEADLESS = 'desktop.windows.headless'
WINDOWS = 'openbear-node-windows-amd64.exe'


def path_for(build, name):
    from app.servers import install
    return (install.BIN if build['source'] == 'local' else releases.cache_dir(build['version'])) / name


def allowed(build):
    """Re-check policy after hashing/downloading, not just when first selected."""
    if build['source'] == 'local':
        return build['version'] not in releases.withdrawn()
    return releases.offered(build['version'])


def stored(build, name):
    meta = build.get('binaries', {}).get(name)
    if meta:
        path = path_for(build, name)
        if releases.matches(path, meta) and allowed(build):
            return path
    return None


def alternatives(preferred, name):
    from app.servers import install
    if name not in releases.NAMES or not preferred:
        return
    local = install.local_manifest()
    builds = []
    if releases.valid_manifest(local, local=True) and not releases.problem(local, local=True):
        builds.append({**local, 'source': 'local'})
    builds.extend(releases.retained())
    for other in sorted(builds, key=lambda b: releases.version_key(b['version']), reverse=True):
        if other['version'] in releases.withdrawn() or versioning.newer(other['version'], preferred['version']):
            continue
        meta = other['binaries'].get(name)
        if not meta or (other['version'] == preferred['version'] and meta != preferred['binaries'].get(name)):
            continue
        features = releases.features_of(other) or ()
        if name == WINDOWS and HEADLESS not in features:
            continue
        if 'desktop.builtin' in (releases.features_of(preferred) or ()) and 'desktop.builtin' not in features:
            continue
        yield other


def resolve(preferred, name, digest=''):
    """Choose the checksum and the matching file together, including for bootstrap scripts."""
    if name not in releases.NAMES or not preferred:
        return {}, None
    meta = preferred['binaries'].get(name)
    eligible = meta and (not digest or meta['sha256'] == digest)
    if eligible and (path := stored(preferred, name)):
        return preferred, path
    for other in alternatives(preferred, name):
        if other == preferred or digest and other['binaries'][name]['sha256'] != digest:
            continue
        if path := stored(other, name):
            return other, path
    return preferred if eligible else {}, None


def inventory():
    from app.servers import install
    preferred = install.manifest()
    rows = []
    for name in releases.NAMES:
        selected, path = resolve(preferred, name)
        meta = selected.get('binaries', {}).get(name, {})
        rows.append({'name': name, 'version': selected.get('version', ''), 'bytes': meta.get('bytes', 0),
                     'ready': bool(path), 'fallback': bool(path and selected['version'] != preferred['version']),
                     'headless': name == WINDOWS and HEADLESS in (selected.get('features') or []),
                     'corrupt': bool(meta and not path and path_for(selected, name).exists()),
                     'canFetch': name in releases.cached_manifest().get('binaries', {}) and preferred.get('source') == 'github'
                     and releases.has_link(preferred['version'], name)})
    return rows


async def prepare(name):
    from app.servers import install
    built = install.manifest()
    if name not in releases.NAMES or name not in built.get('binaries', {}):
        raise InstanceError('node_binary_missing', 404)
    if not await asyncio.to_thread(stored, built, name):
        if built['source'] != 'github' or not await releases.fetch(name):
            raise InstanceError('node_download_failed', 503)
    if not await asyncio.to_thread(stored, built, name):
        raise InstanceError('node_package_changed', 409)


def trusted_manifest(raw, pin):
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        raise InstanceError('node_manifest_invalid', 422) from None
    if not releases.valid_manifest(value) or releases.problem(value) or not all(isinstance(f, str) for f in value['features']):
        raise InstanceError('node_manifest_invalid', 422)
    version = value['version']
    if not isinstance(version, str) or str(versioning.parse(version)) != version or not releases.offered(version):
        raise InstanceError('node_manifest_unavailable', 409)
    known = releases._read(releases.cache_dir(version) / 'manifest.json')
    if not releases.valid_manifest(known, version):
        known = None
    if known and known != value:
        raise InstanceError('node_manifest_conflict', 409)
    if pin or not known:
        if hashlib.sha256(raw).hexdigest() != pin.lower():
            raise InstanceError('node_manifest_mismatch' if pin else 'node_manifest_untrusted', 422)
    return value


async def import_file(request):
    """Owner supplies manifest then one binary. Stream to a non-public path before promoting."""
    if request.content_type != 'multipart/form-data':
        raise InstanceError('node_manifest_invalid', 422)
    if (request.content_length or 0) > releases.MAX_BINARY + (128 << 10):
        raise InstanceError('body_too_large', 413)
    reader = await request.multipart()
    part = await reader.next()
    if getattr(part, 'name', None) != 'manifest':
        raise InstanceError('node_manifest_invalid', 422)
    raw = bytearray()
    while chunk := await part.read_chunk():
        raw.extend(chunk)
        if len(raw) > 65536:
            raise InstanceError('body_too_large', 413)
    pin = request.headers.get('X-Manifest-SHA256', '').strip()
    value = trusted_manifest(raw, pin)
    version = value['version']
    file = await reader.next()
    name = getattr(file, 'filename', '')
    if getattr(file, 'name', None) != 'binary' or name not in value['binaries']:
        raise InstanceError('node_package_wrong_file', 422)
    meta = value['binaries'][name]
    size, digest = 0, hashlib.sha256()
    try:
        root = releases.cache_dir(version).parent
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root, prefix='.import-') as work:
            path = Path(work) / name
            with path.open('xb') as f:
                while chunk := await file.read_chunk(256 * 1024):
                    size += len(chunk)
                    if size > meta['bytes']:
                        raise InstanceError('node_package_mismatch', 422)
                    digest.update(chunk)
                    f.write(chunk)
                f.flush()
                await asyncio.to_thread(os.fsync, f.fileno())
            if size != meta['bytes'] or digest.hexdigest() != meta['sha256'] or await reader.next() is not None:
                raise InstanceError('node_package_mismatch', 422)
            async with releases._locks.setdefault('check', asyncio.Lock()), releases._locks.setdefault(name, asyncio.Lock()):
                trusted_manifest(raw, pin)
                target = releases.cache_dir(version)
                target.mkdir(exist_ok=True)
                path.chmod(0o755)
                path.replace(target / name)
                if not releases.valid_manifest(releases._read(target / 'manifest.json'), version):
                    releases._write(target / 'manifest.json', value)
                    releases._write(target / 'offline.json', {'imported': True})
                state = releases.state()
                if not releases.cached_manifest() or versioning.newer(version, state.get('latest')):
                    releases._write(root / 'state.json', {**state, 'latest': version, 'prerelease': releases.taking_prereleases()})
    except OSError:
        raise InstanceError('node_cache_write_failed', 503) from None
