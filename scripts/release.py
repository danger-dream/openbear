#!/usr/bin/env python3
"""Fixed OpenBear release entrypoint: start once, inspect failures, resume that run.

`node` and `client` have their own start|status|wait|resume|cleanup and tags
(node-v<version>, client-v<version>), independent of the controller release.
`client verify` checks a signed release bundle offline, without publishing.

`start`/`resume --detach` return as soon as the run is under way; `wait <run>` then
blocks until that run's process exits (or --timeout) and prints the outcome.

Each line publishes only X.Y.Z, X.Y.Z-rc.N or X.Y.Z-beta.N (beta and rc as GitHub
pre-releases), newer than everything already published on that line; afterwards the
local version becomes the next patch's X.Y.Z-dev.1 in one local commit (not pushed).
"""
from __future__ import annotations

import argparse
import fcntl
import json
import re
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

if __package__:
    from .release_support import remote as remote_support
    from .release_support import versions
    from .release_support.candidate import version
    from .release_support.common import ReleaseError, atomic_json, load, process_ticks, run_completed
    from .release_support.runner import DEFAULT_IMAGES, Runner
else:
    from release_support import remote as remote_support
    from release_support import versions
    from release_support.candidate import version
    from release_support.common import ReleaseError, atomic_json, load, process_ticks, run_completed
    from release_support.runner import DEFAULT_IMAGES, Runner

WAIT_SECONDS = 540  # below the 600 s a tool call may block
WAIT_POLL = 5
WAIT_CODES = {"completed": 0, "failed": 1, "paused": 2, "running": 3}
VERIFY_RUN_ID_RE = re.compile(r"verify-[0-9a-f]{12}\Z")


def environment(path, repo=None, *, remote_cfg=None):
    if path:
        result = load(Path(path).resolve())
    elif remote_cfg and remote_cfg.get("environment"):
        result = remote_cfg["environment"]
    else:
        local = Path(repo) / ".release-environment.json" if repo else None
        result = load(local) if local and local.is_file() else DEFAULT_IMAGES
    if set(result) != {"pythonImages", "systemdImage"} or set(result["pythonImages"]) != {"311", "312", "313"}:
        raise ReleaseError("Environment requires pythonImages 311/312/313 and systemdImage")
    images = list(result["pythonImages"].values()) + [result["systemdImage"]]
    if any(not isinstance(image, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_./:@-]*", image) for image in images):
        raise ReleaseError("Invalid Docker image reference")
    return result


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--repo", default=str(Path(__file__).resolve().parents[1]))
    commands = cli.add_subparsers(dest="action", required=True)
    start = commands.add_parser("start", help="Freeze the local version and execute the full release once")
    start.add_argument("version")
    start.add_argument("--notes", required=True)
    start.add_argument("--files", nargs="*", required=True, help="Explicit reviewed paths; version files are included automatically")
    start.add_argument("--repository", default="danger-dream/openbear")
    start.add_argument("--environment", help="Image references JSON; defaults to remote environment, .release-environment.json or generic baseline names")
    start.add_argument("--remote", help="Remote runner JSON; defaults to local .release-remote.json when present")
    start.add_argument("--local", action="store_true", help="Force local Docker execution even when .release-remote.json exists")
    start.add_argument("--timeout", type=int, default=1800, help="Per-stage timeout; not a retry permission")
    start.add_argument("--approve-container-cgroup", action="store_true", help="Only after this run's private-container remount authorization")
    start.add_argument("--detach", action="store_true", help="Return once the run has started; follow it with `wait`")
    resume = commands.add_parser("resume", help="Reconcile side effects and continue the same run")
    resume.add_argument("run_id")
    resume.add_argument("--files", nargs="*", help="Explicitly include corrective files; revalidate changed stage inputs and the new package")
    resume.add_argument("--environment", help="Reviewed replacement test environment after diagnosing an environment failure")
    resume.add_argument("--remote", help="Override remote runner JSON for this resumed run")
    resume.add_argument("--local", action="store_true", help="Switch this resumed run to local Docker execution")
    resume.add_argument("--approve-container-cgroup", action="store_true")
    resume.add_argument("--detach", action="store_true", help="Return once the run has resumed; follow it with `wait`")
    verify = commands.add_parser("verify", help="Run full container tests/build/package/smoke without modifying local git or touching GitHub")
    verify.add_argument("--environment", help="Image references JSON; defaults to remote environment or .release-environment.json")
    verify.add_argument("--remote", help="Remote runner JSON; defaults to local .release-remote.json when present")
    verify.add_argument("--local", action="store_true", help="Force local Docker execution even when .release-remote.json exists")
    verify.add_argument("--timeout", type=int, default=1800, help="Per-stage timeout")
    verify.add_argument("--acceptance", action="store_true", help="Also run Case-A fresh systemd install acceptance (requires --approve-container-cgroup)")
    verify.add_argument("--approve-container-cgroup", action="store_true", help="Authorize private-container cgroup remounts for Case-A acceptance")
    verify.add_argument("--detach", action="store_true", help="Return once verification has started; follow it with `wait`")
    status = commands.add_parser("status", help="Read saved state without executing any stage")
    status.add_argument("run_id")
    status.add_argument("--summary", action="store_true", help="Bounded read-only JSON diagnostics (schema 1)")
    wait = commands.add_parser("wait", help="Block until the run's process exits, then print its outcome (read-only)")
    wait.add_argument("run_id")
    wait.add_argument("--timeout", type=int, default=WAIT_SECONDS, help="Seconds; prints state=running and exits 3 when reached")
    cleanup = commands.add_parser("cleanup", help="Clean only owned interrupted resources, preserving restart evidence and assets")
    cleanup.add_argument("run_id")
    sub = commands.add_parser("node", help="Release openbear-node separately: tag node-v<version>, never Latest")
    component_parser(sub, "node")
    component_parser(commands.add_parser("client", help="Release OBd separately: tag client-v<version>, never Latest"), "client")
    return cli


def component_parser(component, kind):
    actions = component.add_subparsers(dest="component_action", required=True)
    version_files = "node/VERSION" if kind == "node" else "client/package.json and client/package-lock.json"
    start = actions.add_parser("start", help=f"Write {version_files}, commit reviewed files and run the component release once")
    start.add_argument("version")
    start.add_argument("--notes", required=True)
    start.add_argument("--files", nargs="*", required=True, help=f"Explicit reviewed paths; automatically includes {version_files}")
    start.add_argument("--repository", default="danger-dream/openbear")
    start.add_argument("--timeout", type=int, default=1800, help="Per-command timeout; not a retry permission")
    start.add_argument("--detach", action="store_true", help="Return once the run has started; follow it with `wait`")
    resume = actions.add_parser("resume", help="Reconcile side effects and continue the same component run")
    resume.add_argument("run_id")
    resume.add_argument("--files", nargs="*", help="Explicitly include corrective files")
    resume.add_argument("--detach", action="store_true", help="Return once the run has resumed; follow it with `wait`")
    if kind == "node":
        start.add_argument("--remote", help="Remote runner JSON; defaults to local .release-remote.json when present")
        start.add_argument("--local", action="store_true", help="Force local Docker execution even when .release-remote.json exists")
        resume.add_argument("--remote", help="Override remote runner JSON for this resumed component run")
        resume.add_argument("--local", action="store_true", help="Switch this resumed component run to local Docker execution")
    else:
        for action in (start, resume):
            action.add_argument("--with-installers", action="store_true", help="Explicitly publish all eight installers, even for a compatible launcher")
            action.add_argument("--node-version", help="Pin this published stable node for new installers")
            action.add_argument("--mac-builder", help="Absolute path of the approved macOS builder adapter (new runtime only)")
            action.add_argument("--mac-public-key", help="Adapter's Ed25519 attestation public key file (base64)")
        verify = actions.add_parser("verify", help="Offline: verify the signed OBd release files against this checkout")
        verify.add_argument("version")
        verify.add_argument("--assets", required=True, type=Path, help="Directory containing exactly the 3 or 13 published files")
        verify.add_argument("--runtime-assets", type=Path, help="For core-only releases: the referenced 13-file runtime release")
    status = actions.add_parser("status", help="Read saved component run state without executing any stage")
    status.add_argument("run_id")
    wait = actions.add_parser("wait", help="Block until the component run's process exits, then print its outcome (read-only)")
    wait.add_argument("run_id")
    wait.add_argument("--timeout", type=int, default=WAIT_SECONDS, help="Seconds; prints state=running and exits 3 when reached")
    cleanup = actions.add_parser("cleanup", help="Clean only this component run's interrupted resources")
    cleanup.add_argument("run_id")



def load_component_release(kind):
    # Imported on demand: other release lines do not depend on OBd tooling.
    if kind == "client":
        if __package__:
            from .release_support import client_release
        else:
            from release_support import client_release
        return client_release
    if __package__:
        from .release_support import node_release
    else:
        from release_support import node_release
    return node_release


def component_state(root, run_id, repo, kind):
    if not load_component_release(kind).RUN_ID_RE.fullmatch(run_id):
        raise ReleaseError(f"Invalid {kind} release run ID")
    value = load(root / run_id / "state.json")
    if value.get("schema") != 1 or value.get("kind") != kind or value.get("runId") != run_id or value.get("repo") != str(repo):
        raise ReleaseError(kind.title() + " release state schema/owner mismatch")
    return value


def component(args, repo, root, argv):
    """All components commit and push the same main under the repository lock."""
    kind = args.action
    module = load_component_release(kind)
    if args.component_action == "verify":
        print(json.dumps(module.verify(repo, args.version, args.assets, args.runtime_assets), ensure_ascii=False, indent=2))
        return 0
    if args.component_action == "status":
        print(json.dumps(component_state(root, args.run_id, repo, kind), ensure_ascii=False, indent=2))
        return 0
    if args.component_action == "wait":
        component_state(root, args.run_id, repo, kind)
        return wait_for(root / args.run_id, lambda: component_state(root, args.run_id, repo, kind), args.timeout)
    root.mkdir(mode=0o700, exist_ok=True)
    if getattr(args, "detach", False):
        if args.component_action == "resume":
            component_state(root, args.run_id, repo, kind)
        return detach(argv, root, getattr(args, "run_id", None), component=kind)
    with (root / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ReleaseError("Another release process owns this repository", code=2) from None
        if args.component_action == "start":
            # Preflight compares published tags; the local development number is not a bound.
            versions.target(args.version, kind.title() + " version")
            old = module.VERSIONING.read(repo)
            for existing in existing_runs(root, kind + "-" + args.version):
                raise ReleaseError(f"{kind.title()} version already has a release run: {existing}; use {kind} status/resume", code=2)
            if args.timeout < 1:
                raise ReleaseError("timeout must be positive")
            notes = Path(args.notes).read_text(encoding="utf-8").rstrip("\r\n") + "\n"
            if not notes.strip():
                raise ReleaseError("Write user-facing release notes before starting")
            remote_cfg = remote_support.load_remote(args.remote, repo, local_only=args.local) if kind == "node" else None
            run_id = kind + "-" + args.version + "-" + uuid.uuid4().hex[:12]
            directory = root / run_id
            value = {"schema": 1, "kind": kind, "runId": run_id, "repository": args.repository, "repo": str(repo),
                     "oldVersion": old, "version": args.version, "notes": notes, "files": sorted(set(args.files)),
                     "python": str(Path(sys.executable).absolute()), "timeout": args.timeout, "createdAt": time.time(),
                     "startsDevelopment": True, "stages": {}}
            if remote_cfg:
                value["remote"] = remote_cfg
            if kind == "client":
                module.configure(value, args, repo)
            directory.mkdir(mode=0o700)
            atomic_json(directory / "state.json", value)
            print(kind.title() + " release run:", run_id, flush=True)
        else:
            value = component_state(root, args.run_id, repo, kind)
            directory = root / args.run_id
            if getattr(args, "files", None):
                value["files"] = sorted(set(value["files"]) | set(args.files))
            if getattr(args, "local", False):
                value.pop("remote", None)
            elif getattr(args, "remote", None):
                value["remote"] = remote_support.load_remote(args.remote, repo)
            if kind == "client" and args.component_action == "resume":
                module.configure(value, args, repo)
            atomic_json(directory / "state.json", value)
        runner_class = module.NodeRunner if kind == "node" else module.ClientRunner
        runner = runner_class(repo, directory, value)
        if args.component_action == "cleanup":
            runner.command.recover_children()
            value["cleanup"] = {**runner.cleanup_owned(), "candidateBranchesRemoved": runner.remove_candidates()}
            runner.state.save()
            runner.report()
            return 0
        old_handler = signal.signal(signal.SIGTERM, lambda _sig, _frame: (_ for _ in ()).throw(KeyboardInterrupt()))
        try:
            runner.run()
        finally:
            signal.signal(signal.SIGTERM, old_handler)
        return 0


def existing_runs(root, prefix):
    """Run IDs of exactly this version (1.2.0 does not match a 1.2.0-beta.1 run)."""
    pattern = re.compile(re.escape(prefix) + r"-[0-9a-f]{12}")
    return sorted(path.parent.name for path in root.glob(prefix + "-*/state.json") if pattern.fullmatch(path.parent.name))


def alive(record) -> bool:
    """pid plus kernel start time, so neither a reused pid nor a look-alike command line
    counts; an exited child its parent has not reaped yet (zombie) is not running."""
    if not record or record.get("finishedAt") or record.get("startTicks") is None:
        return False
    try:
        stat = Path(f"/proc/{record['pid']}/stat").read_text()
    except OSError:
        return False
    return stat[stat.rfind(")") + 2] not in "ZX" and process_ticks(record["pid"]) == record["startTicks"]


def running(directory, value) -> bool:
    invocations = value.get("invocations") or [{}]
    detached = directory / "detached.json"
    return alive(invocations[-1]) or (detached.is_file() and alive(load(detached)))


def outcome(directory, value) -> dict:
    completed = run_completed(value)
    error = value.get("lastError")
    last = (value.get("invocations") or [{}])[-1]
    if running(directory, value):
        state = "running"
    elif completed:
        state = "completed"
    elif error and error.get("exitCode") == 2:
        state = "paused"
    else:
        state = "failed"
    stages = value.get("stages", {})
    return {"runId": value["runId"], "state": state, "completed": completed, "published": bool(value.get("published")), "lastError": error,
            "interrupted": state != "running" and bool(last) and not last.get("finishedAt"),
            "url": (stages.get("publication", {}).get("result") or {}).get("url"),
            "flakyTests": value.get("flakyTests") or {},
            "stages": {name: item.get("status") for name, item in stages.items()}}


def wait_for(directory, read, timeout) -> int:
    """Read-only: poll the saved state until the run's own process is gone or timeout passes."""
    deadline = time.monotonic() + max(0, timeout)
    while running(directory, read()) and time.monotonic() < deadline:
        time.sleep(max(0, min(WAIT_POLL, deadline - time.monotonic())))
    result = outcome(directory, read())
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return WAIT_CODES[result["state"]]


def detach(argv, root, run_id=None, *, component="") -> int:
    """Re-run this command in its own session and return once it owns the run (its
    invocation is saved) or has already exited; `wait` follows it from there."""
    launch = root / "launch"
    launch.mkdir(parents=True, exist_ok=True)
    log = launch / f"{run_id or 'start'}-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}.log"
    args = [sys.executable, str(Path(__file__).resolve()), *[a for a in argv if a != "--detach"]]
    with log.open("ab") as out:
        child = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
    record = {"pid": child.pid, "startTicks": process_ticks(child.pid), "log": str(log), "startedAt": time.time()}
    deadline, saved = time.monotonic() + 60, False
    while child.poll() is None and time.monotonic() < deadline:
        if run_id is None:
            match = re.search(r"^(?:Node release run|Client release run|Release run|Verify run): (\S+)$", log.read_text(errors="replace"), re.M)
            run_id = match[1] if match else None
        state = root / run_id / "state.json" if run_id else None
        if state and state.is_file():
            if not saved:
                atomic_json(root / run_id / "detached.json", record)
                saved = True
            if any(item.get("pid") == child.pid for item in load(state).get("invocations", [])):
                break
        time.sleep(0.2)
    code = child.poll()
    result = {"runId": run_id, "pid": child.pid, "log": str(log), "running": code is None, "exitCode": code}
    if code:
        result["output"] = log.read_text(errors="replace")[-4000:]
    if run_id:
        result["wait"] = f"{sys.executable} scripts/release.py {component + ' ' if component else ''}wait {run_id}"
    print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)
    return code or 0


def run_state(root, run_id, repo):
    if not (versions.RUN_ID_RE.fullmatch(run_id) or VERIFY_RUN_ID_RE.fullmatch(run_id)):
        raise ReleaseError("Invalid release run ID")
    value = load(root / run_id / "state.json")
    if value.get("schema") != 1 or value.get("runId") != run_id or value.get("repo") != str(repo):
        raise ReleaseError("Release state schema/owner mismatch")
    return value


def main(argv=None):
    argv = sys.argv[1:] if argv is None else list(argv)
    args = parser().parse_args(argv)
    repo = Path(args.repo).resolve()
    root = repo / ".release-runs"
    try:
        if args.action in {"node", "client"}:
            return component(args, repo, root, argv)
        if args.action == "wait":
            run_state(root, args.run_id, repo)
            return wait_for(root / args.run_id, lambda: run_state(root, args.run_id, repo), args.timeout)
        if getattr(args, "detach", False):
            if args.action == "resume":
                run_state(root, args.run_id, repo)
            root.mkdir(mode=0o700, exist_ok=True)
            return detach(argv, root, getattr(args, "run_id", None))
        if args.action == "status":
            value = run_state(root, args.run_id, repo)
            if args.summary:
                if __package__:
                    from .release_support.diagnostics import summary
                else:
                    from release_support.diagnostics import summary
                value = summary(root / args.run_id, value)
            print(json.dumps(value, ensure_ascii=False, indent=2))
            return 0
        root.mkdir(mode=0o700, exist_ok=True)
        with (root / "lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ReleaseError("Another release process owns this repository", code=2) from None
            if args.action == "verify":
                if args.timeout < 1:
                    raise ReleaseError("timeout must be positive")
                remote_cfg = remote_support.load_remote(args.remote, repo, local_only=args.local)
                current_ver = version(repo)
                run_id = "verify-" + uuid.uuid4().hex[:12]
                directory = root / run_id
                directory.mkdir(mode=0o700)
                value = {"schema": 1, "kind": "verify", "runId": run_id, "repository": "local/verify", "repo": str(repo),
                         "oldVersion": current_ver, "version": current_ver, "previousVersion": current_ver,
                         "notes": "", "files": [], "python": str(Path(sys.executable).absolute()), "timeout": args.timeout,
                         "environment": environment(args.environment, repo, remote_cfg=remote_cfg),
                         "createdAt": time.time(), "startsDevelopment": False, "stages": {}}
                if remote_cfg:
                    value["remote"] = remote_cfg
                atomic_json(directory / "state.json", value)
                print("Verify run:", run_id, flush=True)
                runner = Runner(repo, directory, value)
                old_handler = signal.signal(signal.SIGTERM, lambda _sig, _frame: (_ for _ in ()).throw(KeyboardInterrupt()))
                try:
                    runner.verify(approved=args.approve_container_cgroup, include_acceptance=args.acceptance)
                finally:
                    signal.signal(signal.SIGTERM, old_handler)
                return 0
            if args.action == "start":
                # Newer than every published v tag is checked against GitHub in preflight;
                # the local version is a development number and no bound.
                versions.target(args.version)
                old = version(repo)
                # A stopped same-version run must be resumed, not replaced.
                for existing in existing_runs(root, args.version):
                    raise ReleaseError(f"Version already has a release run: {existing}; use status/resume", code=2)
                if args.timeout < 1:
                    raise ReleaseError("timeout must be positive")
                notes = Path(args.notes).read_text(encoding="utf-8").rstrip("\r\n") + "\n"
                if not notes.strip():
                    raise ReleaseError("Write user-facing release notes before starting")
                remote_cfg = remote_support.load_remote(args.remote, repo, local_only=args.local)
                run_id = args.version + "-" + uuid.uuid4().hex[:12]
                directory = root / run_id
                directory.mkdir(mode=0o700)
                value = {"schema": 1, "runId": run_id, "repository": args.repository, "repo": str(repo),
                         "oldVersion": old, "version": args.version, "notes": notes, "files": sorted(set(args.files)),
                         "python": str(Path(sys.executable).absolute()), "timeout": args.timeout,
                         "environment": environment(args.environment, repo, remote_cfg=remote_cfg), "createdAt": time.time(),
                         "startsDevelopment": True, "stages": {}}
                if remote_cfg:
                    value["remote"] = remote_cfg
                atomic_json(directory / "state.json", value)
                print("Release run:", run_id, flush=True)
            else:
                if not (versions.RUN_ID_RE.fullmatch(args.run_id) or VERIFY_RUN_ID_RE.fullmatch(args.run_id)):
                    raise ReleaseError("Invalid release run ID")
                directory = root / args.run_id
                value = load(directory / "state.json")
                if value.get("schema") != 1 or value.get("runId") != args.run_id or value.get("repo") != str(repo):
                    raise ReleaseError("Release state schema/owner mismatch")
                if getattr(args, "files", None):
                    value["files"] = sorted(set(value["files"]) | set(args.files))
                if getattr(args, "local", False):
                    value.pop("remote", None)
                    if not getattr(args, "environment", None):
                        value["environment"] = environment(None, repo)
                elif getattr(args, "remote", None):
                    remote_cfg = remote_support.load_remote(args.remote, repo)
                    value["remote"] = remote_cfg
                    if not getattr(args, "environment", None) and remote_cfg and remote_cfg.get("environment"):
                        value["environment"] = environment(None, repo, remote_cfg=remote_cfg)
                if getattr(args, "environment", None):
                    value["environment"] = environment(args.environment)
                atomic_json(directory / "state.json", value)
            runner = Runner(repo, directory, value)
            if args.action == "cleanup":
                runner.command.recover_children()
                value["cleanup"] = {**runner.cleanup_owned(), "candidateBranchesRemoved": runner.remove_candidates()}
                runner.state.save()
                runner.report()
                return 0
            old_handler = signal.signal(signal.SIGTERM, lambda _sig, _frame: (_ for _ in ()).throw(KeyboardInterrupt()))
            try:
                runner.run(approved=args.approve_container_cgroup)
            finally:
                signal.signal(signal.SIGTERM, old_handler)
            return 0
    except ReleaseError as exc:
        print(json.dumps({"error": str(exc), "exitCode": exc.code}, ensure_ascii=False), file=sys.stderr)
        return exc.code
    except KeyboardInterrupt:
        print("Interrupted; inspect status and resume the saved run. No implicit retry.", file=sys.stderr)
        return 130
    except (OSError, ValueError, KeyError) as exc:
        print(json.dumps({"error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
