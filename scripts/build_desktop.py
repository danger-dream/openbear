#!/usr/bin/env python3
"""Build and activate changed development artifacts; --stage-only keeps them private."""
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
    from . import build_client as client, desktop_retention as retention
    from .release_support.scope import normalized
else:
    import build_client as client
    import desktop_retention as retention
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

    return {'web': files(pages), 'core': {**files(core), 'entry': package['main']}, 'runtime': client.runtime_hash(root),
            'compatibility': client.runtime_inputs(root), 'installers': client.materials(root)}


def changed_files(previous, current):
    return sorted(k for k in previous.keys() | current.keys() if previous.get(k) != current.get(k))


def changes(before, after, *, runtime_ok=True, core_ok=True, web_ok=True):
    result = {}
    for component in ['core', 'web']:
        previous, current = before.get(component, {}), after[component]
        changed = changed_files(previous, current)
        if changed:
            result[component] = changed
    if before.get('runtime') != after['runtime'] or not runtime_ok:
        diff = changed_files(before.get('compatibility', {}), after.get('compatibility', {}))
        result['runtime'] = diff or ['基础环境、信任身份变化或无可用底座']
    installers = {target: diff for target, previous in before.get('installers', {}).items()
                  if (diff := changed_files(previous, after['installers'][target]))}
    if installers:
        result['installers'] = installers
    if not core_ok or 'runtime' in result:
        result.setdefault('core', ['核心缺失或需要嵌入安装包'])
    if not web_ok:
        result.setdefault('web', ['缺少可验证的网页候选'])
    return result


def compatible_core(directory, current):
    try:
        pub = client.public(client.signing_key(False, create=False))
    except FileNotFoundError:
        return None
    generation = int((ROOT / 'client/RUNTIME_VERSION').read_text())
    for staged in (True, False):
        try:
            m = client.staged_core(directory, pub) if staged else client.development_pointer(directory, directory, pub)
            if m and (m['runtimeHash'], m['runtime']) == (current['runtime'], generation):
                return m
        except (OSError, ValueError, client.assets.ReleaseError):
            continue
    return None


def read(path):
    return json.loads(path.read_bytes()) if path.is_file() else {}


def web_digest(folder, *, live=None):
    # Hash only the candidate's files: a live dist also retains old chunks.
    # build-info.json alone is not a commit marker; a writer can be interrupted
    # after replacing it but before switching index.html.
    root = live if live is not None else folder
    if not (root / 'index.html').is_file():
        return None
    files = {}
    for source in folder.rglob('*'):
        if source.is_file():
            name = source.relative_to(folder).as_posix()
            path = root / name
            if not path.is_file() or path.is_symlink():
                return None
            files[name] = sha(path.read_bytes())
    return sha(client.json_bytes(files))


def publish_web(folder, live, commit=None):
    # Keep the Web writer's claim until the client pointers commit. Closing
    # stdin without acknowledging (including parent exit) signals rollback.
    script = """
        import {readSync, writeSync} from 'node:fs';
        import {publishPrepared} from './buildOutput.mjs';
        const [source, expected, joint] = process.argv.slice(1);
        publishPrepared(source, expected, process.cwd(), joint ? () => {
            writeSync(1, 'R');
            const ack = Buffer.alloc(1);
            if (readSync(0, ack, 0, 1, null) !== 1 || ack[0] !== 49) throw Error('Client switch aborted');
        } : undefined);
    """
    args = ['node', '--input-type=module', '-e', script, str(folder.resolve()), live.get('buildId', ''), '1' if commit else '']
    with subprocess.Popen(args, cwd=ROOT / 'web', env=client.build_env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        if commit:
            if proc.stdout.read(1) != b'R':
                raise RuntimeError('Frontend writer did not reach the client commit')
            commit()
            proc.stdin.write(b'1')
        proc.stdin.close()
        if proc.wait():
            raise subprocess.CalledProcessError(proc.returncode, args)


def show_installers(directory, base):
    try:
        key = client.factory_source(directory, base) / 'development.pub'
        client.assets.regular(key, 128)
        pub = client.assets.decode(key.read_bytes(), 32)
        have = client.installer_inventory(directory, base, pub)
    except (OSError, ValueError, client.assets.ReleaseError):
        have = []
    missing = sorted(client.assets.PLATFORM.keys() - set(have))
    note = '，缺少或无法验证：' + ', '.join(missing) if missing else '，平台齐全'
    print(f"开发安装件 {base['runtimeVersion']}：{len(have)}/{len(client.assets.PLATFORM)}{note}")


def tidy(directory, state, live, preview=False):
    try:
        retention.prune(directory, state, live, preview=preview)
    except (OSError, ValueError, KeyError, TypeError, client.assets.ReleaseError) as error:
        print(f'过期开发产物未能全部清理：{error}')


def build(directory, plan_only=False, *, runtime=False, targets=None, stage_only=False, client_only=False):
    state_file = directory / '.desktop-build.json'
    state = read(state_file)
    current = inputs(ROOT)
    previous = state.get('inputs', {})
    base = compatible_core(directory, current)
    if base:
        previous['runtime'] = base['runtimeHash']
        print(f"兼容核心 {base['version']}，出厂版 {base['runtimeVersion']}，不要求重装。")
    dist = state.get('web', '')
    live = {} if client_only else read(ROOT / 'web/dist/build-info.json')
    valid = client_only or bool(re.fullmatch(r'web-[0-9.]+-dev\.\d+', dist) and state.get('webDigest')
                                and web_digest(directory / dist) == state['webDigest']
                                and (not live or not client.versions.newer(live['version'], dist[4:])))
    todo = changes(previous, current, runtime_ok=bool(base), core_ok=bool(base and base['sha256'] == state.get('sha256')), web_ok=valid)
    if client_only:
        todo.pop('web', None)
        if not base and not (directory / 'current.json').exists():
            todo.pop('runtime', None)
    targets = targets or client.host_targets()
    if runtime:
        todo.setdefault('runtime', ['显式刷新安装件，兼容设备仍只需核心'])
        todo.setdefault('core', ['所有平台共用一份出厂核心'])
    for key in ['runtime', 'core', 'web']:
        if key in todo:
            shown = todo[key][:10] if key == 'web' and not previous.get('web') else todo[key]
            print(f'{key}: {len(todo[key])} — ' + ', '.join(shown), flush=True)
    if 'installers' not in previous:
        print('尚无安装材料比对记录；不据此触发打包。')
    for target, names in todo.get('installers', {}).items():
        print(f"安装材料 {target}: {', '.join(names)}（需刷新时指定 --runtime --target {target}）")
    if 'runtime' in todo:
        print('安装件：' + ', '.join(targets) + ('（已选择）' if runtime else '（待显式选择 --runtime）'))
    elif 'core' not in todo and 'web' not in todo:
        print('核心和 Web 无变化，沿用现有产物。')
    if plan_only:
        if base:
            show_installers(directory, base)
            if (directory / 'current.json').is_file():
                tidy(directory, state, live, preview=True)
        return todo
    if 'runtime' in todo and not runtime:
        raise ValueError('无可复用的兼容底座，请先检查计划并用 --runtime 明确选择构建安装件')
    if 'core' in todo:
        args = argparse.Namespace(release=False, output=None, runtime_version=None, runtime=runtime, target=targets if runtime else None)
        built = client.build(args, stage=True, baseline=base and base['sha256'])
        after = inputs(ROOT)
        if (after['core'] != current['core'] or built['runtimeHash'] != current['runtime']
                or runtime and any(after['installers'][target] != current['installers'][target] for target in targets)):
            raise ValueError('Client inputs changed during build')
        base = built
        state.update(sha256=built['sha256'], version=built['version'])
        previous.update(core=current['core'], runtime=current['runtime'], compatibility=current['compatibility'])
        if runtime:
            previous.setdefault('installers', current['installers']).update({target: current['installers'][target] for target in targets})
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
        previous['web'] = current['web']
        state.update(web=dist, webDigest=web_digest(directory / dist), inputs=previous)
        client.replace(state_file, client.json_bytes(state))
    # Migrate old candidate records once. ASAR/Web builds must not acknowledge
    # pending installer changes, especially for platforms not built on this host.
    if 'installers' not in previous or 'compatibility' not in previous:
        previous.setdefault('installers', current['installers'])
        previous.setdefault('compatibility', current['compatibility'])
        state['inputs'] = previous
        client.replace(state_file, client.json_bytes(state))
    if stage_only:
        print('仅试构建，未切换网页或开发通道。')
    else:
        final = inputs(ROOT)
        if final['core'] != current['core'] or final['runtime'] != current['runtime'] or not client_only and final['web'] != current['web']:
            raise ValueError('Desktop inputs changed before activation')
        switch_web = None
        if not client_only:
            folder = directory / state['web']
            info = read(folder / 'build-info.json')
            if not info.get('buildId') or state['web'] != 'web-' + info['version'] or web_digest(folder) != state['webDigest']:
                raise ValueError('Web build changed before activation')
            same = (info['buildId'], info['version']) == (live.get('buildId'), live.get('version'))
            if not same or web_digest(folder, live=ROOT / 'web/dist') != state['webDigest']:
                if not same and live and not client.versions.newer(info['version'], live['version']):
                    raise ValueError('Refusing to replace a newer or conflicting frontend')
                def switch_web(commit):
                    publish_web(folder, live, commit)
        pointer = directory / 'current.json'
        previous_sha = client.read_pointer(pointer) if pointer.is_file() else None
        if previous_sha and previous_sha != base['sha256']:
            state['previousSha256'] = previous_sha
        if switch_web and live and live['version'] != info['version'] and client.versions.is_dev(live.get('version')):
            state['previousWeb'] = 'web-' + live['version']
        if state != read(state_file):
            client.replace(state_file, client.json_bytes(state))
        switched = client.accept_development(base, switch_web=switch_web)
        show_installers(directory, base)
        print(f"开发通道：{base['version']}（{'已更新' if switched else '已是当前版本'}）")
        if not client_only:
            print(f"主控网页：{info['version']}（{'已更新' if switch_web else '已是当前版本'}）")
        tidy(directory, state, {} if client_only else info)
    print(json.dumps(base if client_only else {k: state[k] for k in ['web', 'version', 'sha256']}, ensure_ascii=False))
    return todo


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--plan', action='store_true', help='只显示受影响的构建，不递增版本号')
    parser.add_argument('--stage-only', action='store_true', help='只试构建，不切换网页或开发通道')
    parser.add_argument('--runtime', action='store_true', help='为新安装制作出厂核心和安装件')
    parser.add_argument('--target', choices=client.TARGETS, action='append', help='仅制作选定平台的安装件，可重复')
    args = parser.parse_args()
    if args.target and not args.runtime:
        parser.error('--target requires --runtime')
    target = ROOT / 'client/bin'
    if target.is_symlink() or target.parent.is_symlink():
        raise ValueError('Symlinked client output')
    if args.plan:
        build(target, True, runtime=args.runtime, targets=args.target)
    else:
        target.mkdir(exist_ok=True)
        with (target / '.lock').open('a') as lock:
            if os.name == 'posix':
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            build(target, runtime=args.runtime, targets=args.target, stage_only=args.stage_only)
