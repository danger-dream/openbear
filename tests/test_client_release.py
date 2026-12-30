"""OBd release policy, real ephemeral signatures and offline fakes only. No network, git writes or native builders."""
from __future__ import annotations

import base64
import fcntl
import io
import json
import shutil
import struct
import subprocess
import sys
import time
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from scripts import build_desktop, release
from scripts.release_support import build, candidate, node_release, versions
from scripts.release_support import client_assets as assets
from scripts.release_support import client_installers as native
from scripts.release_support import client_mac_adapter as adapter
from scripts.release_support import client_release as client
from scripts.release_support.common import (
    Commands,
    ReleaseError,
    atomic_json,
    clean_environment,
    load,
    sha,
)

RUNTIME = sha(b"runtime fixture")
ROOT = Path(__file__).resolve().parents[1]
RUN = "client-1.2.3-beta.1-0123456789ab"


def public(key):
    return key.public_key().public_bytes_raw()


def signed(key, version, base, **fields):
    core = ("asar " + version).encode()
    m = {"schema": 1, "version": version, "runtime": 1, "runtimeHash": RUNTIME, "runtimeVersion": base,
         "bytes": len(core), "sha256": sha(core), "keyId": sha(public(key)), **fields}
    raw = (json.dumps(m) + "\n").encode()
    return {"core.asar": core, "manifest.json": raw, "manifest.sig": base64.b64encode(key.sign(raw)) + b"\n"}


INDEX = ("installers.json", "installers.sig")


def index_bytes(key, core, files, **overrides):
    m = {"schema": 1, "kind": "openbear-installers", "version": core["version"], "runtime": core["runtime"],
         "runtimeHash": core["runtimeHash"], "coreSha256": core["sha256"], "keyId": core["keyId"],
         "files": files, **overrides}
    raw = (json.dumps(m) + "\n").encode()
    return {INDEX[0]: raw, INDEX[1]: base64.b64encode(key.sign(raw))}


def signed_runtime(key, version, *, digest=RUNTIME):
    data = signed(key, version, version, runtimeHash=digest)
    files = {f.removeprefix(f"OBd-{version}-"): {"sha256": sha(f.encode()), "bytes": 10 << 20}
             for f in assets.installer_names(version)}
    return {**data, **index_bytes(key, json.loads(data["manifest.json"]), files)}


def write_files(directory, files):
    directory.mkdir(parents=True, exist_ok=True)
    for name, body in files.items():
        (directory / name).write_bytes(body)


def make_installer(path):
    arm = "-arm64." in path.name or "-aarch64." in path.name
    header = {".exe": b"MZ" + bytes(58) + struct.pack("<I", 64) + b"PE\0\0",
              ".deb": b"!<arch>\ndebian-binary", ".rpm": b"\xed\xab\xee\xdb" + bytes(4) + struct.pack(">H", 19 if arm else 1),
              ".AppImage": b"\x7fELF\x02\x01\x01\x00AI\x02" + bytes(7) + struct.pack("<H", 183 if arm else 62), ".dmg": b""}
    with path.open("wb") as out:
        out.write(header[path.suffix])
        out.truncate(1 << 20)
        if path.suffix == ".dmg":
            out.seek((1 << 20) - 512)
            out.write(b"koly")


class GitHub:
    token = "fixture"
    repository = "fixture/obd"

    def __init__(self):
        self.releases, self.blobs, self.heads = {}, {}, []

    def add(self, tag, blobs, *, full=False):
        version = tag.split("-v", 1)[1]
        release = {"id": len(self.releases) + 1, "tag_name": tag, "draft": False, "target_commitish": "d" * 40,
                   "prerelease": versions.prerelease(version), "assets": []}
        self.releases[tag] = release
        for name in [*blobs, *(assets.installer_names(version) if full else ())]:
            number = len(self.blobs) + 1
            self.blobs[number] = blobs.get(name)
            release["assets"].append({"name": name, "id": number, "state": "uploaded",
                "size": len(blobs[name]) if name in blobs else 10 << 20,
                "digest": "sha256:" + sha(blobs.get(name, name.encode())),
                "url": f"https://api.github.com/repos/{self.repository}/releases/assets/{number}",
                "browser_download_url": f"https://github.com/{self.repository}/releases/download/{tag}/{name}"})
        return release

    def api(self, path, **kwargs):
        if not path:
            return {"permissions": {"push": True}}
        if path == "/git/ref/heads/main":
            return {"object": {"sha": "a" * 40}}
        if path.startswith("/git/matching-refs/tags/"):
            return [{"ref": "refs/tags/" + tag} for tag in self.releases]
        tag = path.rsplit("/", 1)[1]
        if path.startswith("/git/ref/tags/"):
            return {"ref": "refs/tags/" + tag, "object": {"type": "tag", "sha": sha(tag.encode())[:40]}} if tag in self.releases else None
        if path.startswith("/git/tags/"):
            name = next(name for name in self.releases if sha(name.encode())[:40] == tag)
            return {"tag": name, "object": {"type": "commit", "sha": "d" * 40}}
        assert path.startswith("/releases/tags/")
        return self.releases.get(tag)

    def request(self, url, **kwargs):
        assert kwargs == {"method": "HEAD", "binary": True, "authenticated": False}
        self.heads.append(url)
        return 200

    def download_asset(self, file):
        data = self.blobs[file["id"]]
        assert data is not None, "a core-only upgrade must not download the installer binaries"
        return data


@pytest.mark.skipif(not shutil.which("node"), reason="Node.js is not available")
def test_runtime_compatibility_survives_installer_changes_and_mac_transfer(tmp_path):
    tool = client.build_client
    names = candidate.CLIENT_FILES | {"app/update/client_key.py", "web/src/components/BearLogo.vue",
                                      "web/src/theme-tokens.css", "web/desktopFiles.cjs"}
    frozen = {name: build.sha256(ROOT / name) for name in names}
    source, worker = tmp_path / "input", tmp_path / "worker"
    copied = native.copy_inputs(ROOT, {"files": frozen}, source, mac=True)
    stream = io.BytesIO()
    adapter.pack(source, sorted(copied), stream)
    stream.seek(0)
    assert "client/package-lock.json" in adapter.unpack(stream, worker)
    legacy = "2a7abb3955b66d6fc7c8ddf5842a1f5e44ad19c5929cb44644f0db963a55c866"
    assert tool.runtime_hash(worker) == tool.runtime_hash(ROOT) == legacy
    assert sha(tool.json_bytes(tool.runtime_inputs(worker)).strip()) == "6436afafa64d31c79a146358d7da94fc6cd33597bc86a47007432d321d74e430"
    before = {"runtime": legacy, "installers": tool.materials(worker), "core": {}, "web": {}}
    for path, targets in (("pair/install.ps1", ["windows-amd64"]), ("pair/install.sh", list(tool.TARGETS)[1:]),
                          ("scripts/mac-sign.cjs", [native.MAC]), ("extension/selection.js", list(tool.TARGETS)),
                          ("scripts/package.cjs", list(tool.TARGETS)), ("scripts/runtime.cjs", []), ("src/main.cjs", [])):
        file = worker / "client" / path
        raw = file.read_bytes()
        file.write_bytes(raw + (b"\n# comment\n" if path.startswith("pair/") else b"\n// comment\n"))
        assert tool.runtime_hash(worker) == legacy
        plan = build_desktop.changes(before, {**before, "installers": tool.materials(worker)})
        assert plan == ({"installers": {target: ["client/" + path] for target in targets}} if targets else {})
        file.write_bytes(raw)
    for name in ("client/runtime/verify.cjs", "client/runtime/store.cjs", "client/runtime/launch.cjs", "client/RUNTIME_VERSION",
                 "app/update/client_key.py", "client/package.json", "client/package-lock.json"):
        file = worker / name
        raw = file.read_bytes()
        if name.endswith(".json"):
            data = json.loads(raw)
            if name.endswith("-lock.json"):
                data["packages"]["node_modules/electron"]["version"] = "new"
            else:
                data["version"] = "9.0.0"
                data["devDependencies"]["electron-builder"] = "new"
                atomic_json(file, data)
                assert tool.runtime_hash(worker) == legacy
                data["devDependencies"]["electron"] = "new"
            atomic_json(file, data)
        elif name.endswith(".py"):
            file.write_bytes(b"RELEASE_KEY = '" + base64.b64encode(b"x" * 32) + b"'\n")
        else:
            file.write_bytes(b"2\n" if name.endswith("VERSION") else raw + b"\n// changed\n")
        assert tool.runtime_hash(worker) != legacy
        file.write_bytes(raw)
    for name in ("pair/install.ps1", "pair/install.sh", "extension/selection.js", "scripts/package.cjs"):
        (worker / "client" / name).unlink()
    assert tool.runtime_hash(worker) == legacy  # independent of available installer materials


def test_client_checkout_supports_case_insensitive_volumes():
    names = {name.casefold() for name in candidate.CLIENT_FILES}
    assert len(names) == len(candidate.CLIENT_FILES)
    for name in names:
        for parent in Path(name).parents:
            assert parent.as_posix() not in names, f'{parent} is also a file'


def test_allowlist_includes_actual_source_only(tmp_path):
    assert all((ROOT / f).is_file() for f in candidate.CLIENT_FILES)
    # Reverse check: a newly tracked module or test must not break the public
    # tree check shared by controller, node and client releases.
    if (ROOT / '.git').exists():
        files = subprocess.check_output(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'client'], cwd=ROOT)
        sources = {p for p in files.decode().split('\0') if p and (ROOT / p).is_file()}
    else:  # A release test container receives an exported checkout, not the Git index.
        sources = {p.relative_to(ROOT).as_posix() for p in (ROOT / 'client').rglob('*') if p.is_file()}
    assert not sources - candidate.CLIENT_FILES
    assert {"client/RUNTIME_VERSION", "client/runtime/launch.cjs", "client/test/core.cjs", "client/test/settings-window.cjs",
            "client/.gitignore", "client/scripts/pack.cjs", "client/scripts/mac-sign.cjs",
            "client/src/updates.cjs", *client.VERSION_FILES} <= candidate.CLIENT_FILES
    for rel in ("dist/x.cjs", "bin/current.json", "node_modules/x.cjs", ".generated/icon.png", "runtime/trust.json",
                "src/secret.cjs", "tmp/build.cjs", "test/key.pem", "pair/private.key", "extension/output.zip", ".env",
                "ui/login.html.bak", "scripts/../src/main.cjs", "mac.p12", "manifest.sig", "src/extra.cjs"):
        name = "client/" + rel
        assert not candidate.valid_path(name)
        with pytest.raises(ReleaseError, match="public export"):
            candidate.tree_files(lambda *_: f"100644 blob ab\t{name}\0")
    with pytest.raises(ReleaseError):
        candidate.tree_files(lambda *_: "120000 blob ab\tclient/src/main.cjs\0")
    with pytest.raises(ReleaseError, match="Private key"):
        candidate.source_digest("client/src/main.cjs", b"-----BEGIN " + b"PRIVATE KEY-----")
    (tmp_path / ".git").mkdir()
    write_files(tmp_path / "client/bin", {"current.json": b"{}"})
    assert not candidate.source_matches(tmp_path, {"files": {}})


@pytest.mark.parametrize("name", ["client/package.json", "scripts/build_client.py", "app/core.asar", "web/dist/OBd-1.2.3-win-x64.exe",
                                  "app/installers.json", "web/dist/installers.sig"])
def test_no_client_in_controller_zip(tmp_path, name):
    path = tmp_path / name
    path.parent.mkdir(parents=True)
    path.write_bytes(b"not a controller file")
    with pytest.raises(build.ReleaseError, match="client"):
        build.audit_package(tmp_path)


def test_versioning_keeps_deps_and_controller_untouched(tmp_path):
    old = "1.2.3-dev.8"
    lock = {"version": old, "packages": {"": {"version": old}, "node_modules/x": {"version": old}}}
    atomic_json(tmp_path / "client/package.json", {"version": old})
    atomic_json(tmp_path / "client/package-lock.json", lock)
    atomic_json(tmp_path / "web/package.json", {"version": "0.0.2"})
    for target in ("1.2.3-beta.1", versions.versioning.next_dev("1.2.3-beta.1")):
        client.VERSIONING.write(tmp_path, {"version": target}, None)
        client.VERSIONING.check(tmp_path, {"version": target}, None)
        assert client.client_version(tmp_path) == target
    assert client.client_version(tmp_path) == "1.2.4-dev.1"
    assert load(tmp_path / "client/package-lock.json")["packages"]["node_modules/x"]["version"] == old
    assert load(tmp_path / "web/package.json")["version"] == "0.0.2"
    atomic_json(tmp_path / "client/package.json", {"version": "2.0.0"})
    with pytest.raises(ReleaseError):
        client.client_version(tmp_path)


def fixture_checkout(repo, version, release_key):
    root = repo / "client"
    atomic_json(root / "package.json", {"version": version})
    atomic_json(root / "package-lock.json", {"version": version, "packages": {"": {"version": version}}})
    write_files(root, {"RUNTIME_VERSION": b"1\n"})
    write_files(repo / "app/update", {"client_key.py": b"RELEASE_KEY = '" + base64.b64encode(public(release_key)) + b"'\n"})
    return root


@pytest.mark.parametrize('runtime', [False, True])
def test_first_client_build_can_initialize_development_key(tmp_path, monkeypatch, runtime):
    tool = client.build_client
    root = fixture_checkout(tmp_path / 'repo', '1.2.3-dev.1', Ed25519PrivateKey.generate())
    home = tmp_path / 'home'
    monkeypatch.setenv('HOME', str(home))
    monkeypatch.setattr(build_desktop, 'ROOT', root.parent)
    monkeypatch.setattr(tool, 'ROOT', root.parent)
    monkeypatch.setattr(tool, 'runtime_hash', lambda _: RUNTIME)
    inputs = {'runtime': RUNTIME, 'core': {}, 'web': {}, 'installers': {}, 'compatibility': {}}
    monkeypatch.setattr(build_desktop, 'inputs', lambda _: inputs)
    assert 'runtime' in build_desktop.build(root / 'bin', plan_only=True)
    assert not home.exists()

    def stop_before_packaging(command, **kwargs):
        assert command == ['node', 'test/core.cjs']
        raise RuntimeError('reached core test')

    monkeypatch.setattr(tool.subprocess, 'run', stop_before_packaging)
    monkeypatch.setattr(sys, 'argv', ['build_client.py', '--stage-only', *(['--runtime'] if runtime else [])])
    with pytest.raises(RuntimeError, match='reached core test'):
        tool.main()
    assert tool.signing_key(False, create=False)
    key = home / '.config/openbear/client-signing/development.pem'
    key.chmod(0o644)
    with pytest.raises(ValueError):
        build_desktop.compatible_core(root / 'bin', inputs)
    key.chmod(0o600)
    key.write_bytes(b'corrupt')
    with pytest.raises(ValueError):
        build_desktop.compatible_core(root / 'bin', inputs)
    key.unlink()
    key.symlink_to(home / 'missing')
    with pytest.raises(ValueError):
        build_desktop.compatible_core(root / 'bin', inputs)


def test_dev_runtime_index_then_mac_merge_without_bump_or_discovery(tmp_path, monkeypatch):
    tool = client.build_client
    version, old = "1.2.3-dev.2", "1.2.3-dev.1"
    release_key = Ed25519PrivateKey.generate()
    root = fixture_checkout(tmp_path / "repo", old, release_key)
    output = root / "bin"
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv(client.SIGNING_ENV, "/never/use/this/official/key")
    monkeypatch.setattr(tool, "ROOT", root.parent)
    monkeypatch.setattr(tool, "runtime_hash", lambda _: RUNTIME)
    calls = []

    def run(args, *, cwd, check, env):
        calls.append(args[1])
        assert check and cwd == root and client.SIGNING_ENV not in env
        if args[1] == "scripts/core.cjs":
            Path(args[2]).write_bytes(("core " + args[3]).encode())
        elif args[1] == "scripts/pack.cjs":
            assert args[2:] == ["win32", "x64"]
            target = root / "dist/windows-amd64"
            target.mkdir(parents=True)
            make_installer(target / f"OBd-{version}-win-x64.exe")
        else:
            assert args[1] == "test/core.cjs"

    monkeypatch.setattr(tool.subprocess, "run", run)
    args = SimpleNamespace(release=False, output=None, runtime_version=None, runtime=True, target=["windows-amd64"])
    core = tool.build(args)
    folder = output / core["sha256"]
    pointer = output / "runtime" / (RUNTIME + ".json")
    assert load(pointer) == load(output / "current.json") == {"sha256": core["sha256"]}
    assert core["version"] == core["runtimeVersion"] == version
    pub = base64.b64decode((output / "development.pub").read_bytes())
    assert pub != public(release_key)
    win = root / "dist/windows-amd64" / f"OBd-{version}-win-x64.exe"
    expected = {"win-x64.exe": assets.metadata(win)}

    def verify():
        raw, sig = [(folder / name).read_bytes() for name in INDEX]
        assert sig == base64.b64encode(base64.b64decode(sig)) + b"\n"
        assert assets.signed_object(raw, sig, pub) == {
            "schema": 1, "kind": "openbear-installers", "version": version, "runtime": 1, "runtimeHash": RUNTIME,
            "coreSha256": core["sha256"], "keyId": sha(pub), "files": expected}

    verify()
    mac = root / "dist/darwin-arm64" / f"OBd-{version}-mac-arm64.dmg"
    mac.parent.mkdir()
    make_installer(mac)
    # A sibling, valid-looking package is not an approved input.
    extra = root / "dist/linux-amd64" / f"OBd-{version}-linux-amd64.deb"
    extra.parent.mkdir()
    make_installer(extra)
    reviewed = "mac-arm64.dmg=" + assets.metadata(mac)["sha256"]
    before = {f: (root / f).read_bytes() for f in ("package.json", "package-lock.json", "bin/current.json")}
    original = list(calls)
    monkeypatch.setattr(sys, "argv", ["build_client.py", "--sign-installers", version, "--installer", reviewed])
    tool.main()
    expected["mac-arm64.dmg"] = assets.metadata(mac)
    verify()
    assert calls == original and all((root / f).read_bytes() == data for f, data in before.items())
    assert load(pointer) == {"sha256": core["sha256"]}
    # A subsequent ASAR-only build inherits the authenticated base, not the other way round.
    args.runtime, args.target = False, None
    update = tool.build(args)
    assert update["version"] == "1.2.3-dev.3" and update["runtimeVersion"] == version
    assert {p.name for p in (output / update["sha256"]).iterdir()} == set(assets.CORE)
    assert load(pointer) == {"sha256": core["sha256"]} and load(output / "current.json") == {"sha256": update["sha256"]}
    with pytest.raises((ValueError, ReleaseError)):
        tool.sign_development(update["version"], [reviewed])


def staged_channel(repo, key):
    root = fixture_checkout(repo, "0.2.1-dev.1", Ed25519PrivateKey.generate())
    output = root / "bin"
    public_key = base64.b64encode(public(key)) + b"\n"

    def put(version, base, *, active=False):
        data = signed(key, version, base, runtimeHash="e" * 64 if active else RUNTIME)
        m = json.loads(data["manifest.json"])
        pointer = output if active else output / ("candidate-" + version)
        write_files(output / m["sha256"], data)
        write_files(pointer, {"development.pub": public_key})
        atomic_json(pointer / "current.json", {"sha256": m["sha256"]})
        return m

    active = put("0.1.0-dev.28", "0.1.0-dev.21", active=True)
    factory = put("0.1.1-dev.3", "0.1.1-dev.3")
    update = put("0.1.1-dev.9", factory["version"])
    atomic_json(output / ".desktop-build.json", {k: update[k] for k in ("version", "sha256")})
    client.build_client.runtime_pointer(output / ("candidate-" + factory["version"]), factory)
    files = {}
    for suffix, target in assets.PLATFORM.items():
        # Another version's DMG must not fill the missing Mac slot.
        version = active["version"] if target == native.MAC else factory["version"]
        path = root / "dist" / target / f"OBd-{version}-{suffix}"
        path.parent.mkdir(parents=True, exist_ok=True)
        make_installer(path)
        if target != native.MAC:
            files[suffix] = assets.metadata(path)
    write_files(output / factory["sha256"], index_bytes(key, factory, files))
    return output, active, factory, update


def test_dev_supplement_installer_for_referenced_factory(tmp_path, monkeypatch):
    key, tool = Ed25519PrivateKey.generate(), client.build_client
    output, _, factory, update = staged_channel(tmp_path, key)
    monkeypatch.setattr(tool, 'ROOT', tmp_path)
    monkeypatch.setattr(tool, 'runtime_hash', lambda _: RUNTIME)
    monkeypatch.setattr(tool, 'signing_key', lambda release, **kw: key)
    tool.activate(update['version'], update['sha256'], factory['sha256'])
    before = (output / 'current.json').read_bytes()
    folder = output / factory['sha256']
    prior = assets.local_installers(folder, factory, public(key), development=True)
    mac = tool.dev_installer(output.parent, factory['version'], 'mac-arm64.dmg')
    make_installer(mac)
    review = 'mac-arm64.dmg=' + assets.metadata(mac)['sha256']
    pointer = output / 'runtime' / (RUNTIME + '.json')
    atomic_json(pointer, {'sha256': update['sha256']})
    with pytest.raises((ValueError, ReleaseError)):
        tool.sign_development(factory['version'], [review])
    tool.runtime_pointer(output, factory)
    with pytest.raises((ValueError, ReleaseError)):
        tool.sign_development(update['version'], [review])
    current = client.build_client.development_pointer(output, output, public(key))
    assert 'mac-arm64.dmg' not in tool.installer_inventory(output, current, public(key))
    tool.sign_development(factory['version'], [review])
    assert set(tool.installer_inventory(output, current, public(key))) == set(assets.PLATFORM)
    assert assets.local_installers(folder, factory, public(key), development=True) == {**prior, 'mac-arm64.dmg': assets.metadata(mac)}
    assert (output / 'current.json').read_bytes() == before
    assert not (output / update['sha256'] / 'installers.json').exists()


def test_dev_approval_verifies_and_switches_factory_separately_from_core(tmp_path, monkeypatch):
    key, tool = Ed25519PrivateKey.generate(), client.build_client
    output, active, factory, update = staged_channel(tmp_path, key)
    monkeypatch.setattr(build_desktop, "ROOT", tmp_path)
    monkeypatch.setattr(tool, "ROOT", tmp_path)
    monkeypatch.setattr(tool, "runtime_hash", lambda _: RUNTIME)
    monkeypatch.setattr(tool, "signing_key", lambda release, **kw: key if not release else pytest.fail("wrong channel"))
    args = SimpleNamespace(release=False, output=None, runtime_version=None, runtime=False, target=None)
    runtime = output / "runtime" / (RUNTIME + ".json")
    old = load(output / "current.json")
    assert old["sha256"] == active["sha256"]
    with pytest.raises(ValueError, match="--activate"):
        tool.build(args)
    assert build_desktop.compatible_core(output, {"runtime": RUNTIME}) == update
    assert not runtime.exists() and load(output / "current.json") == old

    def activate():
        return tool.activate(update["version"], update["sha256"], factory["sha256"])

    for file in (output / "candidate-0.1.1-dev.9/development.pub", output / "candidate-0.1.1-dev.3/development.pub",
                 output / "candidate-0.1.1-dev.3/runtime" / runtime.name, output / update["sha256"] / "manifest.sig",
                 output / factory["sha256"] / "core.asar", output / factory["sha256"] / "installers.sig",
                 output.parent / "dist/windows-amd64/OBd-0.1.1-dev.3-win-x64.exe"):
        before = file.read_bytes()
        file.write_bytes(b"bad")
        with pytest.raises((ValueError, ReleaseError)):
            activate()
        file.write_bytes(before)
        assert load(output / "current.json") == old and not runtime.exists()
    for core_sha, factory_sha in ((RUNTIME, factory["sha256"]), (update["sha256"], update["sha256"])):
        with pytest.raises(ValueError):
            tool.activate(update["version"], core_sha, factory_sha)
    real = tool.replace
    with monkeypatch.context() as patch:
        def fail(path, data):
            if path == output / "current.json":
                raise OSError("interrupted")
            real(path, data)
        patch.setattr(tool, "replace", fail)
        with pytest.raises(OSError, match="interrupted"):
            activate()
    assert load(output / "current.json") == old and not runtime.exists()
    monkeypatch.setattr(sys, "argv", ["build_client.py", "--activate", update["version"], "--sha256", update["sha256"],
                                      "--factory-sha256", factory["sha256"]])
    tool.main()
    assert load(runtime) == {"sha256": factory["sha256"]}
    assert tool.development_pointer(output, output, public(key)) == update
    files = activate()["installers"]
    assert len(files) == 7 and "mac-arm64.dmg" not in files
    assert tool.read_version(output.parent) == "0.2.1-dev.1"
    with pytest.raises(ValueError, match="downgrade"):
        tool.activate(factory["version"], factory["sha256"], factory["sha256"])
    # ASAR updates are independent of retained installers, even after a release bump.
    shutil.rmtree(output.parent / "dist")

    def fake(args, **kw):
        assert args[1] in ("test/core.cjs", "scripts/core.cjs")
        if args[1] == "scripts/core.cjs":
            Path(args[2]).write_bytes(b"updated core")

    monkeypatch.setattr(tool.subprocess, "run", fake)
    built = tool.build(args)
    assert built["version"] == "0.2.1-dev.2" and built["runtimeVersion"] == factory["version"]
    assert load(runtime) == {"sha256": factory["sha256"]}


def test_dev_core_only_approval_never_invents_an_installer_pointer(tmp_path, monkeypatch):
    key, tool = Ed25519PrivateKey.generate(), client.build_client
    output, _, factory, update = staged_channel(tmp_path, key)
    monkeypatch.setattr(tool, "ROOT", tmp_path)
    monkeypatch.setattr(tool, "runtime_hash", lambda _: RUNTIME)
    monkeypatch.setattr(tool, "signing_key", lambda release, **kw: key)
    with pytest.raises(ValueError, match="--factory-sha256"):
        tool.activate(factory["version"], factory["sha256"], None)
    shutil.rmtree(output / factory["sha256"])
    result = tool.activate(update["version"], update["sha256"], None)
    assert not result["installers"] and not (output / "runtime").exists()
    assert tool.development_pointer(output, output, public(key)) == update
    for base in ("0.1.1-dev.10", "0.1.0", "0.1.1-beta.1", None):
        with pytest.raises(ReleaseError):
            assets.verify_core(signed(key, update["version"], base), update["version"], public(key), development=True)


@pytest.mark.parametrize("standalone", [False, True])
def test_development_build_accepts_reused_candidate_without_manual_switch(tmp_path, monkeypatch, standalone):
    key, tool = Ed25519PrivateKey.generate(), client.build_client
    output, active, factory, update = staged_channel(tmp_path, key)
    monkeypatch.setattr(build_desktop, "ROOT", tmp_path)
    monkeypatch.setattr(tool, "ROOT", tmp_path)
    monkeypatch.setattr(tool, "runtime_hash", lambda _: RUNTIME)
    monkeypatch.setattr(tool, "signing_key", lambda release, **kw: key)
    inputs = {"runtime": RUNTIME, "core": {"src": "x"}, "web": {"page": "y"}, "compatibility": {}, "installers": {}}
    monkeypatch.setattr(build_desktop, "inputs", lambda _: inputs)
    web = "web-0.1.1-dev.1"
    page = {"index.html": b"page", "build-info.json": b'{"buildId":"page","version":"0.1.1-dev.1"}'}
    write_files(output / web, page)
    write_files(tmp_path / "web/dist", page)
    state = output / ".desktop-build.json"
    atomic_json(state, {**load(state), "web": web, "webDigest": build_desktop.web_digest(output / web), "inputs": inputs})
    pointer = output / "current.json"
    runtime = output / "runtime" / (RUNTIME + ".json")
    version = tool.read_version(output.parent)

    def run(**options):
        if standalone:
            monkeypatch.setattr(sys, "argv", ["build_client.py", *["--" + k.replace("_", "-") for k in options]])
            tool.main()
        else:
            build_desktop.build(output, **options)

    installer = output.parent / "dist/windows-amd64/OBd-0.1.1-dev.3-win-x64.exe"
    original = installer.read_bytes()
    installer.write_bytes(b"changed")
    with pytest.raises((ValueError, ReleaseError)):
        run()
    assert load(pointer)["sha256"] == active["sha256"] and not runtime.exists()
    installer.write_bytes(original)
    run(stage_only=True)
    assert load(pointer)["sha256"] == active["sha256"] and not runtime.exists()
    live = tmp_path / "web/dist/build-info.json"
    atomic_json(live, {"version": "0.1.0-dev.1", "buildId": "old"})
    if not standalone:
        with monkeypatch.context() as patch:
            def fail(*args):
                raise OSError("web switch failed")
            patch.setattr(build_desktop, "publish_web", fail)
            with pytest.raises(OSError, match="web switch failed"):
                run()
        assert load(pointer)["sha256"] == active["sha256"] and not runtime.exists()
        shutil.copyfile(ROOT / "web/buildOutput.mjs", tmp_path / "web/buildOutput.mjs")
        write_files(live.parent / "assets", {"previous.js": b"prior"})
        write_files(live.parent, {'index.html': b'old', 'manifest.webmanifest': b'keep'})
        old_digest = build_desktop.web_digest(live.parent)
        with monkeypatch.context() as patch:
            real = tool.replace
            def fail_pointer(path, data):
                if path == pointer:
                    raise OSError('cannot commit core')
                real(path, data)
            patch.setattr(tool, 'replace', fail_pointer)
            with pytest.raises(OSError, match='cannot commit core'):
                run()
        assert load(live)['buildId'] == 'old' and load(pointer)['sha256'] == active['sha256']
        assert not runtime.exists() and (live.parent / 'assets/previous.js').read_bytes() == b'prior'
        assert build_desktop.web_digest(live.parent) == old_digest
    run()
    assert load(live)["buildId"] == ("old" if standalone else "page")
    if not standalone:
        assert (live.parent / "assets/previous.js").read_bytes() == b"prior"
        with pytest.raises(tool.subprocess.CalledProcessError):
            build_desktop.publish_web(output / web, {"buildId": "stale"})
        assert load(live)["buildId"] == "page"
    assert load(pointer)["sha256"] == update["sha256"] and load(runtime)["sha256"] == factory["sha256"]
    # Reused active cores must not trigger a new version or a second switch.
    monkeypatch.setattr(tool, "activate", lambda *a, **kw: pytest.fail("already current"))
    run()
    assert tool.read_version(output.parent) == version


def test_desktop_retention_uses_references_and_verified_outputs(tmp_path, monkeypatch):
    key, tool = Ed25519PrivateKey.generate(), client.build_client
    output, _, factory, update = staged_channel(tmp_path, key)
    monkeypatch.setattr(tool, 'ROOT', tmp_path)
    monkeypatch.setattr(tool, 'runtime_hash', lambda _: RUNTIME)
    monkeypatch.setattr(tool, 'signing_key', lambda release, **kw: key)
    tool.activate(update['version'], update['sha256'], factory['sha256'])
    records = {}
    for n in [1, 2, 4, 5, 6, 7, 8, 10]:
        version = f'0.1.1-dev.{n}'
        data = signed(key, version, version if n < 3 else factory['version'])
        digest = sha(data['core.asar'])
        folder = output / ('candidate-' + version)
        write_files(output / digest, data)
        write_files(folder, {'development.pub': base64.b64encode(public(key))})
        atomic_json(folder / 'current.json', {'sha256': digest})
        records[n] = digest
    (output / 'candidate-0.1.1-dev.1/development.pub').unlink()
    atomic_json(output / 'bridge.json', {'sha256': records[2], 'to': RUNTIME})
    state = {'sha256': records[10], 'previousSha256': records[4], 'web': 'web-1.0.1-dev.5'}
    old = tool.dev_installer(output.parent, '0.1.1-dev.1', 'win-x64.exe')
    make_installer(old)
    explicit = old.with_name('OBd-0.1.0-win-x64.exe')
    explicit.write_bytes(b'public')
    other = old.with_name('notes.txt')
    other.write_text('untouched')
    symlink = old.with_name('OBd-0.1.0-dev.1-win-x64.exe')
    symlink.symlink_to(other)
    for n in range(1, 6):
        version = f'1.0.1-dev.{n}'
        folder = output / ('web-' + version)
        write_files(folder, {'index.html': b'page'})
        atomic_json(folder / 'build-info.json', {'version': version, 'buildId': 'page'})
    (output / 'web-1.0.1-dev.1/unknown').write_bytes(b'unknown')
    live = {'version': '1.0.1-dev.4'}
    plan = build_desktop.retention.expired(output, state, live)
    assert old in plan and old.exists() and output / records[1] in plan
    build_desktop.retention.prune(output, state, live)
    assert not old.exists() and not (output / 'candidate-0.1.1-dev.1').exists()
    assert symlink.is_symlink() and other.read_text() == 'untouched' and explicit.exists()
    assert not (output / 'web-1.0.1-dev.2').exists()
    assert all((output / f'web-1.0.1-dev.{n}').exists() for n in [1, 3, 4, 5])
    assert all((output / records[n]).is_dir() for n in [2, 4, 8, 10])
    assert len(tool.installer_inventory(output, update, public(key))) == 7
    assert not build_desktop.retention.expired(output, state, live)


def test_staged_plan_shows_the_referenced_factory_before_activation(tmp_path, monkeypatch, capsys):
    key, tool = Ed25519PrivateKey.generate(), client.build_client
    output, active, factory, update = staged_channel(tmp_path, key)
    monkeypatch.setattr(build_desktop, 'ROOT', tmp_path)
    monkeypatch.setattr(tool, 'signing_key', lambda release, **kw: key)
    monkeypatch.setattr(build_desktop, 'inputs', lambda _: {'runtime': RUNTIME, 'core': {}, 'web': {}, 'installers': {}})
    for first in (False, True):
        if first:
            (output / 'development.pub').unlink()
            (output / 'current.json').unlink()
        build_desktop.build(output, plan_only=True)
        assert f"开发安装件 {factory['version']}：7/8，缺少或无法验证：mac-arm64.dmg" in capsys.readouterr().out
        assert not (output / 'runtime').exists()
        if not first:
            assert load(output / 'current.json')['sha256'] == active['sha256']
    tool.dev_installer(output.parent, factory['version'], 'win-x64.exe').unlink()
    build_desktop.show_installers(output, update)
    assert '6/8，缺少或无法验证：mac-arm64.dmg, win-x64.exe' in capsys.readouterr().out
    atomic_json(output / ('candidate-' + factory['version']) / 'runtime' / (RUNTIME + '.json'), {'sha256': active['sha256']})
    build_desktop.show_installers(output, update)
    assert '0/8' in capsys.readouterr().out


def test_desktop_retry_repairs_incomplete_live_frontend_without_rebuilding(tmp_path, monkeypatch):
    key, tool = Ed25519PrivateKey.generate(), client.build_client
    output, _, _, update = staged_channel(tmp_path, key)
    monkeypatch.setattr(build_desktop, 'ROOT', tmp_path)
    monkeypatch.setattr(tool, 'signing_key', lambda release, **kw: key)
    inputs = {'runtime': RUNTIME, 'core': {}, 'web': {}, 'installers': {}, 'compatibility': {}}
    monkeypatch.setattr(build_desktop, 'inputs', lambda _: inputs)
    info = {'schema': 1, 'version': '0.1.1-dev.1', 'buildId': 'b' * 16}
    web = 'web-' + info['version']
    folder, live = output / web, tmp_path / 'web/dist'
    for path in [folder, live]:
        atomic_json(path / 'build-info.json', info)
        write_files(path, {'index.html': b'<meta name="openbear-build" content="bbbbbbbbbbbbbbbb">'})
        write_files(path / 'assets', {'build-id.txt': b'b' * 16, 'entry.js': b'active'})
    write_files(live / 'assets', {'old.js': b'retained'})
    shutil.copyfile(ROOT / 'web/buildOutput.mjs', tmp_path / 'web/buildOutput.mjs')
    state = output / '.desktop-build.json'
    atomic_json(state, {**load(state), 'web': web, 'webDigest': build_desktop.web_digest(folder), 'inputs': inputs,
                        'previousWeb': 'web-0.1.0-dev.9'})
    calls = []

    def accept(m, *, switch_web):
        assert m == update
        if switch_web:
            switch_web((lambda: None) if not calls else None)
            calls.append(m['sha256'])
        return False

    monkeypatch.setattr(tool, 'build', lambda *a, **kw: pytest.fail('unexpected new core'))
    monkeypatch.setattr(tool.subprocess, 'run', lambda *a, **kw: pytest.fail('unexpected Web build'))
    monkeypatch.setattr(tool, 'accept_development', accept)
    monkeypatch.setattr(build_desktop, 'tidy', lambda *a: None)
    for name in ['index.html', 'assets/build-id.txt', 'assets/entry.js']:
        if name == 'assets/entry.js':
            (live / name).unlink()
        else:
            (live / name).write_bytes(b'old')
        build_desktop.build(output)
        assert (live / name).read_bytes() == (folder / name).read_bytes()
        assert (live / 'assets/old.js').read_bytes() == b'retained'
        assert load(state)['previousWeb'] == 'web-0.1.0-dev.9'
    build_desktop.build(output)
    assert calls == [update['sha256']] * 3, 'retained assets alone must not trigger another switch'
    atomic_json(live / 'build-info.json', {**info, 'buildId': 'c' * 16})
    with pytest.raises(ValueError, match='conflicting frontend'):
        build_desktop.build(output)


def test_staged_plan_does_not_promote_or_turn_web_changes_into_installers(tmp_path, monkeypatch):
    key, tool = Ed25519PrivateKey.generate(), client.build_client
    output, active, _, update = staged_channel(tmp_path, key)
    monkeypatch.setattr(build_desktop, "ROOT", tmp_path)
    monkeypatch.setattr(tool, "signing_key", lambda release, **kw: key)
    web = "web-0.1.1-dev.1"
    write_files(output / web, {"index.html": b"page"})
    state = output / ".desktop-build.json"
    inputs = {"runtime": RUNTIME, "core": {"client/src/main.cjs": "x"}, "web": {"web/desktop/ui/chrome.js": "y"},
              "compatibility": {"client/runtime/store.cjs": "x"}, "installers": {"windows-amd64": {"client/pair/install.ps1": "x"}}}
    atomic_json(state, {**load(state), "web": web, "webDigest": build_desktop.web_digest(output / web), "inputs": inputs})
    prior = state.read_bytes()
    now = {**inputs, "web": {"web/desktop/ui/chrome.js": "z"}}
    monkeypatch.setattr(build_desktop, "inputs", lambda _: now)
    assert set(build_desktop.build(output, True)) == {"web"}
    now.update(web=inputs["web"], installers={"windows-amd64": {"client/pair/install.ps1": "z"}})
    assert set(build_desktop.build(output, True)) == {"installers"}
    assert set(build_desktop.build(output, True, runtime=True, targets=["windows-amd64"])) == {"installers", "core", "runtime"}
    now.update(runtime="d" * 64, compatibility={"client/runtime/store.cjs": "z"})
    with pytest.raises(ValueError, match="--runtime"):
        build_desktop.build(output)
    assert state.read_bytes() == prior and load(state)["sha256"] == update["sha256"]
    assert load(output / "current.json")["sha256"] == active["sha256"]


@pytest.mark.parametrize("base", ["1.0.0-dev.1", "1.0.0-beta.1", "1.0.0-rc.1", "v1.0.0", "2.0.0"])
def test_release_rejects_cross_channel_future_and_noncanonical_runtime_before_signing(tmp_path, monkeypatch, base):
    tool = client.build_client
    fixture_checkout(tmp_path, "1.1.0", Ed25519PrivateKey.generate())
    monkeypatch.setattr(tool, "ROOT", tmp_path)
    args = SimpleNamespace(release=True, output=tmp_path / "out", runtime_version=base, runtime=False, target=None)
    with pytest.raises(ValueError, match="Invalid runtime release"):
        tool.build(args)


def test_dev_runtime_does_not_sign_stale_packager_output(tmp_path, monkeypatch):
    tool, version = client.build_client, "1.2.3-dev.17"
    folder = tmp_path / "dist/darwin-arm64"
    folder.mkdir(parents=True)
    make_installer(folder / f"OBd-{version}-mac-arm64.dmg")
    monkeypatch.setattr(tool.subprocess, "run", lambda *a, **kw: None)
    with pytest.raises(ValueError, match="fresh"):
        tool.pack_development(tmp_path, tmp_path, {"version": version}, ["darwin-arm64"], b"fixture")


def test_dev_resign_only_current_verified_explicit_runtime(tmp_path, monkeypatch):
    tool, key = client.build_client, Ed25519PrivateKey.generate()
    version = "1.2.3-dev.17"
    root = fixture_checkout(tmp_path / "repo", version, Ed25519PrivateKey.generate())
    output = root / "bin"
    data = signed(key, version, version)
    digest = sha(data["core.asar"])
    folder = output / digest
    write_files(folder, data)
    atomic_json(output / "current.json", {"sha256": digest})
    write_files(output, {"development.pub": base64.b64encode(public(key))})
    monkeypatch.setattr(tool, "ROOT", root.parent)
    monkeypatch.setattr(tool, "runtime_hash", lambda _: RUNTIME)
    monkeypatch.setattr(tool, "signing_key", lambda release, **kw: key if not release else pytest.fail("wrong channel"))
    dmg = root / "dist/darwin-arm64" / f"OBd-{version}-mac-arm64.dmg"
    dmg.parent.mkdir(parents=True)
    make_installer(dmg)
    approval = "mac-arm64.dmg=" + assets.metadata(dmg)["sha256"]
    for requested, approvals in (("1.2.3", [approval]), ("1.2.3-dev.18", [approval]), (version, []),
                                 (version, [approval, approval]), (version, ["../" + approval]),
                                 (version, ["mac-arm64.dmg=" + RUNTIME])):
        with pytest.raises((ValueError, ReleaseError)):
            tool.sign_development(requested, approvals)
    for path in (folder / "core.asar", folder / "manifest.sig", output / "development.pub", dmg):
        original = path.read_bytes()
        path.write_bytes(b"x" * len(original))
        with pytest.raises((ValueError, ReleaseError)):
            tool.sign_development(version, ["mac-arm64.dmg=" + assets.metadata(dmg)["sha256"]])
        path.write_bytes(original)
    real = dmg.rename(tmp_path / "not-approved.dmg")
    dmg.symlink_to(real)
    with pytest.raises((ValueError, ReleaseError)):
        tool.sign_development(version, [approval])
    dmg.unlink()
    real.rename(dmg)
    assert not (folder / INDEX[0]).exists() and not (output / "runtime").exists()
    tool.sign_development(version, [approval])
    assert load(output / "runtime" / (RUNTIME + ".json")) == {"sha256": digest}
    assert load(folder / INDEX[0])["files"] == {"mac-arm64.dmg": assets.metadata(dmg)}
    (folder / INDEX[1]).write_bytes(b"bad prior evidence")
    with pytest.raises((ValueError, ReleaseError)):
        tool.sign_development(version, [approval])


def test_component_namespace_lock_wait_and_dev_rejection(tmp_path, capsys):
    args = ["--repo", str(tmp_path), "client"]
    root = tmp_path / ".release-runs"
    atomic_json(root / RUN / "state.json", {"schema": 1, "kind": "client", "runId": RUN, "repo": str(tmp_path), "completed": True})
    assert release.main([*args, "wait", RUN]) == 0
    assert json.loads(capsys.readouterr().out)["state"] == "completed"
    assert release.main([*args, "status", RUN.replace("client", "node")]) == 1
    assert release.main([*args, "start", "1.0.0-dev.1", "--notes", "unused", "--files"]) == 1
    assert "development" in capsys.readouterr().err
    with (root / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        assert release.main([*args, "resume", RUN]) == 2
        assert "Another release" in capsys.readouterr().err


def test_signatures_cover_exact_bytes_manifest_schema_and_core():
    key = Ed25519PrivateKey.generate()
    data = signed(key, "2.0.0", "1.0.0")
    assert assets.verify_core(data, "2.0.0", public(key))["runtimeVersion"] == "1.0.0"
    for bad in ({**data, "manifest.json": data["manifest.json"].rstrip()}, {**data, "core.asar": b"changed"},
                {**data, "core.asar": bytes((8 << 20) + 1)}, {**data, "manifest.sig": b"bad"},
                signed(key, "2.0.0", "1.0.0", extra=True), signed(key, "2.0.0", "2.0.0-dev.1"),
                signed(key, "2.0.0", "2.0.0-beta.1"), signed(key, "2.0.0", "2.0.1"),
                signed(key, "2.0.0", "1.0.0", runtime=True), signed(key, "2.0.0", "1.0.0", keyId="0" * 64),
                signed(key, "2.0.0", "1.0.0", bytes=9), signed(key, "1.0.0", "1.0.0")):
        with pytest.raises(ReleaseError):
            assets.verify_core(bad, "2.0.0", public(key))
    with pytest.raises(ReleaseError):
        assets.verify_core(data, "2.0.0", public(Ed25519PrivateKey.generate()))
    with pytest.raises(ReleaseError, match="Duplicate"):
        assets.strict_object(b'{"schema":1,"schema":1}')


@pytest.mark.parametrize("entry", ["checkout", "plan", "manifest", "local", "mac"])
def test_runtime_generation_matches_controller_and_node_range(tmp_path, monkeypatch, entry):
    key, version = Ed25519PrivateKey.generate(), "1.2.3"
    monkeypatch.setattr(client.build_client, "runtime_hash", lambda _: RUNTIME)

    def check(generation):
        write_files(tmp_path / "client", {"RUNTIME_VERSION": str(generation).encode()})
        if entry == "checkout":
            return client.runtime_identity(tmp_path)[0]
        if entry == "plan":
            return assets.runtime_plan(GitHub(), version, None, public(key), generation, RUNTIME)["runtime"]
        data = signed(key, version, version, runtime=generation)
        if entry == "manifest":
            return assets.verify_core(data, version, public(key))["runtime"]
        if entry == "local":
            # True == 1 in Python, but the caller's expected generation must also be an integer.
            write_files(tmp_path / "core", signed(key, version, version, runtime=int(generation)))
            return assets.local_core(tmp_path / "core", version, public(key), generation, RUNTIME)["runtime"]
        write_files(tmp_path / "core", data)
        binary = tmp_path / "node/bin" / adapter.NODE
        write_files(binary.parent, {binary.name: b"fixture"})
        atomic_json(binary.parent / "manifest.json", {"version": "1.0.0", "features": ["desktop.user", "client.core"],
                                                    "binaries": {binary.name: assets.metadata(binary)}})
        files = build.tree_files(tmp_path)
        request = {**native.MAC_POLICY, "target": native.MAC, "version": version, "files": files, "nodeVersion": "1.0.0",
                   "sourceFingerprint": RUNTIME, "publicCommit": "c" * 40}
        adapter.check_request(request, tmp_path, {*files, "request.json"})
        return generation

    for generation in (1, 2**31 - 1):
        assert check(generation) == generation
    for generation in (2**31, 0, -1, True):
        with pytest.raises(ValueError if entry == "mac" else ReleaseError):
            check(generation)


def test_runtime_plan_follows_the_last_signed_core_to_its_installer_release():
    github, key = GitHub(), Ed25519PrivateKey.generate()
    expected = "1.2.0"
    github.add("client-v1.1.0", signed_runtime(key, "1.1.0"), full=True)
    github.add("client-v1.1.1", signed(key, "1.1.1", "1.1.0"))
    plan = lambda previous, digest=RUNTIME: assets.runtime_plan(github, expected, previous, public(key), 1, digest)  # noqa: E731
    assert plan(None)["runtimeVersion"] == expected
    assert plan("1.2.0-rc.1")["runtimeVersion"] == expected  # first stable, no rc installer for stable users
    assert plan("1.1.1", "b" * 64)["runtimeVersion"] == expected
    assert not github.heads
    assert plan("1.1.1")["runtimeVersion"] == "1.1.0"
    assert len(set(github.heads)) == 10
    notes = assets.installer_notes("Release notes", github.repository, "1.1.0")
    assert all(url in notes for url in github.heads if not url.endswith(INDEX))
    assert "OBd-1.1.0-linux-x86_64.AppImage" in notes and "OBd-1.1.0-linux-aarch64.rpm" in notes


@pytest.mark.parametrize("cause", ["draft", "missing", "wrong-tag", "moved-tag", "wrong-url", "signature", "different-hash", "cross-reference"])
def test_bad_installer_reference_cannot_be_reused(cause):
    github, key = GitHub(), Ed25519PrivateKey.generate()
    base = "1.0.0"
    previous = "1.1.0"
    digest = "c" * 64 if cause == "different-hash" else RUNTIME
    blobs = signed(key, base, "0.9.0") if cause == "cross-reference" else signed_runtime(key, base, digest=digest)
    row = github.add("client-v" + base, blobs, full=cause != "cross-reference")
    github.add("client-v" + previous, signed(key, previous, base))
    if cause == "draft":
        row["draft"] = True
    elif cause == "missing":
        row["assets"].pop()
    elif cause == "wrong-tag":
        row["tag_name"] = "node-v1.0.0"
    elif cause == "moved-tag":
        row["target_commitish"] = "e" * 40
    elif cause == "wrong-url":
        row["assets"][-1]["browser_download_url"] = "https://example.invalid/untrusted"
    elif cause == "signature":
        github.blobs[row["assets"][2]["id"]] = b"changed"
    with pytest.raises(ReleaseError):
        assets.runtime_plan(github, "1.2.0", previous, public(key), 1, RUNTIME)


@pytest.mark.parametrize("previous", ["1.0.0", "1.0.1"])
def test_unsigned_runtime_never_becomes_an_automatic_baseline(previous):
    key, github = Ed25519PrivateKey.generate(), GitHub()
    # The old 11-file shape is also what remains if *both* new files were removed.
    # Either way the next release must supply a fresh signed runtime, not an ASAR reference.
    github.add("client-v1.0.0", signed(key, "1.0.0", "1.0.0"), full=True)
    github.add("client-v1.0.1", signed(key, "1.0.1", "1.0.0"))
    plan = assets.runtime_plan(github, "1.1.0", previous, public(key), 1, RUNTIME)
    assert plan["runtimeVersion"] == "1.1.0" and "baseline" not in plan and not github.heads


def test_installer_index_exact_bytes_and_metadata_gate_reuse():
    key, version = Ed25519PrivateKey.generate(), "1.0.0"
    data = signed_runtime(key, version)
    core, files = json.loads(data["manifest.json"]), json.loads(data[INDEX[0]])["files"]

    def plan(changes, *, remove=None, replace_binary=False):
        github = GitHub()
        blobs = {**data, **changes}
        if remove:
            del blobs[remove]
        release = github.add("client-v" + version, blobs, full=True)
        if replace_binary:
            release["assets"][-1]["digest"] = "sha256:" + "f" * 64
        return assets.runtime_plan(github, "1.1.0", version, public(key), 1, RUNTIME)

    baseline = plan({})["baseline"]
    assert set(INDEX) <= set(baseline["assets"])
    for name in INDEX:
        with pytest.raises(ReleaseError):
            plan({}, remove=name)
    with pytest.raises(ReleaseError):
        plan({}, replace_binary=True)
    for changed in ({INDEX[0]: data[INDEX[0]].rstrip()}, {INDEX[1]: b" " + data[INDEX[1]]},
                    index_bytes(Ed25519PrivateKey.generate(), core, files)):
        with pytest.raises(ReleaseError):
            plan(changed)
    for patch in ({"extra": 1}, {"kind": "core"}, {"schema": True}, {"keyId": "d" * 64}, {"runtime": True},
                  {"version": "1.0.1"}, {"coreSha256": RUNTIME}, {"runtimeHash": "e" * 64}):
        with pytest.raises(ReleaseError):
            plan(index_bytes(key, core, files, **patch))
    for bad in ({}, {"mac-arm64.dmg": files["mac-arm64.dmg"]}, {**files, "extra": {}},
                *({**files, "mac-arm64.dmg": {**files["mac-arm64.dmg"], **change}}
                  for change in ({"bytes": 10.0 * (1 << 20)}, {"bytes": 2 << 20}, {"bytes": 512 * (1 << 20) + 1},
                                 {"sha256": RUNTIME}, {"sha256": "A" * 64}, {"url": "https://invalid.example"}))):
        with pytest.raises(ReleaseError):
            plan(index_bytes(key, core, bad))
    for bad_raw in (data[INDEX[0]].replace(b'{"schema":', b'{"schema":1,"schema":'), data[INDEX[0]].ljust(8193)):
        with pytest.raises(ReleaseError):
            plan({INDEX[0]: bad_raw, INDEX[1]: base64.b64encode(key.sign(bad_raw))})


def test_offline_full_release_cannot_downgrade_or_swap_valid_header(tmp_path):
    key, version = Ed25519PrivateKey.generate(), "1.2.3"
    write_files(tmp_path, signed(key, version, version))
    for name in assets.installer_names(version):
        make_installer(tmp_path / name)
    args = (tmp_path, version, public(key), 1, RUNTIME, version)
    with pytest.raises(ReleaseError):
        assets.local_bundle(*args)
    files = {name.removeprefix(f"OBd-{version}-"): assets.metadata(tmp_path / name) for name in assets.installer_names(version)}
    index = index_bytes(key, load(tmp_path / "manifest.json"), files)
    write_files(tmp_path, index)
    assert len(assets.local_bundle(*args)) == 13
    (tmp_path / INDEX[1]).write_bytes(b"invalid")
    with pytest.raises(ReleaseError):
        assets.local_bundle(*args)
    write_files(tmp_path, index)
    with (tmp_path / f"OBd-{version}-mac-arm64.dmg").open("r+b") as f:
        f.write(b"valid DMG trailer, different bytes")
    with pytest.raises(ReleaseError):
        assets.local_bundle(*args)


def test_offline_verify_both_shapes_rejects_extra_missing_and_mixed_runtime(tmp_path, monkeypatch, capsys):
    key = Ed25519PrivateKey.generate()
    write_files(tmp_path / "app/update", {"client_key.py": b"RELEASE_KEY = '" + base64.b64encode(public(key)) + b"'\n"})
    monkeypatch.setattr(client, "runtime_identity", lambda _: (1, RUNTIME))
    directory, base = tmp_path / "assets", tmp_path / "baseline"
    write_files(directory, signed(key, "2.1.0", "2.0.0"))
    write_files(base, signed(key, "2.0.0", "2.0.0"))
    for name in assets.installer_names("2.0.0"):
        make_installer(base / name)
    files = {name.removeprefix("OBd-2.0.0-"): assets.metadata(base / name) for name in assets.installer_names("2.0.0")}
    write_files(base, index_bytes(key, load(base / "manifest.json"), files))
    assert len(client.verify(tmp_path, "2.0.0", base)["assets"]) == 13
    args = ["--repo", str(tmp_path), "client", "verify", "2.1.0", "--assets", str(directory)]
    assert release.main(args) == 1
    assert release.main([*args, "--runtime-assets", str(base)]) == 0
    assert len(json.loads(capsys.readouterr().out)["assets"]) == 3
    assert not (tmp_path / ".release-runs").exists()
    (directory / "extra.txt").write_text("unexpected")
    with pytest.raises(ReleaseError):
        client.verify(tmp_path, "2.1.0", directory, base)
    (directory / "extra.txt").unlink()
    write_files(base, signed(key, "2.0.0", "2.0.0", runtimeHash="c" * 64))
    with pytest.raises(ReleaseError, match="runtime"):
        client.verify(tmp_path, "2.1.0", directory, base)


@pytest.mark.parametrize("missing", [("desktop.user", "client.core"), ("desktop.user",), ("client.core",)])
def test_controller_compatible_node_without_obd_features_is_rejected(tmp_path, missing):
    github = GitHub()
    files = {name: name.encode() for name in node_release.BINARIES}
    write_files(tmp_path, files)
    protocol, controller = native.node_compat.requirements(ROOT)
    # node-v1.7.0 satisfies the ordinary controller requirements but lacks both OBd features.
    features = [*controller, *(f for f in ("desktop.user", "client.core") if f not in missing)]
    manifest = node_release.manifest(tmp_path, "1.7.0", protocol[1], "go", protocol_min=protocol[0], features=features)
    assert not native.node_compat.problem(manifest, protocol, controller)
    files["manifest.json"] = json.dumps(manifest).encode()
    github.add("node-v1.7.0", files)
    for version in (None, "1.7.0"):  # automatic choice and explicit/resumed pin
        with pytest.raises(ReleaseError, match="incompatible with OBd") as exc:
            native.pin_node(github, ROOT, version)
        assert all(feature in str(exc.value) for feature in missing)


def test_installer_dependencies_are_checked_before_freezing_either_main(tmp_path, monkeypatch):
    github = GitHub()
    value = {"version": "1.2.3", "repository": github.repository, "notes": "说明\n"}
    monkeypatch.setattr(client, "signing_path", lambda _: "/only-a-fixture")
    monkeypatch.setattr(client, "runtime_identity", lambda _: (1, RUNTIME))
    monkeypatch.setattr(assets, "public_key", lambda _: b"r" * 32)
    monkeypatch.setattr(native.node_compat, "requirements", lambda _: ((1, 1), ("exec.shell",)))
    files = {name: name.encode() for name in node_release.BINARIES}
    write_files(tmp_path, files)

    def add_node(version, extra=()):
        manifest = node_release.manifest(tmp_path, version, 1, "go", protocol_min=1, features=["exec.shell", *extra])
        github.add("node-v" + version, {**files, "manifest.json": json.dumps(manifest).encode()})

    add_node("1.7.0")
    run = client.ClientRunner(tmp_path, tmp_path, value, github=github)
    with pytest.raises(ReleaseError, match="--with-installers"):
        run.preflight()
    assert "publicBase" not in value and value["clientPlan"]["installerPlatforms"] == list(assets.INSTALLERS)
    client.configure(value, release.parser().parse_args(["client", "resume", RUN, "--with-installers"]), tmp_path)
    with pytest.raises(ReleaseError, match="incompatible with OBd"):
        run.preflight()
    assert not {"nodePin", "publicBase", "commitIntent", "candidate"}.intersection(value)
    add_node("1.7.1", native.CLIENT_NODE_FEATURES)
    with pytest.raises(ReleaseError, match="eight installers"):
        run.preflight()
    assert "publicBase" not in value
    value["macBuilder"] = {"publicKey": base64.b64encode(b"m" * 32).decode()}
    # A node release may have advanced main between the failed preflight and resume.
    api = github.api
    github.api = lambda path, **kw: {"object": {"sha": "b" * 40}} if path == "/git/ref/heads/main" else api(path, **kw)
    run.preflight()
    saved = load(tmp_path / "state.json")
    assert saved["publicBase"] == "b" * 40 and saved["nodePin"]["version"] == "1.7.1"
    # The frozen source must check the exact preflight identity again, not silently switch releases.
    value["candidate"] = {"sourceFingerprint": RUNTIME}
    run.public, run.generation, run.digest = b"r" * 32, 1, RUNTIME
    github.releases["node-v1.7.1"]["id"] += 1
    with pytest.raises(ReleaseError, match="Pinned node release changed"):
        run._plan()


def test_client_node_argument_is_correctable_only_before_verified_pin(tmp_path):
    args = SimpleNamespace(node_version="1.7.1", mac_builder=None, mac_public_key=None)
    value = {"nodeVersion": "1.7.0"}  # older runs persisted the request even if pin_node failed
    native.configure(value, args, tmp_path)
    assert value["nodeVersion"] == "1.7.1"
    value["nodePin"] = {"version": "1.7.1"}
    native.configure(value, args, tmp_path)
    args.node_version = "1.7.2"
    with pytest.raises(ReleaseError, match="pinned"):
        native.configure(value, args, tmp_path)
    assert value["nodeVersion"] == "1.7.1"


def test_core_only_preflight_needs_no_node_or_mac(tmp_path, monkeypatch):
    github, key = GitHub(), Ed25519PrivateKey.generate()
    github.add("client-v1.2.2", signed_runtime(key, "1.2.2"), full=True)
    value = {"version": "1.2.3", "repository": github.repository, "notes": "说明\n"}
    monkeypatch.setattr(client, "signing_path", lambda _: "/only-a-fixture")
    monkeypatch.setattr(client, "runtime_identity", lambda _: (1, RUNTIME))
    monkeypatch.setattr(assets, "public_key", lambda _: public(key))
    value["files"] = ["client/pair/install.ps1", "client/src/main.cjs"]
    client.ClientRunner(tmp_path, tmp_path, value, github=github).preflight()
    assert len(set(github.heads)) == 10 and "nodePin" not in value
    assert value["previousClientVersion"] == "1.2.2"
    plan = value["clientPlan"]
    assert plan["action"] == "core-only" and plan["assets"] == list(assets.CORE) and not plan["installerPlatforms"]
    assert plan["reviewedFiles"]["client/pair/install.ps1"]["platforms"] == ["windows-amd64"]
    assert plan["reviewedFiles"]["client/src/main.cjs"]["scope"] == "core"
    value["runtimePlan"] = {"runtimeVersion": "1.2.2"}
    with pytest.raises(ReleaseError, match="frozen core-only"):
        client.configure(value, release.parser().parse_args(["client", "resume", RUN, "--with-installers"]), tmp_path)


def test_node_is_pinned_stable_and_every_binary_is_checked(tmp_path, monkeypatch):
    github = GitHub()
    monkeypatch.setattr(native.node_compat, "requirements", lambda _: ((1, 1), ("exec.shell",)))
    linux = b"\x7fELF\x02\x01" + bytes(12)
    files = dict(zip(node_release.BINARIES, (linux + b"\x3e\x00", linux + b"\xb7\x00", b"\xcf\xfa\xed\xfe\x0c\x00\x00\x01",
                    b"MZ" + bytes(58) + struct.pack("<I", 64) + b"PE\0\0\x64\x86"), strict=True))
    write_files(tmp_path, files)
    m = node_release.manifest(tmp_path, "1.0.0", 1, "go version go1.24.4", protocol_min=1,
                              features=["exec.shell", "desktop.user", "client.core"])
    files["manifest.json"] = json.dumps(m).encode()
    github.add("node-v1.0.0", files)
    github.add("node-v1.1.0-rc.1", {})
    pin, assets_by_name, raw = native.pin_node(github, tmp_path)
    assert pin["version"] == "1.0.0"
    native.download_node(github, tmp_path / "staged", pin, assets_by_name, raw)
    with pytest.raises(ReleaseError):
        native.pin_node(github, tmp_path, "1.1.0-rc.1")
    with pytest.raises(ReleaseError):
        native.pin_node(github, tmp_path, "1.0.1-dev.1")
    github.blobs[1] = b"bad" + files[node_release.BINARIES[0]][3:]
    with pytest.raises(ReleaseError):
        native.download_node(github, tmp_path / "tampered", pin, assets_by_name, raw)


@pytest.mark.parametrize("arch", ["amd64", "arm64"])
def test_linux_node_cache_requires_execute_bits_even_if_digest_matches(tmp_path, arch):
    run = client.ClientRunner(tmp_path, tmp_path, {}, github=GitHub())
    run.work = tmp_path / "build"
    run.work.mkdir()
    binary = node_release.binary_name("linux-" + arch)
    calls = []

    def download(root, out):
        calls.append("download")
        write_files(out, {binary: b"node"})
        (out / binary).chmod(0o755)
        return {binary: assets.metadata(out / binary)}

    stage = ("client-node", {"version": "1.0.0"}, (binary,), download)
    accepted = run._stage(*stage)
    path = run.work / "client-node" / binary
    path.chmod(0o644)
    assert run._stage(*stage) == accepted and len(calls) == 2
    assert path.stat().st_mode & 0o111 == 0o111
    run.value["publicationIntent"] = {"commit": "a" * 40}
    path.chmod(0o644)
    with pytest.raises(ReleaseError, match="Cannot rebuild"):
        run._stage(*stage)
    path.chmod(0o755)
    assert run._stage(*stage) == accepted and len(calls) == 2


def test_linux_payload_modes_checked_after_unpack_and_on_legacy_cache(tmp_path):
    version = "1.2.3"
    root = tmp_path / "client"
    write_files(root / "pair", {"install.sh": b"pair"})
    (root / "extension").mkdir()
    mode = 0o644

    def unpack(args, label, *, cwd, env):
        if label.startswith("client-launcher-"):
            return
        assert label.startswith("client-unpack-linux-")
        package = Path(cwd) / ("opt/OpenBear Desktop" if args[6].suffix != ".AppImage" else "")
        write_files(package, {"openbear-desktop": b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00"})
        (package / "openbear-desktop").chmod(0o755)
        write_files(package / "resources", {"app.asar": b"launcher"})
        write_files(package / "resources/pair", {"install.sh": b"pair"})
        write_files(package / "resources/node", {"openbear-node": b"node"})
        (package / "resources/node/openbear-node").chmod(mode)

    for name in assets.installer_names(version, "linux-amd64"):
        args = (unpack, {}, root, tmp_path / name, "linux-amd64", version, {}, {}, {"bytes": 4, "sha256": sha(b"node")})
        mode = 0o644
        with pytest.raises(ReleaseError, match="executable"):
            native.inspect_native(*args)
        mode = 0o755
        native.inspect_native(*args)

    # Old cache records attest the bytes but not the unpacked mode. Recheck in
    # place, even after publication began; do not force a rebuild to upgrade them.
    run = client.ClientRunner(tmp_path, tmp_path, {"version": version}, github=GitHub(), command=unpack)
    run.work = tmp_path / "build"
    stage, names = "client-native", assets.installer_names(version)[:-1]
    write_files(run.work / stage, {name: name.encode() for name in names})
    accepted = {name: assets.metadata(run.work / stage / name) for name in names}
    run.state.execute(stage, {}, lambda: {"ok": True, "assets": accepted})
    run.value["publicationIntent"] = {"assets": accepted}
    mode = 0o644
    with pytest.raises(ReleaseError, match="Cannot rebuild"):
        run._stage(stage, {}, names, None)
    mode = 0o755
    assert run._stage(stage, {}, names, None) == accepted


def test_mac_attestation_binds_request_bytes_result_and_verification(tmp_path, monkeypatch):
    key = Ed25519PrivateKey.generate()
    encoded = base64.b64encode(public(key)).decode()
    name, = assets.installer_names("1.2.3", native.MAC)
    make_installer(tmp_path / name)
    receipt = {"schema": 2, "signingType": "adhoc", "requestSha256": RUNTIME, "name": name, "target": native.MAC,
               "smokeVersion": "1.2.3", "codesignVerified": True, "notarized": False, "payloadVerified": True,
               **assets.installer_metadata(tmp_path / name)}

    def attest(fields):
        data = json.dumps(fields).encode()
        write_files(tmp_path, {"receipt.json": data, "receipt.sig": base64.b64encode(key.sign(data))})

    attest(receipt)
    assert native.mac_receipt(tmp_path, RUNTIME, "1.2.3", encoded)[0] == name
    with pytest.raises(ReleaseError):
        native.mac_receipt(tmp_path, "c" * 64, "1.2.3", encoded)
    raw = (tmp_path / "receipt.json").read_bytes()
    (tmp_path / "receipt.json").write_bytes(raw + b" ")
    with pytest.raises(ReleaseError, match="signature"):
        native.mac_receipt(tmp_path, RUNTIME, "1.2.3", encoded)
    for patch in ({"schema": 1}, {"signingType": "developer-id"}, {"signingType": "unsigned"}, {"teamId": "other"},
                  {"notarized": True}, {"notarized": 0}, {"codesignVerified": False}, {"payloadVerified": False},
                  {"requestSha256": "b" * 64}, {"sha256": "d" * 64}, {"smokeVersion": "1.2.2"}):
        attest({**receipt, **patch})
        with pytest.raises(ReleaseError, match="attestation"):
            native.mac_receipt(tmp_path, RUNTIME, "1.2.3", encoded)
    attest(receipt)
    with (tmp_path / name).open("r+b") as stream:
        stream.write(b"altered")
    with pytest.raises(ReleaseError, match="attestation"):
        native.mac_receipt(tmp_path, RUNTIME, "1.2.3", encoded)
    for name in ("GH_TOKEN", "GITHUB_TOKEN", client.SIGNING_ENV, "OBD_ADHOC", "SSH_AUTH_SOCK", "NODE_OPTIONS"):
        monkeypatch.setenv(name, "fixture-only")
        assert name not in client.build_environment(tmp_path / "home")
    assert client.SIGNING_ENV not in clean_environment()


def test_only_reviewed_mac_adapter_and_public_key_can_be_pinned(tmp_path):
    adapter = tmp_path / "adapter"
    adapter.write_text("fixture executable, not invoked")
    adapter.chmod(0o700)
    key = tmp_path / "adapter.pub"
    key.write_bytes(base64.b64encode(public(Ed25519PrivateKey.generate())))
    args = SimpleNamespace(node_version="1.0.0", mac_builder=str(adapter), mac_public_key=str(key))
    value = {}
    native.configure(value, args, tmp_path / "repo")
    adapter.write_text("changed")
    with pytest.raises(ReleaseError, match="pinned"):
        native.configure(value, args, tmp_path / "repo")
    args.node_version = "1.0.1-beta.1"
    with pytest.raises(ReleaseError, match="stable"):
        native.configure({}, args, tmp_path / "repo")


@pytest.mark.parametrize("case", ["stale-acceptance", "core-only"])
def test_release_signer_checks_factory_and_acceptance_before_loading_key(tmp_path, monkeypatch, case):
    key, version = Ed25519PrivateKey.generate(), "1.2.3"
    fixture_checkout(tmp_path, version, key)
    tool = client.build_client
    monkeypatch.setattr(tool, "ROOT", tmp_path)
    monkeypatch.setattr(tool, "runtime_hash", lambda _: RUNTIME)
    monkeypatch.setattr(tool, "signing_key", lambda _: pytest.fail("reached signer"))
    folder = tmp_path / "accepted"
    write_files(folder, signed(key, version, "1.2.2" if case == "core-only" else version))
    for name in assets.installer_names(version):
        make_installer(folder / name)
    prior = sha(tool.json_bytes({p.name: assets.metadata(p) for p in folder.iterdir()}))
    if case == "stale-acceptance":
        with (folder / f"OBd-{version}-mac-arm64.dmg").open("r+b") as out:
            out.write(b"changed after acceptance")
    with pytest.raises((ValueError, ReleaseError)):
        tool.sign_release_installers(tmp_path, version, 1, prior)
    assert not (tmp_path / INDEX[0]).exists()


@pytest.mark.parametrize("refresh", [False, True])
def test_full_runtime_requires_adapter_and_all_eight_before_materializing(tmp_path, monkeypatch, refresh):
    github = GitHub()
    key, adapter_key = Ed25519PrivateKey.generate(), Ed25519PrivateKey.generate()
    version = "1.2.3"
    calls = Counter()
    previous = "1.2.2" if refresh else None
    if previous:
        github.add("client-v" + previous, signed_runtime(key, previous), full=True)
    value = {"version": version, "previousClientVersion": previous, "repository": github.repository, "notes": "说明\n",
             "candidate": {"version": version, "sourceFingerprint": RUNTIME, "publicCommit": "a" * 40, "files": {}}}
    args = release.parser().parse_args(["client", "start", version, "--notes", "unused", "--files", "--with-installers"])
    client.configure(value, args, tmp_path)
    monkeypatch.setattr(candidate, "source_matches", lambda *_: True)
    monkeypatch.setattr(native, "pin_node", lambda *_: ({"version": "1.0.0"}, {"manifest.json": {}}, b"{}"))
    secret = tmp_path / "fixture-only.pem"
    secret.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    secret.chmod(0o600)
    value["python"] = sys.executable
    monkeypatch.setenv(client.SIGNING_ENV, str(secret))
    monkeypatch.setattr(native, "copy_inputs", lambda src, candidate, root: fixture_checkout(root, version, key))
    monkeypatch.setattr(client.build_client, "runtime_hash", lambda _: RUNTIME)

    class Command(Commands):
        def __call__(self, args, label, *, cwd, env):
            calls["index"] += 1
            assert label == "client-sign-installers" and args[2:4] == ["scripts/build_client.py", "--release"]
            assert env[client.SIGNING_ENV] == str(secret) and str(secret) not in str(args)
            assert not {"GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK"}.intersection(env)
            with monkeypatch.context() as patch:
                patch.setattr(client.build_client, "ROOT", cwd)
                patch.setattr(sys, "argv", list(map(str, args[2:])))
                client.build_client.main()

    class Runner(client.ClientRunner):
        def _check_inputs(self, root, names):
            pass

        def _core(self, root, out):
            calls["core"] += 1
            write_files(out, signed(key, version, version))
            return {f: assets.metadata(out / f) for f in assets.CORE}

        def _node(self, root, out):
            write_files(out, {"manifest.json": b"{}"})
            return {"manifest.json": assets.metadata(out / "manifest.json")}

        def _native(self, root, out):
            calls["local"] += 1
            for name in assets.installer_names(version)[:-1]:
                make_installer(out / name)
            return {p.name: assets.installer_metadata(p) for p in out.iterdir()}

        def _mac(self, root, out):
            calls["mac"] += 1
            write_files(tmp_path / "results/client-mac", {"receipt.json": b"{}"})
            if calls["mac"] == 1:
                return {}  # a successful process with no DMG must not pass
            name, = assets.installer_names(version, native.MAC)
            make_installer(out / name)
            return {name: assets.installer_metadata(out / name)}

    runner = Runner(tmp_path / "repo", tmp_path, value, github=github, command=Command(tmp_path))
    runner.public, runner.generation, runner.digest = public(key), 1, RUNTIME
    with pytest.raises(ReleaseError, match="eight installers"):
        runner.build_assets()
    assert not calls
    value["macBuilder"] = {"publicKey": base64.b64encode(public(adapter_key)).decode()}
    with pytest.raises(ReleaseError, match="client-mac"):
        runner.build_assets()
    assert not (tmp_path / "assets").exists()
    accepted = runner.build_assets()["assets"]
    assert tuple(accepted) == runner.assets == assets.CORE + assets.installer_names(version) + INDEX
    assert value["clientPlan"]["action"] == ("refresh-installers" if refresh else "new-runtime")
    assert value["runtimePlan"]["runtimeHash"] == RUNTIME and value["runtimePlan"]["runtimeVersion"] == version
    assert calls == {"core": 1, "local": 1, "mac": 2, "index": 1}
    assert len(list((tmp_path / "assets").iterdir())) == 13
    index = load(tmp_path / "assets/installers.json")
    assert index["files"] == {f.removeprefix(f"OBd-{version}-"): accepted[f] for f in assets.installer_names(version)}
    assert index["coreSha256"] == accepted["core.asar"]["sha256"]
    assert str(secret) not in (tmp_path / "state.json").read_text()
    sig = tmp_path / "build/client-index/installers.sig"
    sig.write_bytes(b"broken before promotion")
    assert runner.build_assets()["assets"] == accepted and calls["index"] == 2
    value["publicationIntent"] = {"commit": "a" * 40, "assets": accepted}
    original = sig.read_bytes()
    sig.unlink()
    with pytest.raises(ReleaseError, match="Cannot rebuild"):
        runner.build_assets()
    sig.write_bytes(original)
    monkeypatch.delenv(client.SIGNING_ENV)
    assert runner.build_assets()["assets"] == accepted and calls["index"] == 2
    assert calls["local"] == 1 and calls["mac"] == 2 and calls["core"] == 1
    value["publicationIntent"]["assets"] = {name: item for name, item in accepted.items() if name not in INDEX}
    with pytest.raises(ReleaseError):
        runner.build_assets()
    value["publicationIntent"]["assets"] = accepted
    (tmp_path / "assets/core.asar").write_bytes(b"broken")
    with pytest.raises(ReleaseError, match="Cannot rebuild"):
        runner.build_assets()


@pytest.mark.parametrize("legacy", [False, True])
def test_publication_only_reuses_the_last_accepted_mac_evidence(tmp_path, legacy):
    stage, dmg = "client-mac", "fixture.dmg"
    receipt = tmp_path / "results" / stage / "receipt.sig"
    inputs = {"candidate": RUNTIME, "policy": native.MAC_POLICY}
    work = tmp_path / "build"
    work.mkdir()

    def runner(value):
        run = client.ClientRunner(tmp_path, tmp_path, value, github=GitHub())
        run.work = work
        return run

    def build_once(root, out):
        write_files(out, {dmg: b"accepted payload"})
        write_files(receipt.parent, {receipt.name: b"accepted signature"})
        return {dmg: assets.metadata(out / dmg)}

    accepted = runner({})._stage(stage, inputs, (dmg,), build_once)
    state = tmp_path / "state.json"
    value = load(state)
    record = value["stages"][stage]
    value["publicationIntent"] = {"assets": accepted}
    if legacy:
        paused = {"status": "paused", "fingerprint": record["fingerprint"], "startedAt": time.time(),
                  "error": "ReleaseError: Cannot rebuild after publication has started; restore accepted evidence"}
        value["attempts"] = {stage: [record, paused]}
        value["stages"][stage] = paused
    atomic_json(state, value)

    def resume(request=inputs):
        return runner(load(state))._stage(stage, request, (dmg,), lambda *_: pytest.fail("must not rebuild"))

    receipt.unlink()
    with pytest.raises(ReleaseError, match="Cannot rebuild") as error:
        resume()
    assert error.value.code == 2
    if not legacy:
        assert load(state)["stages"][stage] == record
    receipt.write_bytes(b"substituted signature")
    with pytest.raises(ReleaseError, match="Cannot rebuild"):
        resume()
    receipt.write_bytes(b"accepted signature")
    with pytest.raises(ReleaseError, match="Cannot rebuild"):
        resume({"candidate": "changed"})
    (work / stage / dmg).write_bytes(b"replaced payload")
    with pytest.raises(ReleaseError, match="Cannot rebuild"):
        resume()
    (work / stage / dmg).write_bytes(b"accepted payload")
    assert resume() == accepted
    restored = load(state)["stages"][stage]
    assert restored["status"] == "passed" and restored["result"] == record["result"]


def test_core_only_run_signs_once_reconciles_promotion_then_starts_next_dev(tmp_path, monkeypatch):
    key, github, calls = Ed25519PrivateKey.generate(), GitHub(), Counter()
    github.add("client-v1.2.2", signed_runtime(key, "1.2.2"), full=True)
    directory = tmp_path / RUN
    directory.mkdir()
    version = "1.2.3-beta.1"
    value = {"kind": "client", "runId": RUN, "createdAt": time.time(), "python": sys.executable,
             "version": version, "repository": github.repository, "notes": "说明\n", "startsDevelopment": True,
             "candidate": {"version": version, "sourceFingerprint": RUNTIME, "publicCommit": "a" * 40, "files": {}}}
    monkeypatch.setattr(candidate, "freeze", lambda *args: None)
    monkeypatch.setattr(candidate, "export", lambda *args, **kwargs: {"ok": True})
    monkeypatch.setattr(candidate, "source_matches", lambda *_: True)
    monkeypatch.setattr(candidate, "assert_local", lambda *_: calls.update(["assert"]))
    monkeypatch.setattr(client, "signing_path", lambda _: "/only-a-fixture")

    class Command(Commands):
        def __call__(self, args, label, *, cwd, env):
            calls[label] += 1
            assert "GH_TOKEN" not in env
            if label == "client-sign":
                out = args[args.index("--output") + 1]
                assert out.is_absolute() and not list(out.iterdir())
                assert "--release" in args and "--runtime" not in args and args[-2:] == ["--runtime-version", "1.2.2"]
                assert env[client.SIGNING_ENV] == "/only-a-fixture"
                write_files(out, signed(key, version, "1.2.2"))
            else:
                assert label == "client-test" and client.SIGNING_ENV not in env

    class Runner(client.ClientRunner):
        def check_source(self):
            self.public, self.generation, self.digest = public(key), 1, RUNTIME

        def _workspace(self, root):
            return [], {}

        def _check_inputs(self, root, names):
            pass

        def push_candidate(self):
            assert calls["assert"] and calls["client-sign"]

    def publish(directory_, state, command, gh, **kwargs):
        calls["publish"] += 1
        assert kwargs["tag"] == "client-v" + version and kwargs["latest"] is False and kwargs["prerelease"] is True
        assert tuple(kwargs["assets"]) == assets.CORE
        assert state.value["notes"].count("### OBd 安装包") == 1
        if calls["publish"] == 1:
            raise ReleaseError("unknown promotion result")
        return {"ok": True, "url": "https://example.invalid/fixture"}

    def develop(repo, state, command, versioning):
        calls["develop"] += 1
        assert versioning is client.VERSIONING and state.value["published"]
        if calls["develop"] == 1:
            raise ReleaseError("uncommitted version changes", code=2)
        state.value["development"] = {"version": versions.versioning.next_dev(state.value["version"])}
        return state.value["development"]

    monkeypatch.setattr(client, "publish", publish)
    monkeypatch.setattr(candidate, "start_development", develop)
    with pytest.raises(ReleaseError, match="unknown promotion"):
        Runner(tmp_path, directory, value, github=github, command=Command(directory)).run()
    with pytest.raises(ReleaseError, match="uncommitted version changes"):
        Runner(tmp_path, directory, load(directory / "state.json"), github=github, command=Command(directory)).run()
    assert release.outcome(directory, load(directory / "state.json"))["state"] == "paused"
    for _ in range(2):
        resumed = Runner(tmp_path, directory, load(directory / "state.json"), github=github, command=Command(directory))
        resumed.run()
    assert resumed.value["development"]["version"] == "1.2.4-dev.1"
    assert calls == {"client-sign": 1, "client-test": 1, "publish": 2, "develop": 2, "assert": 2}
    assert not (directory / "build").exists() and len(list((directory / "assets").iterdir())) == 3
    assert "/only-a-fixture" not in (directory / "state.json").read_text()


def test_mac_codesign_requires_adhoc_no_team_and_hardened_bundle(monkeypatch):
    details = (b"Identifier=de.openbear.desktop\nCodeDirectory v=20500 flags=0x10002(adhoc,runtime)\n"
               b"Signature=adhoc\nTeamIdentifier=not set\n")
    result = SimpleNamespace(returncode=0, stdout=details)
    monkeypatch.setattr(adapter, "signature_details", lambda _: result)
    adapter.verify_adhoc(Path("fixture.app"), main=True)
    for changed in (details + b"Authority=Developer ID Application: fixture\n", details + b"TeamIdentifier=OTHER\n",
                    details.replace(b"not set", b"OTHER"), details.replace(b"Signature=adhoc", b"Signature size=1000"),
                    details.replace(b"de.openbear.desktop", b"other"), details.replace(b",runtime", b"")):
        result.stdout = changed
        with pytest.raises(ValueError):
            adapter.verify_adhoc(Path("fixture.app"), main=True)
    result.stdout, result.returncode = details, 1
    with pytest.raises(ValueError):
        adapter.verify_adhoc(Path("fixture.app"))


def test_mac_worker_checks_policy_and_requires_observed_version_before_attesting(tmp_path, monkeypatch):
    version = "1.2.3-beta.1"
    receipt_key, release_key = Ed25519PrivateKey.generate(), Ed25519PrivateKey.generate()
    receipt_file = tmp_path / "receipt.key"
    receipt_file.write_bytes(b"stand-in; actual test key stays in memory")
    receipt_file.chmod(0o600)
    cfg = {"receiptKey": str(receipt_file), "releasePublicKey": base64.b64encode(public(release_key)).decode()}
    source = tmp_path / "in"
    write_files(source / "core", signed(release_key, version, version))
    write_files(source / "client", {"RUNTIME_VERSION": b"1\n"})
    binary = source / "node/bin" / adapter.NODE
    write_files(binary.parent, {binary.name: b"published node"})
    atomic_json(binary.parent / "manifest.json", {"version": "1.0.0", "features": ["desktop.user", "client.core"],
                                                "binaries": {binary.name: assets.metadata(binary)}})
    files = build.tree_files(source)
    request = {**native.MAC_POLICY, "target": native.MAC, "version": version, "files": files, "nodeVersion": "1.0.0",
               "sourceFingerprint": RUNTIME, "publicCommit": "c" * 40}
    atomic_json(source / "request.json", request)
    for patch in ({"schema": 1}, {"signingType": "developer-id"}, {"version": "1.2.3-dev.1"}, {"nodeVersion": "1.0.1"}):
        with pytest.raises(ValueError):
            adapter.check_request({**request, **patch}, source, {*files, "request.json"})
    payload, reply = io.BytesIO(), io.BytesIO()
    adapter.pack(source, [*files, "request.json"], payload)
    monkeypatch.setattr(adapter, "platform", SimpleNamespace(machine=lambda: "arm64"))
    monkeypatch.setattr(adapter, "sys", SimpleNamespace(platform="darwin", stdin=SimpleNamespace(buffer=payload),
                                                        stdout=SimpleNamespace(buffer=reply)))
    monkeypatch.setattr(adapter, "config", lambda: cfg)
    bad_env = {"CSC_LINK", "CSC_NAME", "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "OBD_ADHOC", "NODE_OPTIONS"}
    for name in bad_env:
        monkeypatch.setenv(name, "fixture-only")
    dmg, = assets.installer_names(version, native.MAC)

    def run(*args, cwd=None, env=None, payload=None, **kwargs):
        if args[:2] == ("node", "-e"):
            if payload is not None:
                return base64.b64encode(receipt_key.sign(payload))
            return b""
        assert env["CSC_IDENTITY_AUTO_DISCOVERY"] == "false" and not bad_env.intersection(env)
        if args[:2] == ("npm", "ci"):
            assert "--ignore-scripts" in args
        else:
            assert args == ("node", "scripts/pack.cjs", "darwin", "arm64")
            dest = cwd / "dist/darwin-arm64"
            dest.mkdir(parents=True)
            make_installer(dest / dmg)

    monkeypatch.setattr(adapter, "run", run)
    cfg["identity"] = "unrelated"
    with pytest.raises(ValueError, match="Only the receipt"):
        adapter.worker()
    del cfg["identity"]
    for observed in (None, "1.2.2", version):
        payload.seek(0)
        monkeypatch.setattr(adapter, "inspect_image", lambda *_: observed)
        if observed != version:
            with pytest.raises(ValueError, match="launch evidence"):
                adapter.worker()
            assert not reply.getvalue()
        else:
            adapter.worker()
    out = tmp_path / "out"
    reply.seek(0)
    adapter.unpack(reply, out, {dmg, "receipt.json", "receipt.sig"})
    assert native.mac_receipt(out, build.sha256(source / "request.json"), version,
                              base64.b64encode(public(receipt_key)))[0] == dmg


def test_mac_adapter_unpacks_the_pairing_node_as_executable_only(tmp_path):
    source, dest = tmp_path / 'inputs', tmp_path / 'unpacked'
    node = 'node/bin/' + adapter.NODE
    (source / 'node/bin').mkdir(parents=True)
    files = {node: b'published node', 'request.json': b'{}'}
    write_files(source, files)
    (source / node).chmod(0o755)
    (source / 'request.json').chmod(0o755)
    payload = io.BytesIO()
    adapter.pack(source, files, payload)
    payload.seek(0)
    assert adapter.unpack(payload, dest) == set(files)
    assert (dest / node).read_bytes() == files[node]
    assert (dest / node).stat().st_mode & 0o7777 == 0o755
    assert not (dest / 'request.json').stat().st_mode & 0o111


def test_mac_adapter_forwards_only_expected_files(tmp_path):
    source, output = tmp_path / 'inputs', tmp_path / 'output'
    output.mkdir()
    files = {'core/core.asar': b'core', 'core/manifest.json': b'{}', 'request.json': b'{}'}
    (source / 'core').mkdir(parents=True)
    write_files(source, files)
    payload = io.BytesIO()
    adapter.pack(source, files, payload)
    data = payload.getvalue()
    assert adapter.unpack(io.BytesIO(data), output, set(files)) == set(files)
    assert all((output / name).read_bytes() == contents for name, contents in files.items())
    with pytest.raises(ValueError, match='Unexpected adapter result'):
        adapter.unpack(io.BytesIO(data), tmp_path / 'other', {'receipt.json', 'receipt.sig'})
    with pytest.raises(ValueError, match='Incomplete adapter result'):
        adapter.unpack(io.BytesIO(data), tmp_path / 'incomplete', {*files, 'missing'})
