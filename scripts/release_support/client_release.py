"""Independent OBd releases: one signed core, plus eight installers only on request."""
from __future__ import annotations

import base64
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from . import build, candidate, versions
from . import client_assets as assets
from . import client_installers as installers
from .common import ReleaseError, sha
from .component import ComponentRunner
from .publication import publish

if __package__ == "release_support":  # scripts/release.py, with scripts/ on sys.path
    import build_client
else:
    from .. import build_client

TAG_PREFIX = assets.TAG_PREFIX
RUN_ID_RE = re.compile("client-" + versions.RUN_ID_RE.pattern)
VERSION_FILES = {"client/package.json", "client/package-lock.json"}
SIGNING_ENV = "OPENBEAR_CLIENT_SIGNING_KEY"


def configure(value, args, repo):
    if args.with_installers and not value.get("withInstallers"):
        if value.get("publicationIntent") or value.get("runtimePlan", {}).get("runtimeVersion", value["version"]) != value["version"]:
            raise ReleaseError("Cannot switch a frozen core-only plan or publication to a full release", code=2)
        value["withInstallers"] = True
    installers.configure(value, args, repo)


def impact(name):
    targets = build_client.installer_targets(name)
    if name in VERSION_FILES:
        kind = "dependencies-and-packaging"
    elif name in {"app/update/client_key.py", "client/RUNTIME_VERSION"} or name.startswith("client/runtime/"):
        kind, targets = "compatibility", list(assets.INSTALLERS)
    elif name == "client/scripts/runtime.cjs":
        kind = "compatibility-check"
    elif name.startswith(("client/src/", "client/ui/")) or name in {"client/pair/index.cjs", "client/scripts/core.cjs", "client/scripts/assets.cjs"}:
        kind, targets = "core", list(assets.INSTALLERS)
    elif targets:
        kind = "bundled-resource" if name.startswith(("client/pair/", "client/extension/")) else "packaging"
    elif name.startswith("web/"):
        kind = "web"
    else:
        kind = "other"
    return {"scope": kind, "platforms": targets}


def client_version(repo) -> str:
    if any((repo / name).is_symlink() for name in VERSION_FILES) or (repo / "client").is_symlink():
        raise ReleaseError("Client version files cannot be symlinks")
    try:
        return build_client.read_version(repo / "client")
    except (OSError, KeyError, TypeError, ValueError) as exc:
        raise ReleaseError(f"Cannot read client package and lock versions: {exc}") from None


def _write_version(repo, value, _command):
    old, version = client_version(repo), value["version"]
    if not versions.written(version):
        raise ReleaseError("Invalid client version")
    if old != version:
        build_client.bump(repo / "client", old, version)


def _check_version(repo, value, _command):
    if client_version(repo) != value["version"]:
        raise ReleaseError("Client version files do not match the release")


VERSIONING = candidate.Versioning(files=VERSION_FILES, read=client_version, write=_write_version, check=_check_version,
                                  message="release: prepare client {version}", retain=(), allow_unchanged=True,
                                  develop_message="release: start client {version} development")


def runtime_identity(root):
    try:
        generation = int((root / "client/RUNTIME_VERSION").read_text())
        assets.require_runtime(generation)
        digest = build_client.runtime_hash(root)
    except (OSError, ValueError, subprocess.CalledProcessError):
        raise ReleaseError("Cannot compute the candidate's OBd runtime identity") from None
    if not assets.SHA256.fullmatch(digest):
        raise ReleaseError("Invalid OBd runtime identity")
    return generation, digest


def verify(repo: Path, version: str, directory: Path, runtime_assets: Path | None = None):
    """Read-only offline verification; never a substitute for native build acceptance."""
    versions.target(version, "Client version")
    public = assets.public_key(repo)
    generation, digest = runtime_identity(repo)
    m = assets.local_core(directory, version, public, generation, digest)
    base = m["runtimeVersion"]
    result = assets.local_bundle(directory, version, public, generation, digest, base)
    baseline = None
    if base != version:
        if runtime_assets is None:
            raise ReleaseError("Supply --runtime-assets for the referenced installer release " + base)
        baseline = assets.local_bundle(runtime_assets, base, public, generation, digest, base)
    elif runtime_assets is not None:
        raise ReleaseError("A full runtime release must contain its own eight installers")
    return {"ok": True, "version": version, "runtimeVersion": base, "runtimeHash": digest, "assets": result,
            "runtimeAssets": baseline, "scope": "signed cores and installer manifest, runtime identity, installer headers, sizes and SHA256"}


def signing_path(repo):
    path = Path(os.environ.get(SIGNING_ENV, ""))
    if (not path.is_absolute() or path.is_symlink() or not path.is_file() or path.resolve().is_relative_to(repo)
            or path.stat().st_mode & 0o077):
        raise ReleaseError("Set OPENBEAR_CLIENT_SIGNING_KEY to a protected file outside the checkout (absolute path, mode 0600)", code=2)
    return str(path.resolve())


def build_environment(home):
    # No inherited publisher credentials, SSH agent, npm configuration, development keys or ad-hoc signing flags.
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    return {"HOME": str(home), "PATH": os.environ["PATH"], "LANG": "C.UTF-8", "CI": "1"}


class ClientRunner(ComponentRunner):
    kind = "client"
    prefix = TAG_PREFIX
    versioning = VERSIONING
    resume_command = "scripts/release.py client resume"

    @property
    def source(self):
        return self.directory / "source"

    @property
    def assets(self):
        version = self.value["version"]
        return assets.bundle_names(version, self.value["runtimePlan"]["runtimeVersion"])

    def run(self, *, approved=False):
        self.run_component(publish)

    def preflight(self):
        if self.remote:
            raise ReleaseError("OBd core signing is local only; do not use a remote runner")
        version = versions.target(self.value["version"], "Client version")
        if not self.github.token:
            raise ReleaseError("Provide GH_TOKEN (or GITHUB_TOKEN) to publish OBd")
        self.command.recover_children()
        self.cleanup_owned()
        if not self.value.get("candidate"):
            signing_path(self.repo)
        if len(version) > 64:
            raise ReleaseError("Client versions must fit the 64-character runtime limit")
        before_freeze = not any(self.value.get(k) for k in ("candidate", "localCandidate", "commitIntent", "publicationIntent"))
        if before_freeze:
            # A prior preflight alone (including older runs) owns neither main yet.
            self.value.pop("publicBase", None)
        if self.value.get("publicBase"):
            published = versions.published(self.github, TAG_PREFIX)
            if self.value.get("publicationIntent"):
                published = [v for v in published if v != version]
            versions.require_newer(version, published, TAG_PREFIX)
        self.preflight_release(check_dependencies=self._preflight_dependencies if before_freeze else None)

    def _release_plan(self, previous, public, generation, digest):
        value = self.value
        version = value["version"]
        plan = assets.runtime_plan(self.github, version, previous, public, generation, digest)
        reusable = "baseline" in plan
        if reusable and value.get("withInstallers"):
            # New factory / distribution material, NOT a new launcher ABI.
            plan.pop("baseline")
            plan["runtimeVersion"] = version
        base = plan["runtimeVersion"]
        full = base == version
        summary = {"runtimeHash": digest, "runtimeVersion": base,
                   "action": "refresh-installers" if full and reusable else "new-runtime" if full else "core-only",
                   "assets": list(assets.bundle_names(version, base)), "installerPlatforms": list(assets.INSTALLERS) if full else [],
                   "reviewedFiles": {name: impact(name) for name in value.get("files", [])}}
        if summary != value.get("clientPlan"):
            print(f"OBd {summary['action']}: {', '.join(summary['assets'])}; runtimeVersion={base}", flush=True)
            for name, item in summary["reviewedFiles"].items():
                if item["scope"] != "other":
                    targets = f" ({', '.join(item['platforms'])})" if item["platforms"] else ""
                    print(f"  {name}: {item['scope']}{targets}", flush=True)
            if not full and any(item["scope"] in {"packaging", "bundled-resource"} for item in summary["reviewedFiles"].values()):
                print("Core-only release: packaging and bundled resources will not be refreshed.", flush=True)
            value["clientPlan"] = summary
        # A saved, already pinned full run predating this switch can resume as-is.
        pinned = value.get("runtimePlan", {}).get("runtimeVersion") == version and value.get("nodePin") and value.get("macBuilder")
        if full and not (value.get("withInstallers") or pinned):
            raise ReleaseError("No compatible signed installer baseline. Review clientPlan before resuming "
                               "with --with-installers to build all eight installers", code=2)
        return plan

    def _preflight_dependencies(self, previous):
        # The package version does not enter the runtime hash. Preview before any
        # version write; _plan verifies again using only the actual frozen export.
        public = assets.public_key(self.repo)
        plan = self._release_plan(previous, public, *runtime_identity(self.repo))
        if plan["runtimeVersion"] == self.value["version"]:
            self._pin_installers(self.repo, public)

    def _pin_installers(self, source, public):
        value = self.value
        pin, self.node_files, self.node_manifest = installers.pin_node(self.github, source, value.get("nodeVersion"))
        if value.get("nodePin", pin) != pin:
            raise ReleaseError("Pinned node release changed; refusing to replace it", code=2)
        if "macBuilder" not in value:
            raise ReleaseError("A full OBd release needs all eight installers; resume with --mac-builder and --mac-public-key", code=2)
        if assets.decode(value["macBuilder"]["publicKey"], 32) == public:
            raise ReleaseError("Mac attestation and release signing require independent keys")
        value.update(nodeVersion=pin["version"], nodePin=pin)

    def check_source(self):
        identity = self.value["candidate"]
        required = VERSION_FILES | installers.SIGNER_INPUTS | {"client/RUNTIME_VERSION", "client/runtime/launch.cjs", "client/runtime/verify.cjs",
                                    "client/scripts/pack.cjs", "client/scripts/mac-sign.cjs", "client/scripts/package.cjs",
                                    "client/scripts/runtime.cjs", "client/scripts/core.cjs", "client/test/core.cjs",
                                    "client/src/main.cjs", "client/src/updates.cjs", "app/update/client_key.py"}
        if (not required <= set(identity["files"]) or not candidate.source_matches(self.source, identity)
                or client_version(self.source) != self.value["version"]):
            raise ReleaseError("Incomplete or changed OBd public candidate")
        self.public = assets.public_key(self.source)
        self.generation, self.digest = runtime_identity(self.source)
        # This audit record is never a trust source or a signed manifest field.
        self.value["installerInputs"] = build_client.installer_inputs(self.source)

    def cleanup_owned(self):
        # Only a hard interruption leaves per-attempt scratch trees. Never discard verified stage output.
        work = self.directory / "build"
        if work.is_symlink():
            raise ReleaseError("Client run work directory cannot be a symlink")
        for path in work.glob(".client-*"):
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
        return {"ok": True, "ownedResourcesRemaining": []}

    def _plan(self):
        value, identity = self.value, self.value["candidate"]
        plan = self._release_plan(value["previousClientVersion"], self.public, self.generation, self.digest)
        plan["candidate"] = identity["sourceFingerprint"]
        prior = value.get("runtimePlan")
        if prior and prior["candidate"] == plan["candidate"] and prior != plan:
            raise ReleaseError("Pinned installer release changed; cannot reuse this candidate", code=2)
        value["runtimePlan"] = plan
        notes = value.setdefault("clientNotes", value["notes"])
        value["notes"] = assets.installer_notes(notes, value["repository"], plan["runtimeVersion"])
        (self.directory / "notes.md").write_text(value["notes"], encoding="utf-8")
        self.state.save()
        if plan["runtimeVersion"] == value["version"]:
            self._pin_installers(self.source, self.public)
            self.state.save()
        return plan

    def _workspace(self, root):
        names = installers.copy_inputs(self.source, self.value["candidate"], root)
        env = build_environment(self.directory / "build/home")
        self.command(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], "client-deps", cwd=root / "client", env=env)
        return names, env

    def _check_inputs(self, root, names):
        frozen = self.value["candidate"]["files"]
        sources = (root / "client" / sub for sub in ("runtime", "src", "scripts", "ui", "pair", "extension"))
        if (any((root / f).is_symlink() or build.sha256(root / f) != frozen[f] for f in names)
                or any(p.is_symlink() or (not p.is_dir() and p.relative_to(root).as_posix() not in names)
                       for tree in sources for p in tree.rglob("*"))
                or runtime_identity(root) != (self.generation, self.digest)):
            raise ReleaseError("Client build modified its frozen inputs")

    def _sign(self, root, out, env, label, *args):
        key = signing_path(self.repo)
        self.command.secrets.append(key)
        self.command([self.value["python"], "-B", "scripts/build_client.py", "--release", "--output", out, *args],
                     label, cwd=root, env={**env, SIGNING_ENV: key})

    def _core(self, root, out):
        names, env = self._workspace(root)
        self.command(["npm", "test", "--ignore-scripts"], "client-test", cwd=root / "client", env=env)
        self._check_inputs(root, names)
        base = self.value["runtimePlan"]["runtimeVersion"]
        self._sign(root, out, env, "client-sign", "--runtime-version", base)
        self._check_inputs(root, names)
        assets.exact(out, assets.CORE)
        m = assets.local_core(out, self.value["version"], self.public, self.generation, self.digest)
        if m["runtimeVersion"] != base:
            raise ReleaseError("Signed core has an unexpected runtime version")
        return {name: assets.metadata(out / name) for name in assets.CORE}

    def _node(self, root, out):
        pin = self.value["nodePin"]
        dest = root / "node/bin"
        installers.download_node(self.github, dest, pin, self.node_files, self.node_manifest)
        for path in dest.iterdir():
            path.replace(out / path.name)
        return {f: assets.metadata(out / f) for f in self.node_files}

    def _native(self, root, out):
        names, env = self._workspace(root)
        self._check_inputs(root, names)
        shutil.copytree(self.work / "client-node", root / "node/bin")
        trust = {"keys": [base64.b64encode(self.public).decode()], "runtime": self.generation,
                 "runtimeHash": self.digest, "factory": self.core["core.asar"]["sha256"]}
        result = installers.local_packages(self.command, env, root, self.work / "client-core", self.value["version"],
                                           trust, self.core, self.value["nodePin"], out)
        self._check_inputs(root, names)
        return result

    def _mac(self, root, out):
        shutil.copytree(self.work / "client-node", root / "node/bin")
        return installers.mac_package(self.command, build_environment(root / "home"), root, self.source, self.value["candidate"],
                                      self.work / "client-core", self.core, self.value["nodePin"], self.value["macBuilder"],
                                      out, self.directory / "results/client-mac")

    def _link_assets(self, stages, folder):
        folder.mkdir()
        for stage, files in stages.items():
            for name in files:
                os.link(self.work / stage / name, folder / name, follow_symlinks=False)

    def _index(self, root, out, stages, accepted):
        # A fresh, frozen signer workspace: no npm installation or native tools.
        names = installers.copy_inputs(self.source, self.value["candidate"], root)
        self._check_inputs(root, names)
        self._link_assets(stages, root / "accepted")
        self._sign(root, out, build_environment(root / "home"), "client-sign-installers",
                   "--accepted-installers", sha(build_client.json_bytes(accepted)))
        self._check_inputs(root, names)
        version = self.value["version"]
        factory = assets.local_core(self.work / "client-core", version, self.public, self.generation, self.digest)
        signed = assets.local_installers(out, factory, self.public)
        if any(signed[suffix] != accepted[f"OBd-{version}-{suffix}"] for suffix in assets.PLATFORM):
            raise ReleaseError("Installer signature does not cover all accepted packages")
        return {name: assets.metadata(out / name) for name in assets.INDEX}

    def _stage(self, name, inputs, names, build_files):
        """Evidence and accepted output are separate from a writable attempt or public checkout."""
        target = self.work / name
        intent = self.value.get("publicationIntent")

        def valid(result):
            try:
                assets.exact(target, names)
                if intent and "assets" in intent and name != "client-node" and result["assets"] != {f: intent["assets"][f] for f in names}:
                    return False
                if name == "client-mac" and result["evidence"] != build.tree_files(self.directory / "results/client-mac"):
                    return False
                if result["assets"] != {f: assets.metadata(target / f) for f in names}:
                    return False
                if name == "client-node":
                    for file in names:
                        if file.startswith("openbear-node-linux-"):
                            installers.require_executable(target / file)
                if name == "client-native" and result.get("linuxModesChecked") is not True:
                    installers.check_legacy_linux_modes(self.command, build_environment(self.work / "home"), target, self.value["version"])
                return True
            except (KeyError, OSError, ReleaseError, build.ReleaseError):
                return False

        def operation():
            with tempfile.TemporaryDirectory(prefix=".client-", dir=self.work) as tmp:
                root = Path(tmp)
                out = root / "output"
                out.mkdir()
                result = {"ok": True, "assets": build_files(root, out)}
                if name == "client-native":
                    result["linuxModesChecked"] = True  # inspect_native checked the exact installer bytes.
                if name == "client-mac":
                    result["evidence"] = build.tree_files(self.directory / "results/client-mac")
                self._replace(out, target)
                if not valid(result):
                    raise ReleaseError("Cannot verify output of " + name)
                return result

        return self.state.execute(name, inputs, operation, valid=valid, reuse_only=bool(intent))["assets"]

    def _replace(self, pending, target):
        if target.is_symlink():
            raise ReleaseError("Symlinked release output: " + target.name)
        if target.exists():
            archive = self.directory / "superseded" / f"{target.name}-{time.time_ns()}"
            archive.parent.mkdir(parents=True, exist_ok=True)
            target.replace(archive)
        pending.replace(target)

    def build_assets(self):
        value = self.value
        plan = self._plan()
        intent = value.get("publicationIntent")
        if intent is not None and set(intent.get("assets", ())) != set(self.assets):
            raise ReleaseError("Cannot rebuild or change the frozen publication asset set", code=2)
        self.work = self.directory / "build"
        self.work.mkdir(exist_ok=True)
        inputs = {"runtime": plan, "publicCommit": value["candidate"]["publicCommit"]}
        self.core = self._stage("client-core", inputs, assets.CORE, self._core)
        stages = {"client-core": self.core}
        if plan["runtimeVersion"] == value["version"]:
            pin = value["nodePin"]
            self._stage("client-node", pin, tuple(self.node_files), self._node)
            native = {**inputs, "node": pin, "core": self.core}
            names = assets.installer_names(value["version"])
            stages["client-native"] = self._stage("client-native", native, names[:-1], self._native)
            mac = {**native, "builder": value["macBuilder"], "policy": installers.MAC_POLICY}
            stages["client-mac"] = self._stage("client-mac", mac, names[-1:], self._mac)
            if installers.pin_node(self.github, self.source, pin["version"])[0] != pin:
                raise ReleaseError("Bundled node was withdrawn or changed during the build", code=2)
            payload = {**self.core, **stages["client-native"], **stages["client-mac"]}
            stages["client-index"] = self._stage("client-index", {**mac, "accepted": payload}, assets.INDEX,
                                                 lambda root, out: self._index(root, out, stages, payload))
        else:
            # Reconfirm download availability immediately before promotion, including on resume.
            self._plan()
        accepted = {name: info for files in stages.values() for name, info in files.items()}
        with tempfile.TemporaryDirectory(prefix=".client-", dir=self.work) as tmp:
            out = Path(tmp) / "assets"
            self._link_assets(stages, out)
            actual = assets.local_bundle(out, value["version"], self.public, self.generation, self.digest, plan["runtimeVersion"])
            if actual != accepted:
                raise ReleaseError("Client assets changed after acceptance")
            target = self.directory / "assets"
            if not target.exists() or build.tree_files(target) != build.tree_files(out):
                self._replace(out, target)
        if not candidate.source_matches(self.source, value["candidate"]):
            raise ReleaseError("Public client source changed during the build")
        return {"assets": actual}
