"""运行中子进程登记表。

OpenBear 当前只有 Bash 工具会拉起子进程。登记表用于：
- /restart 前发现还有命令在跑，提醒确认；
- stop 或 task cancel 时确保子进程组被杀掉，避免孤儿进程。
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import re
import signal
import sys
import time
from dataclasses import dataclass
from pathlib import Path


@dataclass(slots=True)
class ProcessInfo:
    pid: int
    command: str
    started_at: float
    cwd: str
    blocks_restart: bool = True
    chat_id: int = 0
    session_uuid: str = ""
    task_uuid: str = ""
    source: str = ""
    turn_uuid: str = ""
    run_root_turn_uuid: str = ""


_PROCS: dict[int, ProcessInfo] = {}


def register(
    pid: int | None,
    *,
    command: str,
    cwd: str = "",
    blocks_restart: bool = True,
    chat_id: int = 0,
    session_uuid: str = "",
    task_uuid: str = "",
    source: str = "",
    turn_uuid: str = "",
    run_root_turn_uuid: str = "",
) -> None:
    if pid is None:
        return
    _PROCS[pid] = ProcessInfo(
        pid=pid,
        command=command,
        started_at=time.time(),
        cwd=cwd,
        blocks_restart=blocks_restart,
        chat_id=int(chat_id or 0),
        session_uuid=str(session_uuid or ""),
        task_uuid=str(task_uuid or ""),
        source=str(source or ""),
        turn_uuid=str(turn_uuid or ""),
        run_root_turn_uuid=str(run_root_turn_uuid or ""),
    )


def unregister(pid: int | None) -> None:
    if pid is None:
        return
    _PROCS.pop(pid, None)


def active() -> list[ProcessInfo]:
    live: list[ProcessInfo] = []
    for pid, info in list(_PROCS.items()):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            _PROCS.pop(pid, None)
            continue
        except PermissionError:
            pass
        live.append(info)
    return live


def count(*, blocking_only: bool = True) -> int:
    items = active()
    if blocking_only:
        items = [info for info in items if info.blocks_restart]
    return len(items)


def summary(limit: int = 5, *, blocking_only: bool = True) -> str:
    items = active()
    if blocking_only:
        items = [info for info in items if info.blocks_restart]
    if not items:
        return "无"
    lines: list[str] = []
    now = time.time()
    for info in items[:limit]:
        age = int(now - info.started_at)
        cmd = info.command.replace("\n", " ")[:120]
        lines.append(f"PID {info.pid} · {age}s · {cmd}")
    if len(items) > limit:
        lines.append(f"… 还有 {len(items) - limit} 个")
    return "\n".join(lines)


def kill_process_group(pid: int | None) -> None:
    if pid is None:
        return
    try:
        os.killpg(os.getpgid(pid), signal.SIGKILL)
    except ProcessLookupError:
        pass
    except Exception:
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass


def _abandoned_display(proc: Path, session: int) -> bool:
    # Only xvfb-run's disposable Xauthority, never a user's X session. The
    # launcher removes this directory just before terminating its X server.
    if os.getsid(int(proc.name)) != session or (proc / 'exe').readlink().name != 'fluxbox':
        return False
    if (proc / 'cgroup').read_bytes() != Path('/proc/self/cgroup').read_bytes():
        return False
    env = (proc / 'environ').read_bytes().split(b'\0')
    auth = next((v.removeprefix(b'XAUTHORITY=') for v in env if v.startswith(b'XAUTHORITY=')), b'')
    display = next((v.removeprefix(b'DISPLAY=:') for v in env if v.startswith(b'DISPLAY=:')), b'')
    if not display.isdigit() or not re.fullmatch(rb'/tmp/xvfb-run\.[a-zA-Z0-9]+/Xauthority', auth):
        return False
    return not Path(os.fsdecode(auth)).parent.exists() and not Path('/tmp/.X11-unix/X' + display.decode()).exists()


def _reap_display_helpers(session: int) -> None:
    # A legacy launcher can finish before its WM, leaving the latter blocked
    # forever in Xlib. Pin each candidate before verifying ownership; never
    # signal the whole process group or a reused PID.
    import ctypes
    import select
    libc = ctypes.CDLL(None)
    if not hasattr(libc, 'pidfd_open') or not hasattr(libc, 'pidfd_send_signal'):
        return
    group = Path('/proc/self/cgroup').read_text().strip()
    if not group.startswith('0::/') or '\n' in group or '..' in Path(group[3:]).parts:
        return
    members = Path('/sys/fs/cgroup' + group[3:]) / 'cgroup.procs'
    with contextlib.ExitStack() as stack:
        pending = {}
        for name in members.read_text().split():
            pid = int(name)
            with contextlib.suppress(OSError):
                if pid <= 0 or pid == session or os.getsid(pid) != session:
                    continue
                proc = Path('/proc', name)
                fd = libc.pidfd_open(pid, 0)
                if fd < 0:
                    continue
                stack.callback(os.close, fd)
                if (proc / 'exe').readlink().name == 'fluxbox':
                    pending[fd] = proc
        if not pending:
            return
        poll = select.poll()
        for fd in pending:
            poll.register(fd, select.POLLIN)
        deadline = time.monotonic() + .3
        while pending and (remaining := deadline - time.monotonic()) > 0:
            for fd, _ in poll.poll(int(remaining * 1000) + 1):
                poll.unregister(fd)
                pending.pop(fd, None)
        for fd, proc in pending.items():
            with contextlib.suppress(OSError):
                if _abandoned_display(proc, session):
                    libc.pidfd_send_signal(fd, signal.SIGKILL, None, 0)


async def reap_display_helpers(session: int) -> None:
    if sys.platform == 'linux' and session > 0:
        with contextlib.suppress(OSError):
            os.killpg(session, 0)  # normally the shell left no descendants
            await asyncio.to_thread(_reap_display_helpers, session)


def active_for_chat(chat_id: int) -> list[ProcessInfo]:
    target = int(chat_id or 0)
    if not target:
        return []
    return [info for info in active() if int(info.chat_id or 0) == target]


def kill_for_chat(chat_id: int) -> int:
    target = int(chat_id or 0)
    if not target:
        return 0
    killed = 0
    for pid, info in list(_PROCS.items()):
        if int(info.chat_id or 0) != target:
            continue
        kill_process_group(pid)
        _PROCS.pop(pid, None)
        killed += 1
    return killed


def kill_for_task(task_uuid: str) -> int:
    target = str(task_uuid or "").strip()
    if not target:
        return 0
    killed = 0
    for pid, info in list(_PROCS.items()):
        if str(info.task_uuid or "") != target:
            continue
        kill_process_group(pid)
        _PROCS.pop(pid, None)
        killed += 1
    return killed
