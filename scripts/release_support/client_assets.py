"""OBd public asset contract. No private key or application state is needed here."""
from __future__ import annotations

import ast
import base64
import hashlib
import json
import re
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from . import versions
from .common import ReleaseError, sha

TAG_PREFIX = "client-v"
CORE = ("core.asar", "manifest.json", "manifest.sig")
INDEX = ("installers.json", "installers.sig")
LIMITS = {"core.asar": 8 << 20, "manifest.json": 4096, "manifest.sig": 128,
          "installers.json": 8192, "installers.sig": 128}
FIELDS = {"schema", "version", "runtime", "runtimeVersion", "runtimeHash", "bytes", "sha256", "keyId"}
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
# electron-builder spells the architecture differently for different formats.
INSTALLERS = {
    "windows-amd64": ("win-x64.exe",),
    "linux-amd64": ("linux-amd64.deb", "linux-x86_64.rpm", "linux-x86_64.AppImage"),
    "linux-arm64": ("linux-arm64.deb", "linux-aarch64.rpm", "linux-arm64.AppImage"),
    "darwin-arm64": ("mac-arm64.dmg",),
}
PLATFORM = {suffix: target for target, suffixes in INSTALLERS.items() for suffix in suffixes}


def installer_names(version: str, target=None) -> tuple[str, ...]:
    versions.target(version)
    return tuple(f"OBd-{version}-{suffix}" for system, suffixes in INSTALLERS.items()
                 if target is None or system == target for suffix in suffixes)


def decode(value, length: int) -> bytes:
    try:
        data = base64.b64decode(value.strip(), validate=True)
    except (ValueError, AttributeError, TypeError):
        raise ReleaseError("Invalid base64 public key or signature") from None
    if len(data) != length or base64.b64encode(data) != (value.encode() if isinstance(value, str) else value).strip():
        raise ReleaseError("Incorrect Ed25519 public key or signature length")
    return data


def public_key(root: Path) -> bytes:
    # Do not execute an imported application to obtain a verification key.
    tree = ast.parse((root / "app/update/client_key.py").read_bytes())
    keys = [node.value.value for node in tree.body if isinstance(node, ast.Assign) and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name) and node.targets[0].id == "RELEASE_KEY"
            and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)]
    if len(keys) != 1:
        raise ReleaseError("Expected one pinned client RELEASE_KEY")
    return decode(keys[0], 32)


def strict_object(raw: bytes) -> dict:
    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise ReleaseError("Duplicate field in release JSON")
        return dict(pairs)

    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
    except (ValueError, RecursionError):
        raise ReleaseError("Invalid release JSON") from None
    if not isinstance(value, dict):
        raise ReleaseError("Expected a release JSON object")
    return value


def signed_object(raw: bytes, signature: bytes, public: bytes) -> dict:
    try:
        Ed25519PublicKey.from_public_bytes(public).verify(decode(signature, 64), raw)
    except (InvalidSignature, ValueError):
        raise ReleaseError("Invalid Ed25519 signature over the exact release document") from None
    return strict_object(raw)


def require_runtime(value):
    # Both the controller and the bundled node accept only positive signed int32 generations.
    if type(value) is not int or not 1 <= value <= 2**31 - 1:
        raise ReleaseError("Invalid OBd runtime generation; expected an integer in 1..2147483647")


def verify_core(data: dict[str, bytes], version: str, public: bytes, *, development=False) -> dict:
    if development:
        if not versions.written(version) or not versions.versioning.is_dev(version):
            raise ReleaseError("Expected a local development runtime")
    else:
        versions.target(version, "Client version")
    if set(data) != set(CORE) or any(not 0 < len(data[f]) <= LIMITS[f] for f in CORE):
        raise ReleaseError("Missing, empty or oversized OBd core files")
    core, raw, signature = (data[name] for name in CORE)
    m = signed_object(raw, signature, public)
    require_runtime(m.get("runtime"))
    if (set(m) != FIELDS or type(m["schema"]) is not int or m["schema"] != 1 or m["version"] != version
            or not isinstance(m["runtimeHash"], str) or not SHA256.fullmatch(m["runtimeHash"])
            or m["keyId"] != sha(public) or m["sha256"] != sha(core)
            or type(m["bytes"]) is not int or m["bytes"] != len(core)):
        raise ReleaseError("OBd signed manifest does not match the release, key or core bytes")
    if development:
        base = m["runtimeVersion"]
        if (len(version) > 64 or not versions.written(base) or len(base) > 64 or not versions.versioning.is_dev(base)
                or versions.versioning.newer(base, version)):
            raise ReleaseError("Invalid development runtime reference")
        return m
    base = versions.target(m["runtimeVersion"], "Runtime version")
    if (len(base) > 64 or len(version) > 64 or versions.versioning.newer(base, version)
            or not versions.versioning.offered(base, versions.prerelease(version))):
        raise ReleaseError("Invalid future or cross-channel runtime version")
    return m


def regular(path: Path, limit: int) -> None:
    if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= limit:
        raise ReleaseError("Expected a bounded regular file: " + path.name)


def exact(directory: Path, names) -> None:
    if directory.is_symlink() or not directory.is_dir() or {p.name for p in directory.iterdir()} != set(names):
        raise ReleaseError("Unexpected or missing assets; expected exactly: " + ", ".join(names))


def metadata(path: Path) -> dict:
    regular(path, 512 << 20)
    with path.open("rb") as stream:
        return {"bytes": path.stat().st_size, "sha256": hashlib.file_digest(stream, "sha256").hexdigest()}


def installer_metadata(path: Path) -> dict:
    regular(path, 512 << 20)
    if path.stat().st_size < 1 << 20:
        raise ReleaseError("Truncated client installer: " + path.name)
    with path.open("rb") as stream:
        head = stream.read(4096)
        arm = "-arm64." in path.name or "-aarch64." in path.name
        if path.suffix == ".dmg":
            stream.seek(-512, 2)
            valid = stream.read(4) == b"koly"
        elif path.suffix == ".exe":
            offset = int.from_bytes(head[60:64], "little")
            valid = head.startswith(b"MZ") and head[offset:offset + 4] == b"PE\x00\x00"
        elif path.suffix == ".AppImage":
            valid = (head.startswith(b"\x7fELF\x02\x01") and head[8:11] == b"AI\x02"
                     and int.from_bytes(head[18:20], "little") == (183 if arm else 62))
        elif path.suffix == ".rpm":
            valid = head.startswith(b"\xed\xab\xee\xdb") and int.from_bytes(head[8:10], "big") == (19 if arm else 1)
        else:
            valid = path.suffix == ".deb" and head.startswith(b"!<arch>\ndebian-binary")
    if not valid:
        raise ReleaseError("Installer format/architecture mismatch: " + path.name)
    return metadata(path)


def local_core(directory: Path, version: str, public: bytes, runtime: int, digest: str, *, development=False) -> dict:
    require_runtime(runtime)
    if directory.is_symlink():
        raise ReleaseError("Client asset directory must not be a symlink")
    for name in CORE:
        regular(directory / name, LIMITS[name])
    m = verify_core({f: (directory / f).read_bytes() for f in CORE}, version, public, development=development)
    if (m["runtime"], m["runtimeHash"]) != (runtime, digest):
        raise ReleaseError("OBd release does not match the frozen runtime")
    if development and m["runtimeVersion"] != version:
        # Supplemental signing and packager acceptance are factory-only.
        raise ReleaseError("Development core is not the requested installer runtime")
    return m


def installer_manifest(core, files, *, development=False):
    """Bind a complete (or local partial) file set to an already verified factory core."""
    version = core["version"]
    if (core["runtimeVersion"] != version or versions.versioning.is_dev(version) != development
            or not isinstance(files, dict) or not files or not files.keys() <= PLATFORM.keys()
            or not development and files.keys() != PLATFORM.keys()):
        raise ReleaseError("Expected the exact installer set for this runtime and channel")
    for suffix, info in files.items():
        if (not isinstance(info, dict) or set(info) != {"bytes", "sha256"} or type(info["bytes"]) is not int
                or not 1 << 20 <= info["bytes"] <= 512 << 20 or not isinstance(info["sha256"], str)
                or not SHA256.fullmatch(info["sha256"])):
            raise ReleaseError("Invalid signed installer metadata: " + suffix)
    return {"schema": 1, "kind": "openbear-installers", "version": version, "runtime": core["runtime"],
            "runtimeHash": core["runtimeHash"], "coreSha256": core["sha256"], "keyId": core["keyId"], "files": files}


def verify_installers(data, core, public, *, development=False):
    if set(data) != set(INDEX) or any(not 0 < len(data[f]) <= LIMITS[f] for f in INDEX):
        raise ReleaseError("Missing or oversized signed installer manifest")
    raw, signature = (data[f] for f in INDEX)
    if signature.removesuffix(b"\n") != base64.b64encode(decode(signature, 64)):
        raise ReleaseError("Invalid installer signature encoding")
    signed = signed_object(raw, signature, public)
    expected = installer_manifest(core, signed.get("files"), development=development)
    if (type(signed.get("schema")) is not int or type(signed.get("runtime")) is not int
            or signed != expected or signed["keyId"] != sha(public)):
        raise ReleaseError("Signed installer manifest differs from the verified factory core")
    return signed["files"]


def local_installers(directory, core, public, *, development=False):
    for name in INDEX:
        regular(directory / name, LIMITS[name])
    return verify_installers({f: (directory / f).read_bytes() for f in INDEX}, core, public, development=development)


def bundle_names(version, base):
    return CORE + (installer_names(version) + INDEX if base == version else ())


def local_bundle(directory, version, public, runtime, digest, base) -> dict:
    exact(directory, bundle_names(version, base))
    m = local_core(directory, version, public, runtime, digest)
    if m["runtimeVersion"] != base:
        raise ReleaseError("OBd manifest points to the wrong installer release")
    result = {f: metadata(directory / f) for f in CORE}
    if base == version:
        files = local_installers(directory, m, public)
        for suffix in PLATFORM:
            name = f"OBd-{version}-{suffix}"
            result[name] = installer_metadata(directory / name)
            if result[name] != files[suffix]:
                raise ReleaseError("Installer differs from signed manifest: " + name)
        result.update({f: metadata(directory / f) for f in INDEX})
    return result


def release_files(github, prefix: str, version: str) -> tuple[dict, dict]:
    """Pin a published release, its tag object and the exact repo-owned asset identities."""
    tag = prefix + versions.target(version)
    ref = github.api("/git/ref/tags/" + tag, missing=True)
    release = github.api("/releases/tags/" + tag, missing=True)
    obj = ref.get("object") if isinstance(ref, dict) else None
    if (not isinstance(obj, dict) or ref.get("ref") != "refs/tags/" + tag or obj.get("type") not in ("tag", "commit")
            or not isinstance(obj.get("sha"), str) or not re.fullmatch(r"[0-9a-f]{40}", obj["sha"])
            or not isinstance(release, dict) or release.get("tag_name") != tag or release.get("draft") is not False
            or release.get("prerelease") is not versions.prerelease(version) or type(release.get("id")) is not int
            or not isinstance(release.get("assets"), list)):
        raise ReleaseError("Missing, withdrawn or inconsistent release/tag: " + tag)
    target = obj
    if obj["type"] == "tag":
        annotated = github.api("/git/tags/" + obj["sha"])
        if not isinstance(annotated, dict) or annotated.get("tag") != tag:
            raise ReleaseError("Annotated tag mismatch: " + tag)
        target = annotated.get("object")
    if (not isinstance(target, dict) or target.get("type") != "commit" or not isinstance(target.get("sha"), str)
            or not re.fullmatch(r"[0-9a-f]{40}", target["sha"])
            or release.get("target_commitish") != target["sha"]):
        raise ReleaseError("Release and tag must pin the same commit: " + tag)
    files, identities = {}, {}
    for asset in release["assets"]:
        if not isinstance(asset, dict) or (asset.get("digest") is not None and not re.fullmatch(r"sha256:[a-f0-9]{64}", str(asset["digest"]))):
            raise ReleaseError("Malformed release asset for " + tag)
        name, identifier, size = asset.get("name"), asset.get("id"), asset.get("size")
        expected = f"https://github.com/{github.repository}/releases/download/{tag}/{name}"
        if (not isinstance(name, str) or name in files or type(identifier) is not int or identifier < 1
                or type(size) is not int or not 0 < size <= 512 << 20 or asset.get("state") != "uploaded"
                or asset.get("url") != f"https://api.github.com/repos/{github.repository}/releases/assets/{identifier}"
                or asset.get("browser_download_url") != expected):
            raise ReleaseError("Invalid release asset for " + tag)
        files[name] = asset
        identities[name] = {"id": identifier, "bytes": size, "digest": asset.get("digest")}
    if len({a["id"] for a in files.values()}) != len(files):
        raise ReleaseError("Duplicate asset id on " + tag)
    return files, {"tag": tag, "tagObject": obj["sha"], "commit": target["sha"], "releaseId": release["id"], "assets": identities}


def download(github, file: dict, limit: int) -> bytes:
    if not 0 < file["size"] <= limit:
        raise ReleaseError("Out of bounds: " + file["name"])
    data = github.download_asset(file)
    if len(data) != file["size"] or file.get("digest") not in {None, "sha256:" + sha(data)}:
        raise ReleaseError("Downloaded release asset differs: " + file["name"])
    return data


def previous_core(github, version, public):
    files, pin = release_files(github, TAG_PREFIX, version)
    if not set(CORE) <= set(files):
        raise ReleaseError("Incomplete previous client release: " + version)
    data = {name: download(github, files[name], LIMITS[name]) for name in CORE}
    m = verify_core(data, version, public)
    pin["manifestSha256"] = sha(data["manifest.json"])
    full = version == m["runtimeVersion"]
    if full and set(files) == set(CORE + installer_names(version)):
        # An unsigned legacy release and a stripped new one are indistinguishable.
        # Neither can be a baseline. Never give local verification this exception.
        return m, pin, files
    if set(files) != set(bundle_names(version, m["runtimeVersion"])):
        raise ReleaseError("Previous client release has an unexpected or missing installer set")
    if full:
        index = {name: download(github, files[name], LIMITS[name]) for name in INDEX}
        signed = verify_installers(index, m, public)
        pin["installerIndex"] = {name: sha(data) for name, data in index.items()}
        for suffix, info in signed.items():
            file = files[f"OBd-{version}-{suffix}"]
            if file["size"] != info["bytes"] or file.get("digest") != "sha256:" + info["sha256"]:
                raise ReleaseError("Published installer differs from its signed manifest: " + suffix)
    return m, pin, files


def runtime_plan(github, version: str, previous: str | None, public: bytes, runtime: int, digest: str) -> dict:
    """Follow at most one signed runtime reference; never chain through another core-only release."""
    versions.target(version)
    require_runtime(runtime)
    plan = {"runtime": runtime, "runtimeHash": digest, "runtimeVersion": version, "keyId": sha(public)}
    if not previous or not versions.versioning.offered(previous, versions.prerelease(version)):
        return plan
    if not versions.versioning.newer(version, previous):
        raise ReleaseError("Expected a strictly earlier client release")
    m, pin, files = previous_core(github, previous, public)
    plan["previous"] = pin
    if (m["runtime"], m["runtimeHash"]) != (runtime, digest):
        return plan
    base = m["runtimeVersion"]
    if base != previous:
        m, pin, files = previous_core(github, base, public)
        if (m["runtimeVersion"], m["runtime"], m["runtimeHash"]) != (base, runtime, digest):
            raise ReleaseError("Referenced client runtime is not the same full installer release")
    if "installerIndex" not in pin:
        return plan  # Force a new full build, even when the runtime hash has not changed.
    for name in installer_names(base) + INDEX:
        file = files[name]
        if github.request(file["browser_download_url"], method="HEAD", binary=True, authenticated=False) != 200:
            raise ReleaseError("Cannot confirm the referenced installer: " + name)
    return {**plan, "runtimeVersion": base, "baseline": pin}


def installer_notes(notes, repository, base):
    url = f"https://github.com/{repository}/releases/download/{TAG_PREFIX}{base}"
    links = "\n".join(f"- [{name}]({url}/{name})" for name in installer_names(base))
    return f"{notes.rstrip()}\n\n### OBd 安装包（底座 {base}）\n\n{links}\n"
