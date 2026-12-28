#!/usr/bin/env python3
"""Standalone OBd Mac installer adapter. Install a reviewed copy outside the checkout at both ends."""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time


NAME = 'OpenBear Desktop'
BUNDLE_ID = 'de.openbear.desktop'
POLICY = {'schema': 2, 'signingType': 'adhoc'}
NODE = 'openbear-node-darwin-arm64'
CORE = ('core.asar', 'manifest.json', 'manifest.sig')


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for data in iter(lambda: stream.read(1 << 20), b''):
            h.update(data)
    return h.hexdigest()


def worker_env():
    # No Apple credentials, signing identities, injected Node options or publisher credentials.
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'LANG', 'TMPDIR') if k in os.environ}
    return {**env, 'CSC_IDENTITY_AUTO_DISCOVERY': 'false', 'NPM_CONFIG_USERCONFIG': os.devnull}


def run(*args, cwd=None, payload=None, env=None, timeout=300):
    return subprocess.run(args, cwd=cwd, env=env or worker_env(), timeout=timeout, check=True, input=payload,
                          stdout=subprocess.PIPE, stderr=sys.stderr).stdout


def config():
    file = Path(__file__).resolve().with_suffix('.json')
    require(file.is_file() and not file.is_symlink() and not file.stat().st_mode & 0o077, 'Protect the adapter configuration (0600)')
    return json.loads(file.read_bytes())


def pack(source, names, stream):
    with tarfile.open(fileobj=stream, mode='w|') as archive:
        for name in names:
            path = source / name
            require(path.is_file() and not path.is_symlink(), 'Invalid adapter file')
            archive.add(path, arcname=name, recursive=False)


def unpack(stream, directory, expected=None):
    remaining = 512 << 20 if expected else 128 << 20
    seen = set()
    with tarfile.open(fileobj=stream, mode='r|') as archive:
        for item in archive:
            path = PurePosixPath(item.name)
            require(item.isfile() and not item.issparse() and not path.is_absolute() and '..' not in path.parts
                    and str(path) == item.name and '\\' not in item.name and item.name not in seen and len(seen) < 512
                    and 0 <= item.size <= remaining, 'Invalid adapter archive entry')
            if expected:
                require(item.name in expected, 'Unexpected adapter result')
            dest = directory / item.name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open('xb') as out:
                shutil.copyfileobj(archive.extractfile(item), out)
            # Do not trust tar modes. Only the pinned node has to run from Resources during pairing.
            if expected is None and item.name == 'node/bin/' + NODE:
                dest.chmod(0o755)
            seen.add(item.name)
            remaining -= item.size
    if expected:
        require(seen == expected, 'Incomplete adapter result')
    return seen


def check_runtime(root):
    # This is a standalone script. Match the controller/node int32 wire contract.
    runtime = json.loads((root / 'core/manifest.json').read_bytes()).get('runtime')
    require(type(runtime) is int and 1 <= runtime <= 2**31 - 1
            and runtime == int((root / 'client/RUNTIME_VERSION').read_text()), 'Invalid OBd runtime generation')


def forward(source, output):
    check_runtime(source)
    cfg = config()
    host, worker, ssh = cfg['host'], cfg['worker'], Path(cfg['sshConfig'])
    require(re.fullmatch(r'[A-Za-z0-9][\w.-]*', host) and re.fullmatch(r'/[a-zA-Z0-9._/-]+', worker)
            and ssh.is_absolute() and ssh.is_file() and not ssh.stat().st_mode & 0o022, 'Invalid Mac build host configuration')
    request = json.loads((source / 'request.json').read_bytes())
    expected = {f"OBd-{request['version']}-mac-arm64.dmg", 'receipt.json', 'receipt.sig'}
    with tempfile.TemporaryFile() as src, tempfile.TemporaryFile() as result:
        pack(source, [*request['files'], 'request.json'], src)
        src.seek(0)
        subprocess.run(['/usr/bin/ssh', '-T', '-F', ssh, '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
                        '-oForwardAgent=no', '-oClearAllForwardings=yes', host, worker, '--worker'],
                       stdin=src, stdout=result, check=True, timeout=1800)
        result.seek(0)
        unpack(result, output, expected)


def signature_details(path):
    # codesign writes the display fields to stderr. Do not echo unexpected identities to logs.
    return subprocess.run(['/usr/bin/codesign', '--display', '--verbose=4', path], timeout=60,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env={**worker_env(), 'LC_ALL': 'C'})


def verify_adhoc(path, *, main=False):
    result = signature_details(path)
    lines = result.stdout.splitlines()

    def values(field):
        return [line[len(field):] for line in lines if line.startswith(field)]

    require(result.returncode == 0 and values(b'Signature=') == [b'adhoc']
            and values(b'TeamIdentifier=') == [b'not set'] and not values(b'Authority='),
            'Expected ad-hoc code with no signing identity or team')
    if main:
        require(values(b'Identifier=') == [BUNDLE_ID.encode()]
                and any(re.search(rb'flags=0x[0-9a-f]+\([^)]*\bruntime\b', line) for line in lines),
                'Unexpected signing identifier or missing hardened runtime')


def verify_app(bundle, root, version):
    require(bundle.is_dir() and not bundle.is_symlink(), 'Missing application bundle')
    run('/usr/bin/codesign', '--verify', '--deep', '--strict', bundle)
    verify_adhoc(bundle, main=True)
    contents = bundle / 'Contents'
    for nested in (contents / 'Frameworks').rglob('*'):
        if nested.suffix in {'.app', '.framework', '.dylib'} and not nested.is_symlink():
            verify_adhoc(nested)
    info = plistlib.loads((contents / 'Info.plist').read_bytes())
    expected = {'CFBundleIdentifier': BUNDLE_ID, 'CFBundleShortVersionString': version, 'CFBundleVersion': version,
                'CFBundleExecutable': NAME, 'CFBundleDisplayName': NAME, 'CFBundleName': NAME}
    require(all(info.get(k) == v for k, v in expected.items()) and 'ElectronTeamID' not in info
            and not (contents / 'embedded.provisionprofile').exists(), 'Unexpected bundle identity or version')
    exe = contents / 'MacOS' / NAME
    require(not exe.is_symlink() and run('/usr/bin/lipo', '-archs', exe).strip() == b'arm64',
            'Expected an arm64 application')
    resources = contents / 'Resources'
    for name in CORE:
        require(digest(resources / 'factory' / name) == digest(root / 'core' / name), 'Factory core changed')
    node = resources / 'node/openbear-node'
    require(not node.is_symlink() and node.is_file() and node.stat().st_mode & 0o111 == 0o111
            and digest(node) == digest(root / 'node/bin' / NODE), 'Bundled node changed or is not executable')
    require(digest(resources / 'pair/install.sh') == digest(root / 'client/pair/install.sh'), 'Bundled pairing script changed')
    for file in (root / 'client/extension').iterdir():
        if file.is_file() and file.suffix != '.md':
            require(digest(resources / 'extension' / file.name) == digest(file), 'Bundled extension changed')
    run('node', '-e', '''
const fs=require('node:fs'), asar=require('@electron/asar'), assert=require('node:assert/strict');
const [source,version]=process.argv.slice(1);
const read=file=>asar.extractFile(source+'/app.asar',file);
const pkg=JSON.parse(read('package.json')),trust=JSON.parse(read('.generated/trust.json'));
const core=JSON.parse(fs.readFileSync(source+'/factory/manifest.json','utf8'));
assert.equal(pkg.main,'runtime/launch.cjs');assert.equal(pkg.version,version);assert.equal(core.version,version);
const keys=[fs.readFileSync('../app/update/client_key.py','utf8').match(/RELEASE_KEY\\s*=\\s*['"]([^'"]+)['"]/)[1]];
if(version.includes('-dev.'))keys.push(fs.readFileSync('bin/development.pub','utf8').trim());
assert.deepEqual(trust,{keys,runtime:Number(fs.readFileSync('RUNTIME_VERSION','utf8')),
  runtimeHash:require('./scripts/runtime.cjs').runtimeHash(),factory:core.sha256});
const checked=require('./runtime/verify.cjs').inspect(source+'/factory',trust);
const factory=JSON.parse(asar.extractFile(checked.filename,'package.json'));
assert.equal(factory.version,version);assert.equal(factory.main,'src/main.cjs');
for(const f of fs.readdirSync('runtime').filter(v=>v.endsWith('.cjs')))assert.deepEqual(read('runtime/'+f),fs.readFileSync('runtime/'+f));
''', resources, version, cwd=root / 'client')


def smoke(bundle, work):
    profile = work / 'profile'
    profile.mkdir(mode=0o700)
    factory = (bundle / 'Contents/Resources/factory/core.asar').resolve()
    process = subprocess.Popen([bundle / 'Contents/MacOS' / NAME, '--user-data-dir=' + str(profile), '--use-mock-keychain'],
                               cwd=work, env=worker_env(), stdout=sys.stderr, stderr=sys.stderr)
    try:
        end = time.monotonic() + 25
        while time.monotonic() < end and process.poll() is None:
            files = run('/usr/sbin/lsof', '-Fn', '-p', str(process.pid), timeout=8)
            if ((profile / 'Local State').is_file() and (profile / 'cores').is_dir()
                    and any(Path(os.fsdecode(line[1:])).resolve() == factory for line in files.splitlines()
                            if line.startswith(b'n/') and line.endswith(b'/Resources/factory/core.asar'))):
                require(process.poll() is None, 'Application exited during startup')
                return json.loads(factory.with_name('manifest.json').read_bytes())['version']
            time.sleep(0.4)
        raise ValueError('Did not observe the factory core in the launched application')
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)


def inspect_image(dmg, root, version):
    check_runtime(root)
    run('hdiutil', 'verify', dmg)
    # Only the application is signed; the DMG must not carry an unrelated certificate.
    container = signature_details(dmg)
    require(container.returncode == 1 and b'code object is not signed at all' in container.stdout,
            'Expected an unsigned DMG container')
    with tempfile.TemporaryDirectory(prefix='obd-check-') as temp:
        work = Path(temp)
        mount = work / 'image'
        mount.mkdir()
        run('hdiutil', 'attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, dmg)
        try:
            app = mount / (NAME + '.app')
            verify_app(app, root, version)
            observed = smoke(app, work)
            require(observed == version, 'Unexpected version during launch')
            return observed
        finally:
            run('hdiutil', 'detach', mount)


def check_request(request, root, seen):
    files = request['files']
    require(set(request) == {*POLICY, 'version', 'target', 'nodeVersion', 'publicCommit', 'sourceFingerprint', 'files'}
            and type(request['schema']) is int and all(request[k] == v for k, v in POLICY.items())
            and request['target'] == 'darwin-arm64' and seen == set(files) | {'request.json'}
            and all(digest(root / f) == h for f, h in files.items()), 'Mac input does not match request')
    require(re.fullmatch(r'\d+\.\d+\.\d+(?:-(?:rc|beta)\.[1-9]\d*)?', request['version']), 'Invalid version')
    check_runtime(root)
    manifest = json.loads((root / 'node/bin/manifest.json').read_bytes())
    binary = root / 'node/bin' / NODE
    require(re.fullmatch(r'\d+\.\d+\.\d+', request['nodeVersion']) and request['nodeVersion'] == manifest['version']
            and {'desktop.user', 'client.core'} <= set(manifest['features'])
            and manifest['binaries'][NODE] == {'sha256': digest(binary), 'bytes': binary.stat().st_size},
            'Expected the pinned, pairing-capable stable node')


def worker():
    cfg = config()
    require(set(cfg) == {'receiptKey', 'releasePublicKey'}, 'Only the receipt key and public core key are allowed')
    require(sys.platform == 'darwin' and platform.machine() == 'arm64', 'An Apple Silicon Mac is required')
    receipt_key = Path(cfg['receiptKey'])
    require(receipt_key.is_absolute() and receipt_key.is_file() and not receipt_key.is_symlink()
            and not receipt_key.stat().st_mode & 0o077, 'Protect the independent receipt key (0600)')
    with tempfile.TemporaryDirectory(prefix='obd-native-') as temp:
        root = Path(temp)
        seen = unpack(sys.stdin.buffer, root)
        raw = (root / 'request.json').read_bytes()
        request = json.loads(raw)
        check_request(request, root, seen)
        files, version = request['files'], request['version']
        pinned = base64.b64decode(cfg['releasePublicKey'], validate=True)
        require(len(pinned) == 32, 'Invalid release public key')
        run('node', '-e', '''
const fs=require('node:fs'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const [key,version]=process.argv.slice(1),raw=fs.readFileSync('core/manifest.json'),meta=JSON.parse(raw);
const pub=crypto.createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:Buffer.from(key,'base64').toString('base64url')}});
assert(crypto.verify(null,raw,pub,Buffer.from(fs.readFileSync('core/manifest.sig','utf8'),'base64')));
assert.equal(meta.version,version);assert.equal(meta.runtimeVersion,version);
assert.equal(meta.sha256,crypto.createHash('sha256').update(fs.readFileSync('core/core.asar')).digest('hex'));
assert.equal(key,fs.readFileSync('app/update/client_key.py','utf8').match(/RELEASE_KEY\\s*=\\s*['"]([^'"]+)['"]/)[1]);
''', cfg['releasePublicKey'], version, cwd=root)
        client = root / 'client'
        env = {**worker_env(), 'OBD_CORE_DIR': str(root / 'core')}
        run('npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', cwd=client, env=env)
        run('node', 'scripts/pack.cjs', 'darwin', 'arm64', cwd=client, env=env, timeout=900)
        name = f'OBd-{version}-mac-arm64.dmg'
        dmg = client / 'dist/darwin-arm64' / name
        require(dmg.is_file() and not dmg.is_symlink() and all(digest(root / f) == h for f, h in files.items()),
                'Missing DMG or changed build input')
        before = digest(dmg)
        observed = inspect_image(dmg, root, version)
        require(observed == version and digest(dmg) == before, 'Missing launch evidence or changed DMG')
        receipt = dict(**POLICY, requestSha256=hashlib.sha256(raw).hexdigest(), target='darwin-arm64', name=name,
                       bytes=dmg.stat().st_size, sha256=before, codesignVerified=True, notarized=False,
                       payloadVerified=True, smokeVersion=observed)
        record = (json.dumps(receipt, sort_keys=True) + '\n').encode()
        (dmg.parent / 'receipt.json').write_bytes(record)
        signature = run('node', '-e', '''
const fs=require('node:fs'),crypto=require('node:crypto');
const key=crypto.createPrivateKey(fs.readFileSync(process.argv[1]));
if(key.asymmetricKeyType!=='ed25519')throw Error('Expected an Ed25519 receipt key');
const x=crypto.createPublicKey(key).export({format:'jwk'}).x;
if(x===Buffer.from(process.argv[2],'base64').toString('base64url'))throw Error('Expected an independent receipt key');
process.stdout.write(crypto.sign(null,fs.readFileSync(0),key).toString('base64'));
''', receipt_key, cfg['releasePublicKey'], payload=record)
        (dmg.parent / 'receipt.sig').write_bytes(signature)
        pack(dmg.parent, [name, 'receipt.json', 'receipt.sig'], sys.stdout.buffer)


if __name__ == '__main__':
    if sys.argv[1:] == ['--worker']:
        worker()
    elif len(sys.argv) == 5 and sys.argv[1] == '--inspect':
        inspect_image(Path(sys.argv[2]).resolve(), Path(sys.argv[3]).resolve(), sys.argv[4])
        print('Verified DMG, ad-hoc app, launcher, factory core, node and isolated startup (not notarized; no attestation)')
    elif len(sys.argv) == 3:
        forward(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
    else:
        raise SystemExit('Usage: client_mac_adapter.py INPUT OUTPUT | --worker | --inspect DMG INPUT VERSION')
