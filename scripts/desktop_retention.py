"""Retention of verified local desktop builds. Called under the development build lock."""
from __future__ import annotations

import json
from pathlib import Path
import shutil

if __package__:
    from . import build_client as client
else:
    import build_client as client

assets, versions = client.assets, client.versions
WEB = {'assets', 'icons', 'inner-apps', 'licenses', 'index.html', 'build-info.json',
       'manifest.webmanifest', 'openbear-push-sw.js'}
CANDIDATE = {'current.json', 'development.pub', 'bridge.json', 'runtime'}


def development(version):
    return versions.is_dev(version) and str(versions.parse(version)) == version


def owned(folder, names):
    return (not folder.is_symlink() and folder.is_dir() and {p.name for p in folder.iterdir()} <= names
            and all(not p.is_symlink() and (p.is_file() or p.is_dir()) for p in folder.rglob('*')))


def prior(items, current, count):
    older = (v for v in items if versions.newer(current, v))
    return sorted(older, key=lambda v: versions.parse(v).key, reverse=True)[:count]


def web_outputs(output, state, live):
    current = live.get('version')
    if not development(current):
        return []
    pages = {}
    for path in output.glob('web-*'):
        version = path.name[4:]
        if not development(version) or not owned(path, WEB):
            continue
        info = path / 'build-info.json'
        if not info.is_file() or not (path / 'index.html').is_file():
            continue
        data = json.loads(info.read_bytes())
        if data.get('version') == version and data.get('buildId'):
            pages[version] = path
    keep = {state.get('web'), state.get('previousWeb')}
    rollback = prior(pages, current, 1)
    return [p for v, p in pages.items() if versions.newer(current, v) and v not in rollback and p.name not in keep]


def old_installers(root, current, keep):
    dist = root / 'dist'
    if dist.is_symlink():
        return
    for target, suffixes in assets.INSTALLERS.items():
        folder = dist / target
        if folder.is_symlink() or not folder.is_dir():
            continue
        for file in folder.glob('OBd-*'):
            if file.is_symlink() or not file.is_file():
                continue
            suffix = next((s for s in suffixes if file.name.endswith('-' + s)), None)
            if not suffix:
                continue
            version = file.name[4:-(len(suffix) + 1)]
            if not development(version) or version in keep or not versions.newer(current, version):
                continue
            try:
                assets.installer_metadata(file)
            except assets.ReleaseError:
                continue
            sidecar = file.with_name(file.name + '.blockmap')
            if not sidecar.is_symlink() and sidecar.is_file():
                yield sidecar
            yield file


def expired(output: Path, state, live):
    if output.is_symlink() or output.parent.is_symlink():
        raise ValueError('Symlinked build root')
    pub = assets.decode((output / 'development.pub').read_bytes(), 32)
    active = client.development_pointer(output, output, pub)
    current = active['version']
    cores, candidates = {}, {}
    keep_ids = {active['sha256'], state.get('sha256'), state.get('previousSha256')}
    for path in output.iterdir():
        if assets.SHA256.fullmatch(path.name) and path.is_dir() and not path.is_symlink():
            m = client.development_core(output, path.name, pub)
            cores[path.name] = m
            if not owned(path, set(assets.CORE + assets.INDEX)):
                keep_ids.add(path.name)
        elif path.name.startswith('candidate-') and development(path.name[10:]):
            if path.is_symlink():
                raise ValueError('Symlinked development candidate')
            # Early candidate directories only stored the digest. Always verify
            # the referenced bytes with the current development identity.
            if (path / 'development.pub').exists():
                client.check_public(path, pub)
            m = client.development_core(output, client.read_pointer(path / 'current.json'), pub)
            if m['version'] != path.name[10:]:
                raise ValueError('Mismatched candidate version')
            if owned(path, CANDIDATE):
                candidates[m['sha256']] = path
            else:
                keep_ids.add(m['sha256'])
    bridge = output / 'bridge.json'
    if bridge.exists():
        assets.regular(bridge, 1024)
        keep_ids.add(assets.strict_object(bridge.read_bytes())['sha256'])
    pointers = output / 'runtime'
    if pointers.is_symlink():
        raise ValueError('Symlinked installer references')
    for pointer in pointers.glob('*.json'):
        keep_ids.add(client.read_pointer(pointer))
    if not (keep_ids - {None}) <= cores.keys():
        raise ValueError('Unresolved development build reference')
    # Pending candidates cannot be inferred from timestamps. A newer version
    # remains eligible for approval; a superseded one cannot be promoted.
    keep = set(prior({m['version'] for m in cores.values()}, current, 2))
    keep.update(m['version'] for k, m in cores.items() if k in keep_ids or not versions.newer(current, m['version']))
    keep.update(m['runtimeVersion'] for m in cores.values() if m['version'] in keep)
    obsolete = [k for k, m in cores.items() if m['version'] not in keep]
    return ([candidates[k] for k in obsolete if k in candidates] + [output / k for k in obsolete]
            + web_outputs(output, state, live) + list(old_installers(output.parent, current, keep)))


def prune(output, state, live, *, preview=False):
    paths = expired(output, state, live)
    if not paths:
        return
    size = sum(f.stat().st_size for p in paths for f in ([p] if p.is_file() else p.rglob('*')) if f.is_file())
    if not preview:
        for path in paths:
            if path.is_dir():
                shutil.rmtree(path)
            else:
                path.unlink()
    print(f"{'可清理' if preview else '已清理'}过期开发产物 {len(paths)} 项，{size / (1 << 20):.1f} MiB")
