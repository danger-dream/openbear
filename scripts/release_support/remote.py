"""Remote Docker execution over SSH + rsync for OpenBear releases.

The local controller remains the single authority for local git history, private
files, GH_TOKEN, GitHub publication and returning to dev.1. The remote host only
receives the exported public source tree (and previous formal assets when needed)
and executes container stages, returning verified outputs and release assets.
"""
from __future__ import annotations

import os
import re
import shlex
from pathlib import Path, PurePosixPath

from .common import ReleaseError, load

HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]*$")
USER_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9._-]*$")
PYTHON_RE = re.compile(r"^[A-Za-z0-9_./+-]+$")
IMAGE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_./:@-]*$")


def validate_environment(env: dict) -> dict:
    if not isinstance(env, dict) or set(env) != {"pythonImages", "systemdImage"} or not isinstance(env["pythonImages"], dict) or set(env["pythonImages"]) != {"311", "312", "313"}:
        raise ReleaseError("Remote environment requires pythonImages 311/312/313 and systemdImage")
    images = list(env["pythonImages"].values()) + [env["systemdImage"]]
    if any(not isinstance(image, str) or not IMAGE_RE.fullmatch(image) for image in images):
        raise ReleaseError("Invalid Docker image reference in remote environment")
    return {"pythonImages": dict(env["pythonImages"]), "systemdImage": env["systemdImage"]}


def validate_remote(raw: dict) -> dict:
    if not isinstance(raw, dict):
        raise ReleaseError("Remote configuration must be a JSON object")
    host = raw.get("host")
    if not isinstance(host, str) or not HOST_RE.fullmatch(host):
        raise ReleaseError("Remote configuration requires a valid host")
    user = raw.get("user", "root")
    if not isinstance(user, str) or not USER_RE.fullmatch(user):
        raise ReleaseError("Remote configuration requires a valid user")
    port = raw.get("port", 22)
    if not isinstance(port, int) or isinstance(port, bool) or not (1 <= port <= 65535):
        raise ReleaseError("Remote port must be an integer between 1 and 65535")
    work_dir = raw.get("workDir")
    if not isinstance(work_dir, str) or not work_dir.startswith("/") or any(ch.isspace() for ch in work_dir):
        raise ReleaseError("Remote workDir must be an absolute POSIX path without whitespace")
    work_posix = PurePosixPath(work_dir)
    if ".." in work_posix.parts or str(work_posix) == "/":
        raise ReleaseError("Remote workDir cannot be / or contain ..")
    python = raw.get("python", "python3")
    if not isinstance(python, str) or not PYTHON_RE.fullmatch(python):
        raise ReleaseError("Remote python executable path is invalid")
    identity = raw.get("identityFile")
    if identity is not None:
        if not isinstance(identity, str) or not identity or any(ch in identity for ch in ("\n", "\r", "\x00")):
            raise ReleaseError("Remote identityFile is invalid")
        identity_path = Path(identity).expanduser()
        if not identity_path.is_file():
            raise ReleaseError(f"Remote identityFile does not exist: {identity}")
        identity = str(identity_path.resolve())
    cfg = {
        "host": host,
        "user": user,
        "port": port,
        "workDir": str(work_posix),
        "python": python,
    }
    if identity is not None:
        cfg["identityFile"] = identity
    if "environment" in raw and raw["environment"] is not None:
        cfg["environment"] = validate_environment(raw["environment"])
    for key in ("stageCpus", "stageWorkers", "nodeCpus"):
        if key in raw and raw[key] is not None:
            val = raw[key]
            if not isinstance(val, int) or isinstance(val, bool) or val < 1:
                raise ReleaseError(f"Remote {key} must be a positive integer")
            cfg[key] = val
    return cfg


def load_remote(path: str | None, repo=None, *, local_only: bool = False) -> dict | None:
    if local_only:
        return None
    if path:
        return validate_remote(load(Path(path).resolve()))
    local = Path(repo) / ".release-remote.json" if repo else None
    if local and local.is_file():
        return validate_remote(load(local))
    return None


def rewrite_prefix(value, old_prefix: str, new_prefix: str, *, skip_keys: set[str] | None = None):
    """Rewrite remote run paths in JSON structures back to local run paths."""
    if isinstance(value, str):
        if value == old_prefix:
            return new_prefix
        if value.startswith(old_prefix + "/"):
            return new_prefix + value[len(old_prefix):]
        return value
    if isinstance(value, list):
        return [rewrite_prefix(item, old_prefix, new_prefix, skip_keys=skip_keys) for item in value]
    if isinstance(value, dict):
        skip = skip_keys or set()
        return {k: (v if k in skip else rewrite_prefix(v, old_prefix, new_prefix, skip_keys=skip)) for k, v in value.items()}
    return value


class RemoteExecutor:
    def __init__(self, config: dict, run_id: str, local_run_dir: Path, command):
        self.config = validate_remote(config)
        self.run_id = run_id
        self.local_run_dir = Path(local_run_dir).resolve()
        self.command = command
        self.work_dir = self.config["workDir"]
        self.remote_run_dir = f"{self.work_dir}/runs/{run_id}"
        self.remote_cache_dir = f"{self.work_dir}/cache"
        self.target = f"{self.config['user']}@{self.config['host']}"

    def ssh_options(self) -> list[str]:
        opts = [
            "-p", str(self.config["port"]),
            "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=15",
            "-o", "ServerAliveInterval=30",
            "-o", "ServerAliveCountMax=6",
            "-o", "StrictHostKeyChecking=accept-new",
        ]
        if self.config.get("identityFile"):
            opts += ["-i", self.config["identityFile"]]
        return opts

    def ssh_command(self, remote_argv: list[str]) -> list[str]:
        return ["ssh", *self.ssh_options(), self.target, shlex.join(remote_argv)]

    def rsync_ssh(self) -> str:
        return "ssh " + " ".join(shlex.quote(x) for x in self.ssh_options())

    def run(self, remote_argv: list[str], label: str, *, timeout: int | None = None, check: bool = True) -> str:
        return self.command(self.ssh_command(remote_argv), label, timeout=timeout, check=check)

    def docker(self, *args: str, label: str = "remote-docker", timeout: int | None = None, check: bool = True) -> str:
        return self.run(["docker", *args], label, timeout=timeout, check=check)

    def ensure_dirs(self, *extra_rel: str) -> None:
        dirs = [self.remote_run_dir, self.remote_cache_dir, *(f"{self.remote_run_dir}/{rel}" for rel in extra_rel)]
        self.run(["mkdir", "-p", *dirs], "remote-mkdir", timeout=60)

    def push_dir(self, local_dir: Path, remote_rel: str, label: str = "remote-push") -> None:
        local_dir = Path(local_dir).resolve()
        if not local_dir.is_dir():
            raise ReleaseError(f"Local directory does not exist for remote sync: {local_dir}")
        dest_dir = f"{self.remote_run_dir}/{remote_rel}"
        self.run(["mkdir", "-p", dest_dir], "remote-mkdir", timeout=60)
        args = ["rsync", "-az", "--delete", "-e", self.rsync_ssh(), str(local_dir) + "/", f"{self.target}:{dest_dir}/"]
        self.command(args, label, timeout=300)

    def push_file(self, local_file: Path, remote_rel: str, label: str = "remote-push-file") -> None:
        local_file = Path(local_file).resolve()
        if not local_file.is_file():
            raise ReleaseError(f"Local file does not exist for remote sync: {local_file}")
        remote_path = f"{self.remote_run_dir}/{remote_rel}"
        parent = str(PurePosixPath(remote_path).parent)
        self.run(["mkdir", "-p", parent], "remote-mkdir", timeout=60)
        args = ["rsync", "-az", "-e", self.rsync_ssh(), str(local_file), f"{self.target}:{remote_path}"]
        self.command(args, label, timeout=120)

    def pull_dir(self, remote_rel: str, local_dir: Path, label: str = "remote-pull", *, delete: bool = False, check: bool = True) -> None:
        local_dir = Path(local_dir).resolve()
        local_dir.mkdir(parents=True, exist_ok=True)
        src = f"{self.target}:{self.remote_run_dir}/{remote_rel}/"
        args = ["rsync", "-az", *(["--delete"] if delete else []), "-e", self.rsync_ssh(), src, str(local_dir) + "/"]
        self.command(args, label, timeout=300, check=check)

    def pull_file(self, remote_rel: str, local_file: Path, label: str = "remote-pull-file", *, check: bool = True) -> None:
        local_file = Path(local_file).resolve()
        local_file.parent.mkdir(parents=True, exist_ok=True)
        src = f"{self.target}:{self.remote_run_dir}/{remote_rel}"
        args = ["rsync", "-az", "-e", self.rsync_ssh(), src, str(local_file)]
        self.command(args, label, timeout=120, check=check)

    def rewrite_paths(self, obj, *, skip_keys: set[str] | None = None):
        return rewrite_prefix(obj, self.remote_run_dir, str(self.local_run_dir), skip_keys=skip_keys)

    def cleanup_run_dir(self) -> None:
        """Remove finished remote run artifacts while preserving the shared remote cache."""
        if not self.remote_run_dir.startswith(self.work_dir + "/runs/"):
            raise ReleaseError("Refusing to clean unexpected remote run directory")
        self.run(["rm", "-rf", "--", self.remote_run_dir], "remote-cleanup-dir", timeout=120, check=False)
