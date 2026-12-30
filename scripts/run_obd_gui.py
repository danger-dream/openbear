#!/usr/bin/env python3
"""Run one Linux OBd Electron fixture in its own temporary systemd scope."""
from __future__ import annotations

import argparse
import math
import os
import re
import secrets
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

CLIENT = Path(__file__).resolve().parents[1] / "client"
ELECTRON = CLIENT / "node_modules/electron/dist/electron"
BASE_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
TEST_ENV = ("OBD_FIXTURE_DIR", "OBD_TEST_CORE", "OBD_TEST_WEB",
            "OBD_TEST_POINTER", "OBD_TEST_INNER", "OBD_CAPTURE_SITE")
cancelled = 0


def cancel(signum, _frame):
    # Don't raise in Popen/ExitStack: we still need to register and reap children.
    global cancelled
    cancelled = 128 + signum


def status(code: int) -> int:
    return code if code >= 0 else 128 - code


def manager(tool: str) -> list[str]:
    return [tool, "--no-ask-password"] + (["--user"] if os.geteuid() else [])


def run_scope(args: argparse.Namespace, unit: str, work: Path) -> int:
    # A scope execs the child with the caller's credentials and restrictions.
    # Do not let a service manager launch a fresh (possibly privileged) process.
    env = BASE_ENV.copy()
    if os.geteuid():
        env["XDG_RUNTIME_DIR"] = f"/run/user/{os.geteuid()}"
    command = [*manager("systemd-run"), "--scope", "--collect", "--quiet",
               f"--unit={unit}", f"--property=RuntimeMaxSec={math.ceil(args.timeout) + 25}s",
               "--property=TimeoutStopSec=2s", "--", sys.executable, "-I", str(Path(__file__).resolve()),
               "--worker", unit, str(work), str(os.getpid()), str(args.timeout), str(args.case), *args.arguments]
    tests = {k: os.environ[k] for k in TEST_ENV if os.environ.get(k)}
    if args.fixture_dir:
        tests["OBD_FIXTURE_DIR"] = str(args.fixture_dir)
    print(f"OBd GUI: {unit}", file=sys.stderr, flush=True)
    # Only this new child moves into the scope, never the launching shell or service.
    child = subprocess.Popen(command, stdin=subprocess.PIPE, env={**env, **tests}, start_new_session=True)
    try:
        deadline = time.monotonic() + args.timeout + 20
        while child.poll() is None and not cancelled and time.monotonic() < deadline:
            time.sleep(.05)
        # EOF also reaches the worker if the launcher is killed without a handler.
        child.stdin.close()
        try:
            result = status(child.wait(timeout=8))
        except subprocess.TimeoutExpired:
            result = 125
    finally:
        # The leader might have crashed, or Electron might have daemonized helpers.
        # Only stop our unique scope. Already collected units return 5.
        try:
            if (work / "started").exists():
                stop = subprocess.run([*manager("systemctl"), "stop", unit], env=env, capture_output=True, timeout=5)
                if stop.returncode not in (0, 5):
                    raise RuntimeError(f"cannot stop {unit}: {stop.stderr.decode(errors='replace')}")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=2)
    return cancelled or result


def reap(process: subprocess.Popen) -> None:
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=1)


def ready_line(process: subprocess.Popen) -> str:
    with process.stdout as output:
        if select.select([output], [], [], 3)[0]:
            line = output.readline().strip()
            if line:
                return line.decode()
    raise RuntimeError(f"{process.args[0]} failed to start")


def check_cancelled() -> None:
    if cancelled or select.select([sys.stdin], [], [], 0)[0]:
        raise SystemExit(cancelled or 143)


def worker(work: Path, timeout: float, case: Path, arguments: list[str]) -> int:
    env = {**BASE_ENV, "HOME": str(work), "TMPDIR": str(work), "XDG_RUNTIME_DIR": str(work),
           "NO_AT_BRIDGE": "1", "GSETTINGS_BACKEND": "memory"}
    fixture = os.environ.get("OBD_FIXTURE_DIR")
    if fixture:
        if not Path(fixture).is_dir():
            raise RuntimeError("OBD_FIXTURE_DIR must be an existing disposable directory")
    else:
        (work / "fixture").mkdir()
    flags = ["--disable-gpu"]
    if os.geteuid() == 0:
        flags.append("--no-sandbox")  # Electron requires this for an already-root caller.

    # LIFO teardown: Electron, WM (including wait/kill/wait), X server, private bus.
    with ExitStack() as stack:
        def start(command, **kwargs):
            check_cancelled()
            p = subprocess.Popen(command, env=env, stdin=subprocess.DEVNULL, **kwargs)
            stack.callback(reap, p)
            return p

        bus = start(["dbus-daemon", "--session", "--nofork", "--nopidfile", "--print-address=1",
                     f"--address=unix:path={work}/bus"], stdout=subprocess.PIPE)
        env["DBUS_SESSION_BUS_ADDRESS"] = ready_line(bus)
        helpers = [bus]
        if case.name == "lifecycle.cjs" and arguments[-1:] == ["clipboard"]:
            flags += ["--ozone-platform=headless", "--ozone-override-screen-size=1440,900"]
        else:
            while True:
                number = 1000 + secrets.randbelow(30000)
                if not Path(f"/tmp/.X{number}-lock").exists() and not Path(f"/tmp/.X11-unix/X{number}").exists():
                    break
            display = f":{number}"
            auth = work / "Xauthority"
            auth.touch(mode=0o600)
            env.update(DISPLAY=display, XAUTHORITY=str(auth))
            subprocess.run(["xauth", "-q", "source", "-"], env=env, timeout=2, check=True,
                           input=f"add {display} . {secrets.token_hex(16)}\n".encode())
            x = start(["Xvfb", display, "-displayfd", "1", "-screen", "0", "1600x1000x24",
                       "-auth", str(auth), "-nolisten", "tcp", "-noreset"], stdout=subprocess.PIPE)
            if ready_line(x) != str(number):
                raise RuntimeError("unexpected Xvfb display")
            wm = start(["fluxbox"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            helpers += [x, wm]
            deadline = time.monotonic() + 3
            while True:
                check_cancelled()
                probe = subprocess.run(["xprop", "-root", "_NET_SUPPORTING_WM_CHECK"], env=env,
                                       capture_output=True, timeout=1)
                if probe.returncode == 0 and b"window id #" in probe.stdout:
                    break
                if wm.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("Fluxbox failed to start")
                time.sleep(.05)
            flags.append("--ozone-platform=x11")
        env.update({k: os.environ[k] for k in TEST_ENV if k in os.environ})
        env.setdefault("OBD_FIXTURE_DIR", str(work / "fixture"))
        deadline = time.monotonic() + timeout
        app = start([str(ELECTRON), *flags, str(case), *arguments], cwd=CLIENT)
        while True:
            check_cancelled()
            for service in helpers:
                if service.poll() is not None:
                    raise RuntimeError(f"{service.args[0]} exited unexpectedly ({service.returncode})")
            if app.poll() is not None:
                return status(app.returncode)
            if time.monotonic() >= deadline:
                print(f"OBd GUI: timeout after {timeout:g}s", file=sys.stderr)
                return 124
            time.sleep(.05)


def main() -> int:
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, cancel)
    if sys.argv[1:2] == ["--worker"]:
        unit, directory, owner, seconds, case, *arguments = sys.argv[2:]
        work = Path(directory)
        if not (re.fullmatch(r"obd-gui-[0-9a-f]{32}\.scope", unit) and work.parent == Path("/tmp")
                and work.name.startswith(unit + "-")
                and any(line.endswith("/" + unit) for line in Path("/proc/self/cgroup").read_text().splitlines())):
            raise RuntimeError("refusing to run outside the test scope")
        (work / "started").touch()
        try:
            return worker(work, float(seconds), Path(case), arguments)
        finally:
            if os.getppid() != int(owner):
                # The launcher was killed. WM and X have been reaped; ask the manager
                # to collect any detached helpers without waiting on our own scope.
                shutil.rmtree(work)
                subprocess.run([*manager("systemctl"), "--no-block", "stop", unit], timeout=3)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--timeout", type=float, default=120, help="Electron time limit in seconds (default: 120)")
    parser.add_argument("--fixture-dir", type=Path, help="existing disposable directory to keep after the test")
    parser.add_argument("case", type=Path, help="a client/test filename or path to an Electron fixture")
    parser.add_argument("arguments", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if not (0 < args.timeout <= 86400):
        parser.error("--timeout must be positive and at most 86400 seconds")
    if args.case.parent == Path(".") and not args.case.exists():
        args.case = CLIENT / "test" / args.case
    args.case = args.case.resolve()
    if not args.case.is_file():
        parser.error(f"fixture not found: {args.case}")
    if not os.access(ELECTRON, os.X_OK):
        parser.error("install client dependencies with npm ci first")
    if sys.platform != "linux" or not Path("/run/systemd/system").is_dir():
        parser.error("Linux with systemd is required for an isolated GUI test")
    for key in ("OBD_TEST_CORE", "OBD_TEST_WEB", "OBD_FIXTURE_DIR"):
        if os.environ.get(key):
            os.environ[key] = str(Path(os.environ[key]).resolve())
    if args.fixture_dir:
        args.fixture_dir = args.fixture_dir.resolve()
    unit = f"obd-gui-{secrets.token_hex(16)}.scope"
    with tempfile.TemporaryDirectory(prefix=unit + "-", dir="/tmp") as directory:
        return run_scope(args, unit, Path(directory))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        print(f"OBd GUI: {exc}", file=sys.stderr)
        sys.exit(cancelled or 125)
