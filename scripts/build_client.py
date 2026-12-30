#!/usr/bin/env python3
"""Build a signed, platform independent OBd core. Installers are opt-in."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

if __package__:
    from .release_support import client_assets as assets
    from .release_support.versions import versioning as versions
else:
    from release_support import client_assets as assets
    from release_support.versions import versioning as versions

ROOT = Path(__file__).resolve().parents[1]
TARGETS = {'windows-amd64': ('win32', 'x64'), 'linux-amd64': ('linux', 'x64'),
           'linux-arm64': ('linux', 'arm64'), 'darwin-arm64': ('darwin', 'arm64')}
ASSETS = assets.CORE


def build_env():
    return {k: v for k, v in os.environ.items() if k not in ('OPENBEAR_CLIENT_SIGNING_KEY', 'GH_TOKEN', 'GITHUB_TOKEN')}


def runtime_hash(root=ROOT):
    digest = subprocess.check_output(['node', 'scripts/runtime.cjs'], cwd=Path(root) / 'client', text=True, env=build_env()).strip()
    if not assets.SHA256.fullmatch(digest):
        raise ValueError('Invalid runtime hash')
    return digest


def runtime_inputs(root):
    raw = subprocess.check_output(['node', 'scripts/runtime.cjs', '--inputs'], cwd=root / 'client', env=build_env())
    return assets.strict_object(raw)


def installer_targets(name):
    if name.startswith('client/pair/'):
        if name.endswith('.ps1'):
            return ['windows-amd64']
        if name.endswith('.sh'):
            return [target for target in TARGETS if target != 'windows-amd64']
    if name in ('client/scripts/mac-sign.cjs', 'client/scripts/pack.cjs'):
        return ['darwin-arm64']
    if (name in ('client/scripts/package.cjs', 'client/scripts/assets.cjs', 'client/package.json', 'client/package-lock.json')
            or name.startswith('client/extension/') and not name.startswith('client/extension/test/')
            and '.test.' not in name and not name.endswith('.md')):
        return list(TARGETS)
    return []


def installer_inputs(root):
    """Audit changes to the installer recipe and resources separately from the launcher ABI."""
    host = root / 'client'
    result = {}
    for directory in ('scripts', 'extension', 'pair', '.'):
        paths = (host / directory).rglob('*') if directory == 'extension' else (host / directory).glob('*')
        for file in paths:
            name = file.relative_to(root).as_posix()
            if not installer_targets(name):
                continue
            if file.is_symlink() or file.parent.is_symlink():
                raise ValueError('Symlinked installer input: ' + name)
            if not file.is_file():
                continue
            raw = file.read_bytes()
            if name in ('client/package.json', 'client/package-lock.json'):
                data = json.loads(raw)
                data.pop('version', None)
                if name.endswith('-lock.json'):
                    data['packages'][''].pop('version', None)
                else:
                    data.pop('scripts', None)
                    data.pop('main', None)
                raw = json_bytes(data)
            result[name] = hashlib.sha256(raw).hexdigest()
    return result


def materials(root):
    records = installer_inputs(root)
    return {target: {name: value for name, value in records.items() if target in installer_targets(name)}
            for target in TARGETS}


def host_targets():
    if sys.platform == 'darwin':
        return ['darwin-arm64']
    if sys.platform == 'win32':
        return ['windows-amd64']
    return list(TARGETS)[:3]


def json_bytes(data):
    return (json.dumps(data, sort_keys=True, separators=(',', ':')) + '\n').encode()


def replace(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
        os.chmod(f.name, path.stat().st_mode & 0o777 if path.exists() else 0o644)
    try:
        os.replace(f.name, path)
    finally:
        Path(f.name).unlink(missing_ok=True)


def public(key):
    return key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def signing_key(release, *, create=True):
    if release:
        if not os.environ.get('OPENBEAR_CLIENT_SIGNING_KEY'):
            raise ValueError('OPENBEAR_CLIENT_SIGNING_KEY must name the official signing key file')
        path = Path(os.environ['OPENBEAR_CLIENT_SIGNING_KEY']).expanduser()
    else:
        path = Path.home() / '.config/openbear/client-signing/development.pem'
        if not create:
            # A missing key is normal on a first plan. Keep invalid files and
            # dangling symlinks distinct from absence, and never create here.
            path.lstat()
        elif not path.exists():
            path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            key = Ed25519PrivateKey.generate()
            with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as f:
                f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                          serialization.NoEncryption()))
    if (not path.is_absolute() or path.is_symlink() or not path.is_file() or path.resolve().is_relative_to(ROOT)
            or (os.name == 'posix' and path.stat().st_mode & 0o077)):
        raise ValueError('Use a private signing key outside the checkout (mode 0600)')
    key = serialization.load_pem_private_key(path.read_bytes(), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError('Expected an Ed25519 private key')
    official = assets.public_key(ROOT)
    if (public(key) == official) != release:
        raise ValueError('Signing key does not match the requested channel')
    return key


def read_version(root):
    package = json.loads((root / 'package.json').read_bytes())
    lock = json.loads((root / 'package-lock.json').read_bytes())
    current = package['version']
    if (not versions.valid(current) or str(versions.parse(current)) != current
            or current != lock['version'] or current != lock['packages']['']['version']):
        raise ValueError('Inconsistent desktop versions')
    return current


def bump(root, old, version):
    if read_version(root) != old:
        raise ValueError('Desktop version changed during the build')
    files = {}
    for name, count in [('package.json', 1), ('package-lock.json', 2)]:
        p = root / name
        data = p.read_text()
        token = f'"version": "{old}"'
        if data.count(token) < count:
            raise ValueError('Cannot locate version in ' + name)
        files[p] = data.replace(token, f'"version": "{version}"', count).encode()
    for p, data in files.items():
        replace(p, data)
    if read_version(root) != version:
        raise ValueError('Could not synchronize desktop versions')


def core(build, out, key, version, runtime, runtime_version, digest):
    subprocess.run(['node', 'scripts/core.cjs', str(out / 'core.asar'), version], cwd=build, check=True, env=build_env())
    data = (out / 'core.asar').read_bytes()
    if not 0 < len(data) <= 8 << 20:
        raise ValueError('Core must be at most 8 MiB')
    m = dict(schema=1, version=version, runtime=runtime, runtimeHash=digest, runtimeVersion=runtime_version,
             sha256=hashlib.sha256(data).hexdigest(), bytes=len(data), keyId=hashlib.sha256(public(key)).hexdigest())
    raw = json_bytes(m)
    signature = key.sign(raw)
    key.public_key().verify(signature, raw)
    (out / 'manifest.json').write_bytes(raw)
    (out / 'manifest.sig').write_bytes(base64.b64encode(signature) + b'\n')
    return m


def sign_index(folder, key, factory, files, *, development):
    if hashlib.sha256(public(key)).hexdigest() != factory['keyId']:
        raise ValueError('Installer signer must match the signed factory core')
    manifest = assets.installer_manifest(factory, files, development=development)
    raw = json_bytes(manifest)
    pair = {'installers.json': raw, 'installers.sig': base64.b64encode(key.sign(raw)) + b'\n'}
    assets.verify_installers(pair, factory, public(key), development=development)
    previous = {}
    try:
        for name, content in pair.items():
            path = folder / name
            prior = path.read_bytes() if path.exists() else None
            replace(path, content)
            previous[path] = prior
    except BaseException:
        for path, prior in previous.items():
            if prior is None:
                path.unlink(missing_ok=True)
            else:
                replace(path, prior)
        raise
    return manifest


def sign_release_installers(output, version, runtime, accepted):
    # Separate local signer: no npm, native build or Mac worker sees the secret.
    # Only the exact 11 already accepted files in the isolated workspace qualify.
    folder = ROOT / 'accepted'
    names = assets.installer_names(version)
    assets.exact(folder, ASSETS + names)
    factory = assets.local_core(folder, version, assets.public_key(ROOT), runtime, runtime_hash(ROOT))
    if factory['runtimeVersion'] != version:
        raise ValueError('Cannot sign installers for a core-only release')
    actual = {name: assets.metadata(folder / name) for name in ASSETS}
    actual.update({name: assets.installer_metadata(folder / name) for name in names})
    if hashlib.sha256(json_bytes(actual)).hexdigest() != accepted:
        raise ValueError('Installer inputs differ from accepted core and package evidence')
    files = {suffix: actual[f'OBd-{version}-{suffix}'] for suffix in assets.PLATFORM}
    return sign_index(output, signing_key(True), factory, files, development=False)


def dev_installer(root, version, suffix):
    # Never enumerate dist, accept an arbitrary path or follow a symlink out of it.
    path = root / 'dist' / assets.PLATFORM[suffix] / f'OBd-{version}-{suffix}'
    if any(p.is_symlink() for p in (path, path.parent, root / 'dist')):
        raise ValueError('Symlinked development installer path')
    return path


def read_pointer(path):
    assets.regular(path, 1024)
    value = assets.strict_object(path.read_bytes())
    sha = value.get('sha256')
    if set(value) != {'sha256'} or not isinstance(sha, str) or not assets.SHA256.fullmatch(sha):
        raise ValueError('Invalid development pointer: ' + path.name)
    return sha


def check_public(directory, pub):
    if directory.is_symlink():
        raise ValueError('Symlinked development pointer directory')
    path = directory / 'development.pub'
    assets.regular(path, 128)
    if assets.decode(path.read_bytes(), 32) != pub:
        raise ValueError('Development key mismatch')


def development_core(output, sha, pub):
    if not isinstance(sha, str) or not assets.SHA256.fullmatch(sha):
        raise ValueError('Invalid development build id')
    folder = output / sha
    if folder.is_symlink():
        raise ValueError('Symlinked development build')
    for name in ASSETS:
        assets.regular(folder / name, assets.LIMITS[name])
    data = {name: (folder / name).read_bytes() for name in ASSETS}
    version = assets.strict_object(data['manifest.json']).get('version')
    m = assets.verify_core(data, version, pub, development=True)
    if m['sha256'] != sha:
        raise ValueError('Development core does not match its build id')
    return m


def development_pointer(output, directory, pub):
    check_public(directory, pub)
    m = development_core(output, read_pointer(directory / 'current.json'), pub)
    if directory != output and directory.name != 'candidate-' + m['version']:
        raise ValueError('Candidate version mismatch')
    return m


def runtime_pointer(output, factory):
    folder = output / 'runtime'
    pointer = folder / (factory['runtimeHash'] + '.json')
    if folder.is_symlink() or pointer.is_symlink():
        raise ValueError('Symlinked runtime pointer')
    folder.mkdir(exist_ok=True)
    replace(pointer, json_bytes({'sha256': factory['sha256']}))


def candidate_core(output, version, pub):
    if not versions.is_dev(version) or str(versions.parse(version)) != version:
        raise ValueError('Expected an exact development candidate version')
    return development_pointer(output, output / ('candidate-' + version), pub)


def staged_core(output, pub):
    state = output / '.desktop-build.json'
    if not state.exists():
        return None
    assets.regular(state, 8 << 20)
    value = assets.strict_object(state.read_bytes())
    if not value.get('sha256'):
        return None
    m = candidate_core(output, value.get('version'), pub)
    if m['sha256'] != value['sha256']:
        raise ValueError('Staged development pointer changed')
    return m


def factory_source(output, m):
    # A staged ASAR can reference a staged factory or a previously active one.
    candidate = output / ('candidate-' + m['runtimeVersion'])
    if candidate.is_symlink() or output.is_symlink():
        raise ValueError('Symlinked development factory')
    return candidate if candidate.exists() else output


def referenced_factory(output, m, pub):
    # Resolve exactly the same signed factory for inventory and acceptance.
    base = m['runtimeVersion']
    directory = factory_source(output, m)
    pointers = directory / 'runtime'
    if pointers.is_symlink():
        raise ValueError('Symlinked development runtime pointer')
    sha = read_pointer(pointers / (m['runtimeHash'] + '.json'))
    if directory == output:
        check_public(directory, pub)
        factory = development_core(output, sha, pub)
    else:
        factory = candidate_core(output, base, pub)
    if (factory['sha256'] != sha or factory['version'] != base
            or any(factory[k] != m[k] for k in ('runtimeVersion', 'runtime', 'runtimeHash', 'keyId'))):
        raise ValueError('Development runtime pointer or factory mismatch')
    return factory


def checked_factory(output, m, expected, pub):
    factory = referenced_factory(output, m, pub)
    if factory['sha256'] != expected:
        raise ValueError('Development runtime differs from the reviewed factory')
    base = factory['version']
    files = assets.local_installers(output / expected, factory, pub, development=True)
    for suffix, item in files.items():
        if assets.installer_metadata(dev_installer(output.parent, base, suffix)) != item:
            raise ValueError('Development installer differs from its signed index: ' + suffix)
    return factory, sorted(files)


def accept_development(m, *, switch_web=None):
    """Resolve the signed installer set, never an arbitrary package in dist."""
    output = ROOT / 'client/bin'
    pub = public(signing_key(False, create=False))
    active = development_pointer(output, output, pub) if (output / 'current.json').exists() else None
    base = m['runtimeVersion']
    factory_sha = None
    source = factory_source(output, m)
    runtime = Path('runtime') / (m['runtimeHash'] + '.json')
    pointer = source / runtime
    if pointer.exists() or pointer.is_symlink():
        expected = read_pointer(pointer)
        live = output / runtime
        # Previously accepted packages need not remain on disk to deliver a core update.
        if not (active and active['runtimeVersion'] == base and active['runtimeHash'] == m['runtimeHash']
                and live.is_file() and read_pointer(live) == expected):
            factory_sha = expected
    elif base != m['version'] and not (active and active['runtimeVersion'] == base and active['runtimeHash'] == m['runtimeHash']):
        raise ValueError('Missing signed installer baseline for ' + base)
    if active == m and factory_sha is None:
        if switch_web:
            switch_web(None)
        return False
    activate(m['version'], m['sha256'], factory_sha, switch_web=switch_web)
    return True


def activate(version, sha, factory_sha, *, switch_web=None):
    """Promote reviewed content IDs under the build lock. Never build, sign or bump."""
    root = ROOT / 'client'
    output = root / 'bin'
    pub = public(signing_key(False, create=False))
    m = candidate_core(output, version, pub)
    if (m['sha256'] != sha or versions.newer(version, read_version(root))
            or m['runtime'] != int((root / 'RUNTIME_VERSION').read_text()) or m['runtimeHash'] != runtime_hash(ROOT)):
        raise ValueError('Candidate differs from the reviewed core, version or runtime')
    current, key = output / 'current.json', output / 'development.pub'
    if current.is_symlink() or key.is_symlink():
        raise ValueError('Symlinked active development channel')
    if current.exists():
        prior = development_pointer(output, output, pub)
        if prior['sha256'] != sha and not versions.newer(version, prior['version']):
            raise ValueError('Cannot downgrade or replace an active development version')
    elif key.exists():
        check_public(output, pub)
    files = []
    updates = {}
    if factory_sha is None and m['runtimeVersion'] == version and any((output / sha / name).exists() for name in assets.INDEX):
        # A factory is its own installer source even without a runtime pointer.
        raise ValueError('Activating a factory with installers requires --factory-sha256')
    if factory_sha is not None:
        factory, files = checked_factory(output, m, factory_sha, pub)
        pointers = output / 'runtime'
        pointer = pointers / (m['runtimeHash'] + '.json')
        if pointers.is_symlink() or pointer.is_symlink():
            raise ValueError('Symlinked active runtime pointer')
        pointers.mkdir(exist_ok=True)
        updates[pointer] = json_bytes({'sha256': factory['sha256']})
    if not key.exists():
        updates[key] = base64.b64encode(pub) + b'\n'
    # The server reads current.json first. Write it last, while the Web writer
    # still holds its lock and can restore the previous files.
    updates[current] = json_bytes({'sha256': sha})
    previous = {}

    def commit():
        for path, data in updates.items():
            if path.exists():
                assets.regular(path, 1024)
            prior = path.read_bytes() if path.exists() else None
            replace(path, data)
            previous[path] = prior

    try:
        if switch_web:
            switch_web(commit)
        else:
            commit()
    except BaseException:
        for path, data in previous.items():
            if data is None:
                path.unlink(missing_ok=True)
            else:
                replace(path, data)
        raise
    return {'version': version, 'sha256': sha, 'runtimeVersion': m['runtimeVersion'],
            'factorySha256': factory_sha, 'installers': files}


def active_factory(output, active, pub):
    if active['runtimeVersion'] == active['version']:
        return active
    pointers = output / 'runtime'
    if pointers.is_symlink():
        raise ValueError('Symlinked runtime pointer')
    sha = read_pointer(pointers / (active['runtimeHash'] + '.json'))
    factory = development_core(output, sha, pub)
    if (factory['version'] != active['runtimeVersion'] or
            any(factory[k] != active[k] for k in ('runtimeVersion', 'runtime', 'runtimeHash', 'keyId'))):
        raise ValueError('Active development factory mismatch')
    return factory


def installer_inventory(output, active, pub):
    factory = referenced_factory(output, active, pub)
    folder = output / factory['sha256']
    if not any((folder / name).exists() for name in assets.INDEX):
        return []
    files = assets.local_installers(folder, factory, pub, development=True)
    available = []
    for suffix, info in files.items():
        try:
            path = dev_installer(output.parent, factory['version'], suffix)
            if assets.installer_metadata(path) == info:
                available.append(suffix)
        except (OSError, ValueError, assets.ReleaseError):
            continue  # A missing or corrupt platform does not invalidate the other files.
    return sorted(available)


def sign_development(version, approvals):
    """Add explicitly reviewed packages to the current development factory, without building or bumping."""
    root = ROOT / 'client'
    output = root / 'bin'
    if (root.is_symlink() or output.is_symlink() or not approvals or not versions.is_dev(version)
            or not versions.is_dev(read_version(root))):
        raise ValueError('Specify the active development factory and reviewed installers')
    expected = {}
    for review in approvals:
        suffix, _, digest = review.partition('=')
        if suffix not in assets.PLATFORM or suffix in expected or not assets.SHA256.fullmatch(digest):
            raise ValueError('Expected a unique --installer SUFFIX=SHA256 for each reviewed file')
        expected[suffix] = digest
    assets.regular(output / 'development.pub', 128)
    pub = assets.decode((output / 'development.pub').read_bytes(), 32)
    active = development_pointer(output, output, pub)
    if (active['runtimeVersion'] != version or versions.newer(active['version'], read_version(root))
            or active['runtime'] != int((root / 'RUNTIME_VERSION').read_text())
            or active['runtimeHash'] != runtime_hash(ROOT) or pub == assets.public_key(ROOT)):
        raise ValueError('Expected the active signed factory version and compatible runtime')
    factory = active_factory(output, active, pub)
    folder = output / factory['sha256']
    # Reuse only previously signed entries, and recheck their actual bytes too.
    previous = {}
    if any((folder / name).exists() or (folder / name).is_symlink() for name in assets.INDEX):
        previous = assets.local_installers(folder, factory, pub, development=True)
        for suffix, info in previous.items():
            if expected.setdefault(suffix, info['sha256']) != info['sha256']:
                raise ValueError('Cannot replace an already signed development package')
    files = {}
    for suffix, digest in expected.items():
        info = assets.installer_metadata(dev_installer(root, version, suffix))
        if info['sha256'] != digest or suffix in previous and previous[suffix] != info:
            raise ValueError('Installer differs from reviewed SHA256: ' + suffix)
        files[suffix] = info
    if development_pointer(output, output, pub) != active or active_factory(output, active, pub) != factory:
        raise ValueError('Active factory changed during approval')
    result = sign_index(folder, signing_key(False, create=False), factory, files, development=True)
    if active == factory:
        runtime_pointer(output, factory)
    return result


def pack_development(root, folder, factory, targets, pub):
    version = factory['version']
    previous = {}
    for target in dict.fromkeys(targets):
        for suffix in assets.INSTALLERS[target]:
            path = dev_installer(root, version, suffix)
            if path.exists():
                stat = path.stat()
                previous[suffix] = stat.st_ino, stat.st_ctime_ns, stat.st_mtime_ns
            else:
                previous[suffix] = None
        subprocess.run(['node', 'scripts/pack.cjs', *TARGETS[target]], cwd=root, check=True,
                       env={**build_env(), 'OBD_CORE_DIR': str(folder), 'OBD_DEV_PUBLIC_KEY': pub.decode().strip()})
    files = {}
    for suffix, prior in previous.items():
        path = dev_installer(root, version, suffix)
        stat = path.stat()
        if prior == (stat.st_ino, stat.st_ctime_ns, stat.st_mtime_ns):
            raise ValueError('Packager did not produce a fresh ' + suffix)
        files[suffix] = assets.installer_metadata(path)
    return files


def build(args, *, stage=False, baseline=None):
    root = ROOT / 'client'
    old = read_version(root)
    if args.release:
        if not args.output or args.target or args.runtime or not versions.publishable(old):
            raise ValueError('Release builds need a frozen public version, --output and no local installer flags')
        output = args.output.resolve()
        if output.exists() and any(output.iterdir()):
            raise ValueError('Release output must be empty')
        version = old
    else:
        if not versions.is_dev(old) or args.output or args.runtime_version:
            raise ValueError('Local builds require a development version; output and runtime-version are release-only')
        version = versions.bump_dev(old)
        output = root / 'bin'
    runtime = int((root / 'RUNTIME_VERSION').read_text())
    if not 1 <= runtime <= 2**31 - 1:
        raise ValueError('Invalid desktop runtime generation')
    output.mkdir(parents=True, exist_ok=True)
    if getattr(args, 'accepted_installers', None) is not None:
        if not args.release or args.runtime_version is not None:
            raise ValueError('Only the release installer stage accepts a frozen package fingerprint')
        return sign_release_installers(output, version, runtime, args.accepted_installers)
    runtime_version = version if args.runtime_version is None else args.runtime_version
    if len(version) > 64 or len(runtime_version) > 64:
        raise ValueError('Desktop versions must fit the 64-character runtime limit')
    if args.release and (not versions.offered(runtime_version, versions.parse(version).stage != 'release')
                         or str(versions.parse(runtime_version)) != runtime_version or versions.newer(runtime_version, version)):
        raise ValueError('Invalid runtime release')
    digest = runtime_hash(ROOT)
    key = None if args.release else signing_key(False)
    if not args.release and not args.runtime:
        pub = public(key)
        prior = None
        if stage and baseline:
            prior = development_core(output, baseline, pub)
        elif (output / 'current.json').exists() or (output / 'current.json').is_symlink():
            prior = development_pointer(output, output, pub)
        if not prior or (prior['runtime'], prior['runtimeHash']) != (runtime, digest):
            candidate = staged_core(output, pub)
            if candidate and (candidate['runtime'], candidate['runtimeHash']) == (runtime, digest):
                raise ValueError(f"已有兼容候选 {candidate['version']}（出厂版 {candidate['runtimeVersion']}），"
                                 '请验收后用 --activate 明确启用，或用 build_desktop.py 继续隔离构建')
            if prior:
                raise ValueError('基础环境已变化，请核对 build_desktop.py --plan，再用 --runtime 构建过渡安装包')
        if prior:
            if not versions.newer(version, prior['version']):
                raise ValueError('Development build must be newer than the selected core')
            runtime_version = prior['runtimeVersion']
    subprocess.run(['node', 'test/core.cjs'], cwd=root, check=True, env=build_env())
    if args.release:
        key = signing_key(True)
    with tempfile.TemporaryDirectory(dir=output, prefix='.core-') as tmp:
        folder = Path(tmp)
        m = core(root, folder, key, version, runtime, runtime_version, digest)
        if args.release:
            for name in ASSETS:
                os.replace(folder / name, output / name)
        else:
            pub = base64.b64encode(public(key)) + b'\n'
            if args.runtime:
                targets = args.target or host_targets()
                before = materials(ROOT)
                files = pack_development(root, folder, m, targets, pub)
                after = materials(ROOT)
                if any(before[target] != after[target] for target in targets):
                    raise ValueError('Installer inputs changed during packaging')
            if runtime_hash(ROOT) != digest:
                raise ValueError('Runtime inputs changed during the build')
            if args.runtime:
                if assets.local_core(folder, version, public(key), runtime, digest, development=True) != m:
                    raise ValueError('Development factory changed during packaging')
                sign_index(folder, key, m, files, development=True)
            dest = output / m['sha256']
            if dest.exists():
                names = ASSETS + (assets.INDEX if args.runtime else ())
                assets.exact(dest, names)
                if any((dest / f).is_symlink() or (dest / f).read_bytes() != (folder / f).read_bytes() for f in names):
                    raise ValueError('Existing signed build conflicts with this build')
            else:
                os.replace(folder, dest)
                dest.chmod(0o755)
            pointer = output / f'candidate-{version}'
            pointer.mkdir(exist_ok=False)
            bump(root, old, version)
            replace(pointer / 'development.pub', pub)
            if args.runtime:
                runtime_pointer(pointer, m)
            replace(pointer / 'current.json', json_bytes({'sha256': m['sha256']}))
            if not stage:
                accept_development(m)
    return m


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--release', action='store_true')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--runtime-version')
    parser.add_argument('--runtime', action='store_true', help='Also build installers on this host')
    parser.add_argument('--stage-only', action='store_true', help='只试构建，不更新本机开发通道')
    parser.add_argument('--target', choices=TARGETS, action='append')
    parser.add_argument('--activate', metavar='VERSION', help='Activate a reviewed staged development core; no rebuild or bump')
    parser.add_argument('--sha256', help='Reviewed candidate core SHA256 for --activate')
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument('--factory-sha256', help='Reviewed factory SHA256; also verify and activate its signed installer index')
    scope.add_argument('--core-only', action='store_true', help='Activate the reviewed core without changing the installer pointer')
    parser.add_argument('--accepted-installers', help=argparse.SUPPRESS)
    parser.add_argument('--sign-installers', metavar='VERSION', help='Add reviewed packages to the current dev runtime; no rebuild or bump')
    parser.add_argument('--installer', action='append', metavar='SUFFIX=SHA256', help='One reviewed file; repeat for each added package')
    args = parser.parse_args()
    if args.stage_only and (args.release or args.activate or args.sign_installers):
        parser.error('--stage-only is only for development builds')
    if args.activate is not None or args.sha256 is not None or args.factory_sha256 is not None or args.core_only:
        if (not args.activate or not args.sha256 or not (args.factory_sha256 or args.core_only) or args.release
                or args.output or args.runtime or args.target or args.runtime_version is not None
                or args.accepted_installers is not None or args.sign_installers is not None or args.installer):
            parser.error('Use --activate VERSION --sha256 SHA256 with --factory-sha256 SHA256 or --core-only, without build flags')
    if args.sign_installers is not None or args.installer:
        if (not args.sign_installers or not args.installer or args.release or args.runtime or args.target
                or args.output or args.runtime_version is not None or args.accepted_installers is not None):
            parser.error('Use --sign-installers VERSION with one or more --installer SUFFIX=SHA256, without build flags')
    if args.accepted_installers is not None and not args.release:
        parser.error('The accepted installer stage is release-only')
    if args.target and not args.runtime:
        parser.error('--target only applies to --runtime; one core serves all platforms')
    if args.release:
        print(json.dumps(build(args)))
        return
    directory = ROOT / 'client/bin'
    if directory.is_symlink() or directory.parent.is_symlink():
        raise ValueError('Symlinked client output directory')
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / '.lock').open('a') as lock:
        if os.name == 'posix':
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.activate:
            result = activate(args.activate, args.sha256, args.factory_sha256)
        elif args.sign_installers:
            result = sign_development(args.sign_installers, args.installer)
        else:
            if args.output or args.runtime_version is not None:
                parser.error('Output and runtime-version are release-only')
            if __package__:
                from . import build_desktop
            else:
                import build_desktop
            build_desktop.build(directory, client_only=True, stage_only=args.stage_only,
                                runtime=args.runtime, targets=args.target)
            return
        print(json.dumps(result))


if __name__ == '__main__':
    main()
