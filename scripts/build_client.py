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
    return subprocess.check_output(['node', 'scripts/runtime.cjs'], cwd=Path(root) / 'client', text=True, env=build_env()).strip()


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
        if create and not path.exists():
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
    for name, content in pair.items():
        replace(folder / name, content)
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


def runtime_pointer(output, factory):
    folder = output / 'runtime'
    pointer = folder / (factory['runtimeHash'] + '.json')
    if folder.is_symlink() or pointer.is_symlink():
        raise ValueError('Symlinked runtime pointer')
    folder.mkdir(exist_ok=True)
    replace(pointer, json_bytes({'sha256': factory['sha256']}))


def sign_development(version, approvals):
    """Add explicitly reviewed packages to the current development factory, without building or bumping."""
    root = ROOT / 'client'
    output = root / 'bin'
    if (root.is_symlink() or output.is_symlink() or not approvals or not versions.is_dev(version)
            or read_version(root) != version):
        raise ValueError('Specify the current development version and reviewed installers')
    expected = {}
    for review in approvals:
        suffix, _, digest = review.partition('=')
        if suffix not in assets.PLATFORM or suffix in expected or not assets.SHA256.fullmatch(digest):
            raise ValueError('Expected a unique --installer SUFFIX=SHA256 for each reviewed file')
        expected[suffix] = digest
    assets.regular(output / 'current.json', 1024)
    assets.regular(output / 'development.pub', 128)
    current = assets.strict_object((output / 'current.json').read_bytes())
    sha = current.get('sha256')
    if set(current) != {'sha256'} or not isinstance(sha, str) or not assets.SHA256.fullmatch(sha):
        raise ValueError('Invalid current development build id')
    folder = output / sha
    pub = assets.decode((output / 'development.pub').read_bytes(), 32)
    runtime = int((root / 'RUNTIME_VERSION').read_text())
    factory = assets.local_core(folder, version, pub, runtime, runtime_hash(ROOT), development=True)
    if factory['sha256'] != sha or pub == assets.public_key(ROOT):
        raise ValueError('Expected the current factory core and an independent development key')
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
    result = sign_index(folder, signing_key(False, create=False), factory, files, development=True)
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
    subprocess.run(['node', 'test/core.cjs'], cwd=root, check=True, env=build_env())
    digest = runtime_hash(ROOT)
    key = signing_key(args.release)
    runtime_version = args.runtime_version or version
    if args.release and (not versions.publishable(runtime_version) or versions.newer(runtime_version, version)):
        raise ValueError('Invalid runtime release')
    previous = None
    if not args.release and (baseline or (output / 'current.json').is_file()):
        previous = baseline or json.loads((output / 'current.json').read_bytes())['sha256']
        if len(previous) != 64 or set(previous) - set('0123456789abcdef'):
            raise ValueError('Invalid previous build id')
        prior = json.loads((output / previous / 'manifest.json').read_bytes())
        if not args.runtime:
            if prior['runtimeHash'] != digest or prior['keyId'] != hashlib.sha256(public(key)).hexdigest():
                raise ValueError('启动器、基础环境或开发签名已变化，请使用 --runtime 构建过渡安装包')
            runtime_version = prior['runtimeVersion']
    with tempfile.TemporaryDirectory(dir=output, prefix='.core-') as tmp:
        folder = Path(tmp)
        m = core(root, folder, key, version, runtime, runtime_version, digest)
        if args.release:
            for name in ASSETS:
                os.replace(folder / name, output / name)
        else:
            pub = base64.b64encode(public(key)) + b'\n'
            if args.runtime:
                targets = args.target or (['darwin-arm64'] if sys.platform == 'darwin' else
                                          ['windows-amd64'] if sys.platform == 'win32' else list(TARGETS)[:3])
                files = pack_development(root, folder, m, targets, pub)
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
            pointer = output
            if stage:
                pointer = output / f'candidate-{version}'
                pointer.mkdir(exist_ok=False)
            bump(root, old, version)
            replace(pointer / 'development.pub', pub)
            if args.runtime:
                runtime_pointer(pointer, m)
            replace(pointer / 'current.json', json_bytes({'sha256': m['sha256']}))
    return m


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--release', action='store_true')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--runtime-version')
    parser.add_argument('--runtime', action='store_true', help='Also build installers on this host')
    parser.add_argument('--target', choices=TARGETS, action='append')
    parser.add_argument('--accepted-installers', help=argparse.SUPPRESS)
    parser.add_argument('--sign-installers', metavar='VERSION', help='Add reviewed packages to the current dev runtime; no rebuild or bump')
    parser.add_argument('--installer', action='append', metavar='SUFFIX=SHA256', help='One reviewed file; repeat for each added package')
    args = parser.parse_args()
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
        result = sign_development(args.sign_installers, args.installer) if args.sign_installers else build(args)
        print(json.dumps(result))


if __name__ == '__main__':
    main()
