#!/usr/bin/env python3
"""Opt-in live regression test for run_obd_gui.py (Linux, cgroup v2, Electron)."""
from __future__ import annotations

import ctypes
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ENTRY = Path(__file__).with_name("run_obd_gui.py").resolve()
PROBE = """
const {app}=require('electron'), fs=require('node:fs'), path=require('node:path');
const {spawn}=require('node:child_process');
const root=process.env.OBD_FIXTURE_DIR;
app.whenReady().then(()=>{
  // Detached: a process-group kill alone cannot guarantee cleanup.
  const helper=spawn('sleep',['60'],{detached:true,stdio:'ignore'});
  helper.unref();
  const ready=path.join(root,'ready');
  fs.writeFileSync(ready+'.tmp', JSON.stringify({pid:process.pid, worker:process.ppid, helper:helper.pid,
    home:process.env.HOME, display:process.env.DISPLAY, secret:!!process.env.OBD_SECRET_PROBE,
    uid:process.getuid(), gid:process.getgid(), core:process.env.OBD_TEST_CORE, web:process.env.OBD_TEST_WEB,
    argument:process.argv.at(-1)}));
  fs.renameSync(ready+'.tmp',ready);
  setInterval(()=>{
    if(fs.existsSync(path.join(root,'exit')))app.exit(Number(fs.readFileSync(path.join(root,'exit'))));
  },20);
});
"""


def group(pid: int) -> Path:
    rows = Path(f"/proc/{pid}/cgroup").read_text().splitlines()
    return Path("/sys/fs/cgroup") / next(line[4:] for line in rows if line.startswith("0::/"))


def signal_member(pid: int, unit: Path, sig: signal.Signals) -> None:
    # Pin the process before checking membership, never signal by process name.
    # Some standalone Python builds omit the pidfd wrappers.
    libc = ctypes.CDLL(None, use_errno=True)
    fd = os.pidfd_open(pid) if hasattr(os, "pidfd_open") else libc.pidfd_open(pid, 0)
    if fd < 0:
        raise OSError(ctypes.get_errno(), "pidfd_open")
    try:
        if group(pid) != unit or not unit.match("obd-gui-*.scope"):
            raise RuntimeError("unexpected test cgroup")
        if hasattr(signal, "pidfd_send_signal"):
            signal.pidfd_send_signal(fd, sig)
        elif libc.pidfd_send_signal(fd, sig, None, 0) < 0:
            raise OSError(ctypes.get_errno(), "pidfd_send_signal")
    finally:
        os.close(fd)


def exercise(mode: str, expected: int, root: Path) -> None:
    parent = group(os.getpid())
    case = root / "probe case.cjs"
    case.write_text(PROBE)
    fixture = root / "test data"
    fixture.mkdir()
    env = {"PATH": "/usr/bin:/bin", "OBD_SECRET_PROBE": "do-not-forward",
           "OBD_TEST_CORE": str(root / "test core.asar"), "OBD_TEST_WEB": str(root / "web")}
    timeout = "2" if mode == "timeout" else "15"
    command = [sys.executable, str(ENTRY), "--timeout", timeout, "--fixture-dir", str(fixture),
               str(case), "literal $HOME %u"]
    with subprocess.Popen(command, env=env) as child:
        try:
            deadline = time.monotonic() + 10
            while not (fixture / "ready").exists():
                assert child.poll() is None and time.monotonic() < deadline, f"{mode}: startup failed"
                time.sleep(.02)
            info = json.loads((fixture / "ready").read_text())
            assert not info["secret"] and info["argument"] == "literal $HOME %u"
            assert info["core"] == env["OBD_TEST_CORE"] and info["web"] == env["OBD_TEST_WEB"]
            assert (info["uid"], info["gid"]) == (os.getuid(), os.getgid())
            unit = group(info["pid"])
            assert unit != parent and unit.match("obd-gui-*.scope")
            assert group(child.pid) == group(os.getpid()) == parent
            assert group(info["worker"]) == group(info["helper"]) == unit
            members = {}
            for pid in (unit / "cgroup.procs").read_text().split():
                try:
                    name = Path(f"/proc/{pid}/comm").read_text().strip()
                    members[name] = int(pid)
                    if name in {"Xvfb", "fluxbox", "dbus-daemon"}:
                        assert b"OBD_SECRET_PROBE=" not in Path(f"/proc/{pid}/environ").read_bytes()
                except FileNotFoundError:
                    pass  # short-lived Chromium helpers
            assert {"Xvfb", "fluxbox", "dbus-daemon", "electron"} <= members.keys()
            if mode == "cancel":
                child.terminate()
            elif mode == "launcher":
                child.kill()
            elif mode in ("crash", "worker"):
                signal_member(info["pid" if mode == "crash" else "worker"], unit, signal.SIGKILL)
            elif mode != "timeout":
                if mode == "stuck-wm":
                    signal_member(members["fluxbox"], unit, signal.SIGSTOP)
                (fixture / "exit").write_text(str(expected))
                if mode == "stuck-wm":
                    time.sleep(.4)
                    assert not Path(f"/proc/{info['pid']}").exists()
                    assert group(members["fluxbox"]) == group(members["Xvfb"]) == unit, "X closed before WM wait"
            code = child.wait(timeout=12)
            assert code == expected, (mode, code, expected)
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=15)
    if mode == "launcher":
        # SIGKILL does not give the launcher a chance to wait on the worker.
        deadline = time.monotonic() + 8
        while unit.exists() and time.monotonic() < deadline:
            time.sleep(.05)
    assert not unit.exists() and not Path(info["home"]).exists()
    display = info["display"].removeprefix(":")
    assert not Path(f"/tmp/.X{display}-lock").exists()
    assert not Path(f"/tmp/.X11-unix/X{display}").exists()
    assert group(os.getpid()) == parent
    print(f"{mode}: exit={code}, scope, display and temporary home gone", flush=True)


if __name__ == "__main__":
    for scenario, result in (("success", 0), ("failure", 37), ("timeout", 124), ("cancel", 143),
                             ("crash", 137), ("stuck-wm", 0), ("worker", 137), ("launcher", -9)):
        with tempfile.TemporaryDirectory(prefix="obd-probe-", dir="/tmp") as directory:
            exercise(scenario, result, Path(directory))
