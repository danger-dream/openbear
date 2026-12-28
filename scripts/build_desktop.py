#!/usr/bin/env python3
"""Build only affected development artifacts. Never change the active dist or update channel."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

if __package__:
    from . import build_client as client
    from .release_support.scope import normalized
else:
    import build_client as client
    from release_support.scope import normalized

ROOT = client.ROOT


def sha(data):
    return hashlib.sha256(data).hexdigest()


def inputs(root):
    web = root / 'web'
    pages = [p for sub in ['src', 'desktop', 'public'] for p in (web / sub).rglob('*')
             if p.is_file() and not re.search(r'(^|/)(?:testing|__tests__)/|(?:\.test|Fixture)\.[cm]?js$', p.as_posix())]
    pages.extend(p for p in web.iterdir() if p.is_file() and p.suffix in ('.js', '.mjs', '.cjs', '.json', '.html') and '.test.' not in p.name)
    pages.append(root / 'scripts/desktop_surface.py')
    host = root / 'client'
    core = [p for sub in ['src', 'ui'] for p in (host / sub).iterdir() if p.suffix in ('.cjs', '.js', '.html', '.css', '.svg', '.png')]
    core.extend(host / path for path in ['scripts/core.cjs', 'scripts/assets.cjs', 'pair/index.cjs'])
    package = json.loads((host / 'package.json').read_bytes())

    def files(paths):
        result = {}
        for path in sorted(paths):
            name = path.relative_to(root).as_posix()
            if path.is_symlink():
                raise ValueError('Unexpected symlink: ' + name)
            result[name] = sha(normalized(name, path.read_bytes()))
        return result

    return {'web': files(pages), 'core': {**files(core), 'entry': package['main']}, 'runtime': client.runtime_hash(root)}


def changes(before, after, *, runtime_ok=True, core_ok=True, web_ok=True):
    result = {}
    for component in ['core', 'web']:
        previous, current = before.get(component, {}), after[component]
        changed = sorted(k for k in previous.keys() | current.keys() if previous.get(k) != current.get(k))
        if changed:
            result[component] = changed
    if before.get('runtime') != after['runtime'] or not runtime_ok:
        result['runtime'] = ['基础环境、信任身份变化或无可用底座']
    if not core_ok or 'runtime' in result:
        result.setdefault('core', ['核心缺失或需要嵌入安装包'])
    if not web_ok:
        result.setdefault('web', ['缺少可验证的网页候选'])
    return result


def manifest(directory, digest, pub):
    if not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{64}', digest):
        return None
    folder = directory / digest
    try:
        data = client.assets.signed_object((folder / 'manifest.json').read_bytes(), (folder / 'manifest.sig').read_bytes().strip(), pub)
        if data['sha256'] == digest == sha((folder / 'core.asar').read_bytes()) and client.versions.is_dev(data['version']):
            return data
    except (OSError, ValueError, KeyError, client.assets.ReleaseError):
        pass
    return None


def read(path):
    return json.loads(path.read_bytes()) if path.is_file() else {}


def web_digest(folder):
    if not (folder / 'index.html').is_file():
        return None
    return sha(client.json_bytes({f.relative_to(folder).as_posix(): sha(f.read_bytes()) for f in sorted(folder.rglob('*')) if f.is_file()}))


def build(directory, plan_only=False):
    state_file = directory / '.desktop-build.json'
    state = read(state_file)
    current = inputs(ROOT)
    previous = state.get('inputs', {})
    active = read(directory / 'current.json').get('sha256')
    public = b''
    try:
        public = client.public(client.signing_key(False, create=False))
    except FileNotFoundError:
        pass
    candidates = (manifest(directory, value, public) for value in (state.get('sha256'), active))
    base = next((m for m in candidates if m and m.get('runtimeHash') == current['runtime']), None)
    if base:
        previous.setdefault('runtime', base['runtimeHash'])
    dist = state.get('web', '')
    valid = bool(re.fullmatch(r'web-[0-9.]+-dev\.\d+', dist) and state.get('webDigest') and web_digest(directory / dist) == state['webDigest'])
    todo = changes(previous, current, runtime_ok=bool(base), core_ok=bool(base and base['sha256'] == state.get('sha256')), web_ok=valid)
    for key in ['runtime', 'core', 'web']:
        if key in todo:
            print(f'{key}: {len(todo[key])} — ' + ', '.join(todo[key][:5]), flush=True)
    if not todo:
        print('开发候选未变化，沿用现有产物。')
    if plan_only:
        return todo
    if 'core' in todo:
        args = argparse.Namespace(release=False, output=None, runtime_version=None, runtime='runtime' in todo, target=None)
        built = client.build(args, stage=True, baseline=base and base['sha256'])
        if inputs(ROOT)['core'] != current['core']:
            raise ValueError('Client inputs changed during build')
        state.update(sha256=built['sha256'], version=built['version'])
        previous.update(core=current['core'], runtime=current['runtime'])
        state['inputs'] = previous
        client.replace(state_file, client.json_bytes(state))
    if 'web' in todo:
        with tempfile.TemporaryDirectory(dir=directory, prefix='.web-') as tmp:
            stage = Path(tmp) / 'dist'
            env = client.build_env()
            env.pop('OPENBEAR_SKIP_DEV_BUMP', None)
            subprocess.run(['npm.cmd' if os.name == 'nt' else 'npm', 'run', 'build', '--', '--outDir', str(stage)],
                           check=True, env=env, cwd=ROOT / 'web')
            info = read(stage / 'build-info.json')
            if not client.versions.is_dev(info.get('version', '')) or inputs(ROOT)['web'] != current['web']:
                raise ValueError('Unexpected Web version or inputs changed during build')
            if not list((stage / 'assets').glob('desktop-*.json')):
                raise ValueError('Missing signed desktop UI')
            dist = 'web-' + info['version']
            stage.rename(directory / dist)
        state.update(web=dist, webDigest=web_digest(directory / dist), inputs=current)
        client.replace(state_file, client.json_bytes(state))
    print(json.dumps({k: state[k] for k in ['web', 'version', 'sha256']}, ensure_ascii=False))
    return todo


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--plan', action='store_true', help='只显示受影响的构建，不递增版本号')
    args = parser.parse_args()
    target = ROOT / 'client/bin'
    if target.is_symlink() or target.parent.is_symlink():
        raise ValueError('Symlinked client output')
    if args.plan:
        build(target, True)
    else:
        target.mkdir(exist_ok=True)
        with (target / '.lock').open('a') as lock:
            if os.name == 'posix':
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            build(target)
