"""OBd runtime release only: pin a published node, inspect packages and attest the Mac build."""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

from . import build, node_compat, node_release, versions
from . import client_assets as assets
from .common import ReleaseError, atomic_json, fingerprint, sha

MAC = "darwin-arm64"
# An old worker must reject the request *before* it could use a Developer ID.
MAC_POLICY = {"schema": 2, "signingType": "adhoc"}
# Ordinary controller nodes need not support OBd pairing, desktop users or staged core updates.
CLIENT_NODE_FEATURES = ("desktop.user", "client.core")
LOCAL_TARGETS = {"windows-amd64": ("win32", "x64"), "linux-amd64": ("linux", "x64"), "linux-arm64": ("linux", "arm64")}
SIGNER_INPUTS = {"scripts/build_client.py", "app/versioning.py", "scripts/release_support/__init__.py",
                 "scripts/release_support/client_assets.py", "scripts/release_support/versions.py", "scripts/release_support/common.py"}


def configure(value, args, repo):
    """Pin explicitly reviewed options. Never persist a signing credential."""
    if args.node_version:
        node = versions.target(args.node_version, "Bundled node version")
        # nodeVersion alone is a request, also in runs saved before dependency preflight.
        pin = value.get("nodePin")
        if versions.prerelease(node) or (pin is not None and pin.get("version") != node):
            raise ReleaseError("Only one pinned stable node is allowed per client run")
        value["nodeVersion"] = node
    if args.mac_builder or args.mac_public_key:
        if not args.mac_builder or not args.mac_public_key:
            raise ReleaseError("Supply both --mac-builder and --mac-public-key")
        exe = Path(args.mac_builder)
        if (not exe.is_absolute() or exe.is_symlink() or not exe.is_file() or not os.access(exe, os.X_OK)
                or exe.resolve().is_relative_to(repo) or exe.stat().st_mode & 0o022):
            raise ReleaseError("The Mac builder must be a protected executable outside the checkout, with an absolute path")
        key_file = Path(args.mac_public_key)
        assets.regular(key_file, 128)
        public = assets.decode(key_file.read_bytes(), 32)
        pin = {"executable": str(exe.resolve()), "sha256": build.sha256(exe), "publicKey": base64.b64encode(public).decode()}
        if value.get("macBuilder", pin) != pin:
            raise ReleaseError("Cannot change a pinned Mac builder or attestation key during a run", code=2)
        value["macBuilder"] = pin


def pin_node(github, source: Path, version=None):
    if version is None:
        stable = [v for v in versions.published(github, node_release.TAG_PREFIX) if not versions.prerelease(v)]
        if not stable:
            raise ReleaseError("A published stable node is required for a new OBd runtime")
        version = stable[-1]
    if versions.prerelease(versions.target(version, "Bundled node version")):
        raise ReleaseError("An installer must not contain a prerelease node")
    files, pin = assets.release_files(github, node_release.TAG_PREFIX, version)
    if set(files) != set(node_release.ASSETS):
        raise ReleaseError("Expected the five assets of a published node release")
    raw = assets.download(github, files["manifest.json"], 128 << 10)
    manifest = assets.strict_object(raw)
    binaries = manifest.get("binaries")
    if (type(manifest.get("schema")) is not int or manifest["schema"] != 1 or manifest.get("version") != version
            or not isinstance(binaries, dict) or set(binaries) != set(node_release.BINARIES)):
        raise ReleaseError("Published node manifest is malformed")
    protocol, features = node_compat.requirements(source)
    problem = node_compat.problem(manifest, protocol, (*features, *CLIENT_NODE_FEATURES))
    if problem:
        raise ReleaseError(f"Published node {version} is incompatible with OBd: {problem}. "
                           "Publish a compatible stable node before building client installers.")
    for name, item in binaries.items():
        if (not isinstance(item, dict) or set(item) != {"bytes", "sha256"} or type(item.get("bytes")) is not int
                or item["bytes"] != files[name]["size"] or item["bytes"] > 64 << 20
                or not isinstance(item["sha256"], str) or not assets.SHA256.fullmatch(item["sha256"])
                or files[name].get("digest") not in {None, "sha256:" + item["sha256"]}):
            raise ReleaseError("Invalid manifest entry or changed node asset: " + name)
    return {**pin, "version": version, "manifestSha256": sha(raw), "binaries": binaries}, files, raw


def download_node(github, dest, pin, files, raw):
    dest.mkdir(parents=True)
    (dest / "manifest.json").write_bytes(raw)
    for name in node_release.BINARIES:
        data = assets.download(github, files[name], 64 << 20)
        if sha(data) != pin["binaries"][name]["sha256"]:
            raise ReleaseError("Node binary differs from its pinned manifest: " + name)
        (dest / name).write_bytes(data)
        (dest / name).chmod(0o755)
    node_release.check_binaries(dest)


def copy_inputs(source, candidate, dest, *, mac=False):
    """Only frozen files; no .git, controller checkout, npm cache, keys, local node/bin or dist."""
    required = {"app/update/client_key.py", "web/src/components/BearLogo.vue", "web/src/theme-tokens.css", "web/desktopFiles.cjs"}
    if not mac:
        required.update(SIGNER_INPUTS, {"web/package.json", "web/src/desktopActivity.js"})
    names = {p for p in candidate["files"] if (p.startswith("client/") and not (mac and p.startswith("client/test/")))
             or re.fullmatch(r"web/desktop/(?:ui/[a-z][a-z0-9-]*\.(?:js|html|css)|rules/[a-z][a-z0-9-]*\.json)", p)
             or re.fullmatch(r"web/public/assets/brand/[A-Za-z0-9.-]+\.png", p)} | required
    for name in sorted(names):
        src = source / name
        if src.is_symlink() or not src.is_file() or build.sha256(src) != candidate["files"].get(name):
            raise ReleaseError("Missing or changed client build input: " + name)
        out = dest / name
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(src, out)
    return names


# Work only on exact files produced by this run, never execute an installer or
# its package hooks. Check the actual payload (not a sibling *-unpacked tree).
EXTRACT = {
    ".deb": 'dpkg-deb --fsys-tarfile "$1" | tar -x --no-same-owner -f - -- "${@:2}"',
    ".rpm": 'rpm2cpio "$1" | cpio -id --no-absolute-filenames --no-preserve-owner -- "${@:2}"',
    ".AppImage": '7z x -y "$1" "${@:2}"',
    ".exe": '7z e -y "$1" \'$PLUGINSDIR/app-64.7z\' && 7z x -y app-64.7z "${@:2}"',
}
CHECK_LAUNCHER = r"""
const fs=require('node:fs'), assert=require('node:assert/strict'), asar=require('@electron/asar');
const [file,version,trust]=process.argv.slice(1);
const read=p=>asar.extractFile(file,p);
const pkg=JSON.parse(read('package.json'));
assert.equal(pkg.version,version);
assert.equal(pkg.main,'runtime/launch.cjs');
assert.deepEqual(JSON.parse(read('.generated/trust.json')),JSON.parse(trust));
for(const name of fs.readdirSync('runtime').filter(n=>n.endsWith('.cjs'))){
    assert.deepEqual(read('runtime/'+name),fs.readFileSync('runtime/'+name));
}
"""


LINUX_PROGRAM = "openbear-desktop"
LINUX_NODE = "resources/node/openbear-node"


def require_executable(path):
    # Inspect the mode, not os.access: release may run as root or on a noexec mount.
    assets.regular(path, 512 << 20)
    if path.stat().st_mode & 0o111 != 0o111:
        raise ReleaseError("Linux payload must be executable: " + path.name)


def _unpack(command, env, tmp, installer, target, paths):
    prefix = "./opt/OpenBear Desktop/" if installer.suffix in {".deb", ".rpm"} else ""
    names = [prefix + f for f in paths]
    # An operator's private umask must not strip execute bits in the scratch tree.
    command(["bash", "-euo", "pipefail", "-c", "umask 022; " + EXTRACT[installer.suffix], "--", installer, *names],
            "client-unpack-" + target, cwd=tmp, env=env)
    package = Path(tmp) / prefix
    if target.startswith("linux-"):
        require_executable(package / LINUX_PROGRAM)
        require_executable(package / LINUX_NODE)
    return package


def check_legacy_linux_modes(command, env, directory, version):
    """A pre-mode-check run may already have started publishing. Reinspect without repacking."""
    for target in LOCAL_TARGETS:
        if target.startswith("linux-"):
            for name in assets.installer_names(version, target):
                with tempfile.TemporaryDirectory(prefix=".client-", dir=directory.parent) as tmp:
                    _unpack(command, env, tmp, directory / name, target, (LINUX_PROGRAM, LINUX_NODE))


def inspect_native(command, env, client, installer, target, version, trust, core, node):
    suffix = installer.suffix
    program = "OpenBear Desktop.exe" if suffix == ".exe" else LINUX_PROGRAM
    node_path = LINUX_NODE + (".exe" if suffix == ".exe" else "")
    pair = "pair/install.ps1" if suffix == ".exe" else "pair/install.sh"
    expected = {node_path: node, "resources/" + pair: assets.metadata(client / pair),
                **{"resources/factory/" + f: item for f, item in core.items()}}
    for file in (client / "extension").iterdir():
        if file.is_file() and file.suffix != ".md":
            expected["resources/extension/" + file.name] = assets.metadata(file)
    with tempfile.TemporaryDirectory(dir=client.parent) as tmp:
        package = _unpack(command, env, tmp, installer, target, (program, "resources/app.asar", *expected))
        for name, item in expected.items():
            if assets.metadata(package / name) != item:
                raise ReleaseError("Installer payload differs from frozen inputs: " + name)
        assets.regular(package / program, 512 << 20)
        with (package / program).open("rb") as stream:
            if node_release.platform_of(stream.read(65536)) != tuple(target.split("-")):
                raise ReleaseError("Installer executable architecture mismatch: " + target)
        launcher = package / "resources/app.asar"
        assets.regular(launcher, 32 << 20)
        command(["node", "-e", CHECK_LAUNCHER, launcher, version, json.dumps(trust)], "client-launcher-" + target, cwd=client, env=env)


def local_packages(command, env, root, core_dir, version, trust, core, node_pin, out):
    result = {}
    for target, args in LOCAL_TARGETS.items():
        client = root / "client"
        command(["node", "scripts/package.cjs", *args], "client-pack-" + target, cwd=client,
                env={**env, "OBD_CORE_DIR": str(core_dir)})
        for name in assets.installer_names(version, target):
            installer = client / "dist" / target / name
            result[name] = assets.installer_metadata(installer)
            binary = node_pin["binaries"][node_release.binary_name(target)]
            inspect_native(command, env, client, installer, target, version, trust, core, binary)
            installer.replace(out / name)
    return result


def mac_receipt(output, request_sha, version, key):
    name, = assets.installer_names(version, MAC)
    assets.exact(output, (name, "receipt.json", "receipt.sig"))
    assets.regular(output / "receipt.json", 8192)
    assets.regular(output / "receipt.sig", 128)
    raw = (output / "receipt.json").read_bytes()
    receipt = assets.signed_object(raw, (output / "receipt.sig").read_bytes(), assets.decode(key, 32))
    info = assets.installer_metadata(output / name)
    expected = {**MAC_POLICY, "requestSha256": request_sha, "target": MAC, "name": name, **info,
                "codesignVerified": True, "notarized": False, "payloadVerified": True, "smokeVersion": version}
    if fingerprint(receipt) != fingerprint(expected):
        raise ReleaseError("Mac attestation differs from the requested candidate, DMG or acceptance checks")
    return name, info


def mac_package(command, env, root, source, candidate, core_dir, core, node_pin, builder, out, evidence):
    """Only the approved local adapter knows how to reach the native Mac worker."""
    version = candidate["version"]
    exe = Path(builder["executable"])
    if exe.is_symlink() or exe.stat().st_mode & 0o022 or build.sha256(exe) != builder["sha256"]:
        raise ReleaseError("Pinned Mac builder changed", code=2)
    inputs, output = root / "mac-input", root / "mac-output"
    copy_inputs(source, candidate, inputs, mac=True)
    assets.exact(core_dir, assets.CORE)
    (inputs / "core").mkdir()
    for name in assets.CORE:
        assets.regular(core_dir / name, assets.LIMITS[name])
        shutil.copy(core_dir / name, inputs / "core" / name)
    (inputs / "node/bin").mkdir(parents=True)
    for name in ("manifest.json", node_release.binary_name(MAC)):
        assets.regular(root / "node/bin" / name, 64 << 20)
        shutil.copy(root / "node/bin" / name, inputs / "node/bin" / name)
    files = build.tree_files(inputs)
    if (any(files["core/" + f] != core[f]["sha256"] for f in assets.CORE)
            or files["node/bin/manifest.json"] != node_pin["manifestSha256"]
            or files["node/bin/" + node_release.binary_name(MAC)] != node_pin["binaries"][node_release.binary_name(MAC)]["sha256"]):
        raise ReleaseError("Mac payload differs from frozen core or node")
    request = {**MAC_POLICY, "version": version, "target": MAC, "nodeVersion": node_pin["version"],
               "publicCommit": candidate["publicCommit"], "sourceFingerprint": candidate["sourceFingerprint"], "files": files}
    atomic_json(inputs / "request.json", request)
    digest = build.sha256(inputs / "request.json")
    output.mkdir()
    command([exe, inputs, output], "client-pack-mac", cwd=inputs, env=env)
    name, info = mac_receipt(output, digest, version, builder["publicKey"])
    if build.tree_files(inputs) != {**files, "request.json": digest}:
        raise ReleaseError("The Mac adapter modified its read-only inputs")
    evidence.mkdir(parents=True, exist_ok=True)
    for path in (inputs / "request.json", output / "receipt.json", output / "receipt.sig"):
        shutil.copy(path, evidence / path.name)
    (output / name).replace(out / name)
    return {name: info}
