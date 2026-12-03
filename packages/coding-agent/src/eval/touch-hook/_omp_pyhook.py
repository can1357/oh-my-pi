"""Report the files this interpreter is about to change, for the omp host.

``sitecustomize`` in this directory calls :func:`install` when the host puts
the directory first on ``PYTHONPATH``: the embedded shell does for every
program it launches (so a Python that ``uv run``, ``make`` or a script starts
inherits it), the eval kernel for itself. ``PI_TOUCH_SOCK`` names the daemon's
touch channel: a Unix socket on POSIX, a named pipe (``\\\\.\\pipe\\...``) on
Windows. Before this process changes a path, it sends a binary Touch frame
with the path and current ``PI_TOUCH_ID`` over a persistent connection. The daemon
replies with one byte: 1 after the host snapshots the path, or 0 on refusal.
Both variables are read at every change, so eval cells can use distinct IDs
on the same connection. Nothing is reported unless both are set.

``PI_TOUCH_ROOTS`` (the worktree roots, ``os.pathsep`` separated) and
``PI_TOUCH_SKIP`` (directory names, besides the built-in ones) bound what is
reported: a path outside every root, or below a skipped name within its root,
is dropped before any I/O. With ``PI_TOUCH_SYNC=1`` (eval cells) the host may
flush mid-run, so every change is sent, not only a path's first.

What is seen: writing ``open()``/``io.open``/``os.open``,
``os.rename``/``os.replace``, ``os.remove``/``os.unlink``, ``os.truncate``,
``os.link`` and ``shutil.rmtree``. CPython 3.8+ reports them through audit
hooks (PEP 578); elsewhere (Python 2.7 to 3.7, PyPy, GraalPy), whose audit
events are missing or partial, those functions are wrapped instead, which
misses references a module took before this ran. Never seen: what C code
writes through its own ``fopen``, and a relative path given with a directory
descriptor (``dir_fd``).

``_omp_touch.cjs`` speaks the same wire.

Python 2 imports this module too: keep to syntax both understand.
"""

import errno
import io
import os
import re
import struct
import sys
import threading
import time

try:
    import builtins
except ImportError:  # Python 2
    import __builtin__ as builtins

_ROOTS_ENV = "PI_TOUCH_ROOTS"
_SKIP_ENV = "PI_TOUCH_SKIP"
_SYNC_ENV = "PI_TOUCH_SYNC"
_SOCK_ENV = "PI_TOUCH_SOCK"
_ID_ENV = "PI_TOUCH_ID"
# How long a request (or opening a busy pipe) waits for the host.
_TIMEOUT = 2.0
_MAX_PATH_BYTES = 65536
_ROUTE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_TRUNC
# Never commit material, and written by many runs: bytecode caches, git's own
# files, and installed packages (`pip install` writes thousands). The Node/Bun
# logger (`_omp_touch.cjs`) skips the same.
_SKIPPED_PARTS = frozenset(("__pycache__", ".git", "node_modules", "site-packages", "dist-packages"))

if bytes is str:  # Python 2: use native bytes on Unix, Unicode on Windows.
    _MODES = (str, unicode)  # noqa: F821

    def _native(path):
        encoding = sys.getfilesystemencoding() or "utf-8"
        if os.name == "nt" and isinstance(path, bytes):
            return path.decode(encoding)
        if os.name != "nt" and isinstance(path, unicode):  # noqa: F821
            return path.encode(encoding)
        return path

else:
    _MODES = (str,)
    _fspath = getattr(os, "fspath", lambda path: path)

    def _native(path):
        path = _fspath(path)
        return os.fsdecode(path) if isinstance(path, bytes) else path


def _writing(path, mode, flags, dir_fd):
    """`path` as a target when `mode` or `flags` open it for writing."""
    if (isinstance(flags, int) and flags & _WRITE_FLAGS) or (
        isinstance(mode, _MODES) and any(c in mode for c in "wax+")
    ):
        return ((path, dir_fd, False),)
    return ()


def _optional(args, index):
    return args[index] if len(args) > index else None


# What each audited operation is about to change, from its audit arguments, as
# `(path, dir_fd, whole directory)` triples. `shutil.rmtree` gained `dir_fd` in 3.11.
_AUDITED = {
    "open": lambda args: _writing(args[0], args[1], args[2], None),
    "os.rename": lambda args: ((args[0], args[2], True), (args[1], args[3], True)),
    "os.remove": lambda args: ((args[0], args[1], False),),
    "os.truncate": lambda args: ((args[0], None, False),),
    "os.link": lambda args: ((args[1], args[3], False),),
    "shutil.rmtree": lambda args: ((args[0], _optional(args, 1), True),),
}


def _arg(args, kwargs, index, name, default=None):
    return args[index] if len(args) > index else kwargs.get(name, default)


def _opened(args, kwargs):
    return _writing(_arg(args, kwargs, 0, "file"), _arg(args, kwargs, 1, "mode", "r"), None, None)


def _renamed(args, kwargs):
    return (
        (_arg(args, kwargs, 0, "src"), kwargs.get("src_dir_fd"), True),
        (_arg(args, kwargs, 1, "dst"), kwargs.get("dst_dir_fd"), True),
    )


def _removed(args, kwargs):
    return ((_arg(args, kwargs, 0, "path"), kwargs.get("dir_fd"), False),)


# The same, for interpreters without (complete) audit events: the functions
# wrapped, and their targets from the call's arguments.
_WRAPPED = (
    (builtins, "open", _opened),
    (io, "open", _opened),
    (
        os,
        "open",
        lambda args, kwargs: _writing(
            _arg(args, kwargs, 0, "path"), None, _arg(args, kwargs, 1, "flags", 0), kwargs.get("dir_fd")
        ),
    ),
    (os, "rename", _renamed),
    (os, "replace", _renamed),
    (os, "remove", _removed),
    (os, "unlink", _removed),
    (os, "truncate", lambda args, kwargs: ((_arg(args, kwargs, 0, "path"), None, False),)),
    (os, "link", lambda args, kwargs: ((_arg(args, kwargs, 1, "dst"), kwargs.get("dst_dir_fd"), False),)),
)


class _Channel(object):
    """This process's connection to the daemon, reused as the step ID changes."""

    def __init__(self, path):
        self.path = path
        self.conn = None
        self.route = None
        self.prefix = None
        # Only the current route's paths, and only used when the host does not flush mid-run.
        self.seen = set()
        self.failed = False

    def disconnect(self):
        conn = self.conn
        self.conn = None
        _close(conn)


_lock = threading.Lock()
_channel = None
# The scope, parsed once per raw env value: `(root, root + sep)` pairs and the
# skipped names, both `normcase`d.
_roots_key = ""
_roots = ()
_skip_key = ""
_skip = _SKIPPED_PARTS
# Set while this thread reports, so the client's own I/O is not reported.
_busy = threading.local()
_installed = False


def install():
    """Log what this process changes from now on; once per process."""
    global _installed
    if _installed:
        return
    _installed = True
    implementation = getattr(sys, "implementation", None)
    if sys.version_info >= (3, 8) and implementation is not None and implementation.name == "cpython":
        sys.addaudithook(_audit)
    else:
        import shutil

        for owner, name, targets in _WRAPPED + ((shutil, "rmtree", _rmtree_targets),):
            _wrap(owner, name, targets)
    if hasattr(os, "register_at_fork"):
        os.register_at_fork(after_in_child=_after_fork)


def _rmtree_targets(args, kwargs):
    return ((_arg(args, kwargs, 0, "path"), kwargs.get("dir_fd"), True),)


def _wrap(owner, name, targets):
    """Have `owner.name` log what `targets` names before it runs."""
    import functools

    real = getattr(owner, name, None)
    if real is not None:
        setattr(owner, name, functools.update_wrapper(_Logged(real, targets), real))


class _Logged(object):
    """`real`, logging what `targets` names before each call. Not a descriptor, so a class
    attribute holding it stays a plain function, as the built-in it wraps did: pathlib's
    `_NormalAccessor.open = os.open` (Python 3.4 to 3.10) must not receive `self`."""

    def __init__(self, real, targets):
        self._real = real
        self._targets = targets

    def __call__(self, *args, **kwargs):
        _log_targets(self._targets, args, kwargs)
        return self._real(*args, **kwargs)


def _after_fork():
    # Another thread may have held the lock at the fork; the child has only this one.
    global _lock, _channel
    _lock = threading.Lock()
    # Never share the parent's connection: the child opens its own.
    _channel = None


def _audit(event, args):
    targets = _AUDITED.get(event)
    if targets is not None:
        _log_targets(targets, args)


def _log_targets(targets, *args):
    """Log what `targets(*args)` names, unless this thread is logging already."""
    if getattr(_busy, "on", False):
        return
    _busy.on = True
    try:
        channel = os.environ.get(_SOCK_ENV)
        route = os.environ.get(_ID_ENV) if channel else None
        found = targets(*args) if route else ()
        if found:
            with _lock:
                scope = _scope()
                sync = os.environ.get(_SYNC_ENV) == "1"
                for path, dir_fd, _walk in found:
                    _touch(channel, route, path, dir_fd, scope, sync)
    except Exception:
        # An audit hook's exception fails the audited operation; logging never may.
        pass
    finally:
        _busy.on = False


def _scope():
    """`(roots, skip)` as the environment names them now."""
    global _roots_key, _roots, _skip_key, _skip
    raw = os.environ.get(_ROOTS_ENV) or ""
    if raw != _roots_key:
        roots = [os.path.normcase(os.path.abspath(_native(root))) for root in raw.split(os.pathsep) if root]
        _roots = tuple((root, root if root.endswith(os.sep) else root + os.sep) for root in roots)
        _roots_key = raw
    raw = os.environ.get(_SKIP_ENV) or ""
    if raw != _skip_key:
        _skip = _SKIPPED_PARTS.union(os.path.normcase(_native(name)) for name in raw.split(os.pathsep) if name)
        _skip_key = raw
    return _roots, _skip


def _in_scope(path, scope):
    """Whether `path` is inside a root (any, with none) and below no skipped name within it."""
    roots, skip = scope
    key = os.path.normcase(path)
    start = -1 if roots else 0
    for root, prefix in roots:
        if key == root:
            start = len(key)
            break
        if key.startswith(prefix):
            start = len(prefix)
            break
    return start >= 0 and skip.isdisjoint(key[start:].split(os.sep))


def _touch(channel_path, route, path, dir_fd, scope, sync):
    """Have the host snapshot `path` (a directory: every file below it, walked host-side) before it changes."""
    global _channel
    if isinstance(path, int):
        return
    path = _native(path)
    # Before Python 3.13, Windows isabs() also accepts paths rooted on an
    # unspecified drive. Resolve those against the cwd, never against a dir_fd.
    if os.path.isabs(path) and (os.name != "nt" or os.path.splitdrive(path)[0]):
        path = os.path.normpath(path)
    elif dir_fd is None or dir_fd == -1:
        path = os.path.abspath(path)
    else:
        return
    if not _in_scope(path, scope):
        return
    if _channel is None or _channel.path != channel_path:
        if _channel is not None:
            _channel.disconnect()
        _channel = _Channel(channel_path)
    channel = _channel
    if route != channel.route:
        channel.route = route
        channel.failed = not _ROUTE_ID.match(route)
        if not channel.failed:
            channel.prefix = struct.pack("BBB", 1, 1, len(route)) + route.encode("ascii")
        channel.seen.clear()
    if channel.failed or (not sync and path in channel.seen):
        return
    if os.name == "nt":
        raw = path.encode("utf-8")
    else:
        raw = path if isinstance(path, bytes) else os.fsencode(path)
    if not raw or len(raw) > _MAX_PATH_BYTES or b"\0" in raw:
        return
    frame = b"".join((struct.pack("<I", len(channel.prefix) + len(raw)), channel.prefix, raw))
    acknowledged = False
    try:
        deadline = _clock() + _TIMEOUT
        if channel.conn is None:
            channel.conn = _connect(channel_path, deadline)
        # 0 is an explicit refusal, not a connection failure.
        acknowledged = _send(channel.conn, frame, deadline) in (b"\x00", b"\x01")
    except Exception:
        pass
    finally:
        # Interrupts propagate, but a partial frame or late ACK must die with
        # this connection. The operation didn't run, so a retry must report it.
        if not acknowledged:
            channel.disconnect()
    if not acknowledged:
        channel.failed = True
    elif not sync:
        channel.seen.add(path)


def _close(conn):
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass


def _remaining(deadline):
    remaining = deadline - _clock()
    if remaining <= 0:
        raise IOError("touch relay timed out")
    return remaining


if os.name == "nt":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _dword_ptr = ctypes.POINTER(wintypes.DWORD)
    _set_pipe_mode = _kernel32.SetNamedPipeHandleState
    _set_pipe_mode.argtypes = (wintypes.HANDLE, _dword_ptr, _dword_ptr, _dword_ptr)
    _read_pipe = _kernel32.ReadFile
    _write_pipe = _kernel32.WriteFile
    _read_pipe.argtypes = _write_pipe.argtypes = (
        wintypes.HANDLE,
        ctypes.c_void_p,
        wintypes.DWORD,
        _dword_ptr,
        ctypes.c_void_p,
    )
    _PIPE_NOWAIT = wintypes.DWORD(1)
    _PIPE_BUSY = 231
    _NO_PIPE_DATA = 232
    _clock = getattr(time, "monotonic", None) or time.clock

    def _pause(deadline):
        time.sleep(min(0.01, _remaining(deadline)))

    def _connect(path, deadline):
        """Open the pipe without letting a busy or missing daemon stall writes."""
        conn = None
        try:
            while True:
                try:
                    conn = io.open(path, "r+b", buffering=0)
                    break
                except (IOError, OSError) as error:
                    retry = getattr(error, "winerror", None) == _PIPE_BUSY or error.errno in (
                        errno.ENOENT,
                        errno.EINVAL,
                    )
                    if not retry:
                        raise
                    _pause(deadline)
            handle = msvcrt.get_osfhandle(conn.fileno())
            if not _set_pipe_mode(handle, ctypes.byref(_PIPE_NOWAIT), None, None):
                raise ctypes.WinError(ctypes.get_last_error())
            return conn
        except BaseException:
            _close(conn)
            raise

    def _send(conn, frame, deadline):
        """Poll the nonblocking pipe until the ACK arrives or the deadline expires."""
        handle = msvcrt.get_osfhandle(conn.fileno())
        count = wintypes.DWORD()
        while frame:
            if not _write_pipe(handle, frame, len(frame), ctypes.byref(count), None):
                raise ctypes.WinError(ctypes.get_last_error())
            if count.value == len(frame):
                break
            if count.value:
                frame = frame[count.value :]
            _pause(deadline)
        ack = ctypes.create_string_buffer(1)
        while True:
            if _read_pipe(handle, ack, 1, ctypes.byref(count), None):
                return ack[0] if count.value else b""
            error = ctypes.get_last_error()
            if error != _NO_PIPE_DATA:
                raise ctypes.WinError(error)
            _pause(deadline)

else:
    _clock = getattr(time, "monotonic", time.time)

    def _connect(path, deadline):
        """The Unix socket at `path`, connected."""
        import socket

        sock = None
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(_remaining(deadline))
            sock.connect(path)
            return sock
        except BaseException:
            _close(sock)
            raise

    def _send(conn, frame, deadline):
        """Send `frame` and return the ACK byte, or empty bytes on EOF."""
        while frame:
            conn.settimeout(_remaining(deadline))
            sent = conn.send(frame)
            if sent == len(frame):
                break
            if not sent:
                raise IOError("touch relay disconnected")
            frame = memoryview(frame)[sent:]
        conn.settimeout(_remaining(deadline))
        return conn.recv(1)
