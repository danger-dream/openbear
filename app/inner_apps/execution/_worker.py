"""Standalone CPython worker. Never import this file into the controller."""
import asyncio
import ctypes
import errno
import inspect
import json
import os
import resource
import signal
import sys
from pathlib import Path
from types import ModuleType


def _guard(parent, cpu, memory, restricted):
    libc = ctypes.CDLL(None)
    if not restricted:
        # PR_SET_PDEATHSIG; close the race between spawn and installing it.
        if libc.prctl(1, signal.SIGKILL, 0, 0, 0) or os.getppid() != parent:
            raise RuntimeError
    if libc.prctl(38, 1, 0, 0, 0):  # PR_SET_NO_NEW_PRIVS
        raise RuntimeError
    os.umask(0o077)
    os.nice(5)
    for key, limit in ((resource.RLIMIT_CPU, cpu), (resource.RLIMIT_AS, memory),
                       (resource.RLIMIT_FSIZE, 8 << 20), (resource.RLIMIT_CORE, 0),
                       (resource.RLIMIT_NOFILE, 48), (resource.RLIMIT_NPROC, 0)):
        _, hard = resource.getrlimit(key)
        if hard != resource.RLIM_INFINITY:
            limit = min(limit, hard)
        resource.setrlimit(key, (limit, limit))

    # Single process, including when the service runs as root (NPROC alone
    # would not suffice). Restricted code additionally gets a syscall allowlist.
    sec = ctypes.CDLL('libseccomp.so.2')
    sec.seccomp_init.restype = ctypes.c_void_p
    deny = 0x00050000 | errno.EPERM  # SCMP_ACT_ERRNO
    allow = 0x7FFF0000  # SCMP_ACT_ALLOW
    context = ctypes.c_void_p(sec.seccomp_init(deny if restricted else allow))
    if not context:
        raise RuntimeError
    calls = '''read write close exit exit_group brk mmap munmap mremap mprotect madvise
        readv writev lseek pread64 pwrite64 fstat newfstatat stat lstat statx statfs fstatfs
        access faccessat faccessat2 getdents64 openat open fcntl ioctl getcwd chdir
        readlink readlinkat mkdir mkdirat unlink unlinkat rmdir rename renameat renameat2
        fsync fdatasync ftruncate umask getpid getppid gettid getuid geteuid getgid getegid
        clock_gettime gettimeofday time nanosleep clock_nanosleep getrusage times futex
        rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack getrandom sched_yield
        epoll_create1 epoll_ctl epoll_wait epoll_pwait poll ppoll pselect6 select
        socketpair sendto recvfrom dup dup2 dup3 pipe pipe2 uname sysinfo getrlimit'''
    if not restricted:
        calls = 'clone clone3 fork vfork execve execveat setsid setpgid'
    for name in calls.split():
        nr = sec.seccomp_syscall_resolve_name(name.encode())
        if nr == -1:
            if restricted:
                continue
            raise RuntimeError
        if sec.seccomp_rule_add(context, allow if restricted else deny, nr, 0):
            raise RuntimeError
    if sec.seccomp_load(context):
        raise RuntimeError
    sec.seccomp_release(context)


def _send(kind, value=None):
    data = json.dumps([kind, value], ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()
    if len(data) > 262144:
        raise OverflowError
    _out.write(data + b'\n')
    _out.flush()


class Context:
    def __init__(self, request):
        self.run_id = request['runId']
        self.bindings = request['bindings']
        self.resume = request['resume']

    def progress(self, value, message=None):
        _send('progress', value if message is None else {'value': value, 'message': message})

    def step(self, name, **fields):
        _send('step', {**fields, 'name': name})

    def checkpoint(self, value):
        _send('checkpoint', value)

    def partial(self, value):
        _send('partial', value)

    def wait_for_input(self, message):
        _send('waiting', message)
        raise SystemExit


def _load(code):
    # Fresh work directory per process. The supervisor validates paths before dispatch.
    for name, source in code['files'].items():
        path = Path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(source, encoding='utf-8')
    sys.path.append(os.getcwd())
    module = __import__(code['file'][:-3].replace('/', '.'), fromlist=['*'])
    return getattr(module, code['function'])


def main():
    global _out
    parent, cpu, memory, restricted = map(int, sys.argv[1:])
    _guard(parent, cpu, memory, restricted)
    _out = os.fdopen(os.dup(1), 'wb')
    os.dup2(2, 1)  # ordinary print and tracebacks go to /dev/null
    sdk = sys.modules['ob'] = ModuleType('ob')
    _send('ready', list(sys.version_info[:3]))
    handler = None
    for line in sys.stdin.buffer:
        try:
            request = json.loads(line)
            ctx = Context(request)
            for key in ('run_id', 'bindings', 'progress', 'step', 'resume', 'checkpoint', 'partial', 'wait_for_input'):
                setattr(sdk, key, getattr(ctx, key))
            if handler is None:
                handler = _load(request['code'])
            if request.get('warmup'):
                result = None
            else:
                args = (request['args'], ctx)
                if len(inspect.signature(handler).parameters) < 2:
                    args = args[:len(inspect.signature(handler).parameters)]
                result = handler(*args)
                if inspect.isawaitable(result):
                    result = asyncio.run(result)
            _send('result', result)
        except (ImportError, ModuleNotFoundError):
            _send('error', 'dependency_missing')
            return
        except (OverflowError, MemoryError):
            _send('error', 'resource_limit')
            return
        except Exception:
            _send('error', 'handler_failed')
            return


if __name__ == '__main__':
    main()
