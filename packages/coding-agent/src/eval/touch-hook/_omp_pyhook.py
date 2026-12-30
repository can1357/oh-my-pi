"""Report the files this interpreter is about to change, for the omp host.

``sitecustomize`` in this directory calls :func:`install` when the host puts
the directory first on ``PYTHONPATH``: the embedded shell does for every
program it launches (so a Python that ``uv run``, ``make`` or a script starts
inherits it), the eval kernel for itself. ``PI_TOUCH_SOCK`` names the daemon's
touch channel: a Unix socket on POSIX, a named pipe (``\\\\.\\pipe\\...``) on
Windows. Before this process changes a candidate path, it sends a FilteredTouch frame
with the path and current ``PI_TOUCH_ID`` over a persistent connection. The daemon
replies with one byte: 1 if handled, 0 on refusal, or 3 if the parent is ineligible.
The writer skips directories outside a checkout and those the host rejects.
Both variables are read at every change, so eval cells can use distinct IDs
on the same connection. Nothing is reported unless both are set.

Cache, VCS and dependency directory names are also skipped. The host
evaluates Git ignore rules and chooses which files to snapshot. With
``PI_TOUCH_SYNC=1`` (eval cells) the host may flush mid-run, so every
eligible change is sent, not only a path's first.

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
import stat
import struct
import sys
import threading
import time

try:
    import builtins
except ImportError:  # Python 2
    import __builtin__ as builtins

_SYNC_ENV = "PI_TOUCH_SYNC"
_SOCK_ENV = "PI_TOUCH_SOCK"
_ID_ENV = "PI_TOUCH_ID"
# How long a request (or opening a busy pipe) waits for the host.
_TIMEOUT = 2.0
_MAX_PATH_BYTES = 65536
_MAX_DIRECTORIES = 4096
_ROUTE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_TRUNC
# Skip the same bulk-written directories as the Node/Bun hook.
_SKIPPED_PART = re.compile(
    r"(?:^|{0})(?:\.git|\.jj|__pycache__|node_modules|site-packages|dist-packages)(?:{0}|\Z)".format(re.escape(os.sep)),
    re.I if os.name == "nt" else 0,
)
_POSIX_PARENT = re.compile(r"(?:^|/)\.\.(?:/|\Z)")
_POLICY_FILE = re.compile(r"{0}\.git(?:ignore)?(?:{0})?\Z".format(re.escape(os.sep)), re.I if os.name == "nt" else 0)
# A Windows named pipe or device (`\\.\pipe\x`, `\\server\pipe\x`, `\\.\COM1`), but not a file named
# through a drive, volume or share (`\\.\C:\file`). `is_windows_device` in crates/vfs decides the same.
_WINDOWS_DEVICE = re.compile(
    r"\\\\(?:\.\\(?!(?:[a-z]:|volume\{[^\\]*|(?:globalroot\\device\\)?harddiskvolume[^\\]*"
    r"|unc\\[^\\]+\\(?!pipe(?:\\|\Z))[^\\]+)(?:\\|\Z))|(?:\?\\UNC\\)?[^\\]+\\pipe\\)",
    re.I,
)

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
        return ((path, dir_fd),)
    return ()


def _marker(path, dir_fd):
    # Ordinary mkdir/rmdir needs no snapshot; changing a checkout marker changes membership.
    name = os.path.basename(os.path.normpath(_native(path)))
    return ((path, dir_fd),) if os.path.normcase(name) == ".git" else ()


def _optional(args, index):
    return args[index] if len(args) > index else None


# What each audited operation is about to change, from its audit arguments, as
# `(path, dir_fd)` pairs. `shutil.rmtree` gained `dir_fd` in 3.11.
_AUDITED = {
    "open": lambda args: _writing(args[0], args[1], args[2], None),
    "os.rename": lambda args: ((args[0], args[2]), (args[1], args[3])),
    "os.remove": lambda args: ((args[0], args[1]),),
    "os.mkdir": lambda args: _marker(args[0], args[2]),
    "os.rmdir": lambda args: _marker(args[0], args[1]),
    "os.truncate": lambda args: ((args[0], None),),
    "os.link": lambda args: ((args[1], args[3]),),
    "shutil.rmtree": lambda args: ((args[0], _optional(args, 1)),),
}


def _arg(args, kwargs, index, name, default=None):
    return args[index] if len(args) > index else kwargs.get(name, default)


def _opened(args, kwargs):
    return _writing(_arg(args, kwargs, 0, "file"), _arg(args, kwargs, 1, "mode", "r"), None, None)


def _renamed(args, kwargs):
    return (
        (_arg(args, kwargs, 0, "src"), kwargs.get("src_dir_fd")),
        (_arg(args, kwargs, 1, "dst"), kwargs.get("dst_dir_fd")),
    )


def _removed(args, kwargs):
    return ((_arg(args, kwargs, 0, "path"), kwargs.get("dir_fd")),)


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
    (os, "mkdir", lambda args, kwargs: _marker(_arg(args, kwargs, 0, "path"), kwargs.get("dir_fd"))),
    (os, "rmdir", lambda args, kwargs: _marker(_arg(args, kwargs, 0, "path"), kwargs.get("dir_fd"))),
    (os, "truncate", lambda args, kwargs: ((_arg(args, kwargs, 0, "path"), None),)),
    (os, "link", lambda args, kwargs: ((_arg(args, kwargs, 1, "dst"), kwargs.get("dst_dir_fd")),)),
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
        self.directories = {}
        self.policy_changed = False
        self.failed = False

    def forget_policy(self):
        self.directories.clear()
        self.seen.clear()

    def disconnect(self):
        conn = self.conn
        self.conn = None
        _close(conn)


_lock = threading.Lock()
_channel = None
# Set while this thread reports, so the client's own I/O is not reported.
_busy = threading.local()
# This module once installed. The hooks run on its globals after `sitecustomize` takes it out of
# sys.modules, and Python 2 clears the globals of a module it frees.
_installed = None


def install():
    """Log what this process changes from now on; once per process."""
    global _installed
    if _installed is not None:
        return
    _installed = sys.modules[__name__]
    implementation = getattr(sys, "implementation", None)
    if sys.version_info >= (3, 8) and implementation is not None and implementation.name == "cpython":
        sys.addaudithook(_audit)
    else:
        import shutil

        for owner, name, targets in _WRAPPED + ((shutil, "rmtree", _removed),):
            _wrap(owner, name, targets)
    if hasattr(os, "register_at_fork"):
        os.register_at_fork(after_in_child=_after_fork)


def _wrap(owner, name, targets):
    """Have `owner.name` log what `targets` names before it runs."""
    import functools

    real = getattr(owner, name, None)
    if real is not None:
        directory_op = name in ("rename", "replace", "rmtree")
        setattr(owner, name, functools.update_wrapper(_Logged(real, targets, directory_op), real))


class _Logged(object):
    """`real`, logging what `targets` names before each call. Not a descriptor, so a class
    attribute holding it stays a plain function, as the built-in it wraps did: pathlib's
    `_NormalAccessor.open = os.open` (Python 3.4 to 3.10) must not receive `self`."""

    def __init__(self, real, targets, directory_op):
        self._real = real
        self._targets = targets
        self._directory_op = directory_op

    def __call__(self, *args, **kwargs):
        _log_targets(self._directory_op, self._targets, args, kwargs)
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
        _log_targets(event in ("os.rename", "shutil.rmtree"), targets, args)


def _log_targets(directory_op, targets, *args):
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
                sync = os.environ.get(_SYNC_ENV) == "1"
                try:
                    for path, dir_fd in found:
                        _touch(channel, route, path, dir_fd, sync, directory_op)
                finally:
                    # Even a rename's second target was evaluated under pre-mutation rules.
                    if _channel is not None and _channel.policy_changed:
                        _channel.policy_changed = False
                        _channel.forget_policy()
    except Exception:
        # An audit hook's exception fails the audited operation; logging never may.
        pass
    finally:
        _busy.on = False


def _skipped(path):
    """A skipped basename before `..` need not contain the destination."""
    if not _SKIPPED_PART.search(path):
        return False
    if os.name == "nt":
        return True
    if path.endswith("/.."):
        return False
    up = path.rfind("/../")
    return up < 0 or _SKIPPED_PART.search(path, up + 3)


def _remember_directory(directories, directory, eligible):
    if len(directories) >= _MAX_DIRECTORIES and directory not in directories:
        directories.clear()
    directories[directory] = eligible


def _eligible_directory(directories, directory):
    eligible = directories.get(directory)
    if eligible is not None:
        return eligible
    # The logical spelling may not reveal a bulk directory hidden behind a symlink.
    if _SKIPPED_PART.search(directory):
        _remember_directory(directories, directory, False)
        return False
    visited = []
    while True:
        visited.append(directory)
        try:
            mode = os.stat(os.path.join(directory, ".git")).st_mode
            if stat.S_ISDIR(mode) or stat.S_ISREG(mode):
                eligible = True
                break
        except OSError as error:
            if error.errno != errno.ENOENT:
                raise
        parent = os.path.dirname(directory)
        if parent == directory:
            eligible = False
            break
        directory = parent
        eligible = directories.get(directory)
        if eligible is not None:
            break
    for ancestor in reversed(visited):
        _remember_directory(directories, ancestor, eligible)
    return eligible


def _mode(path):
    try:
        return os.lstat(path).st_mode
    except OSError as error:
        if error.errno != errno.ENOENT:
            raise
        return None


def _candidate_parent(directories, path, directory_op):
    """False: skip. None: ambiguous, defer to the host without learning. Otherwise the physical parent."""
    try:
        # The host checks the leaf before ACK 3. Only structural operations can
        # target a checkout directory itself; ordinary writes need just the physical parent.
        mode = _mode(path) if directory_op else None
        if mode is not None:
            if stat.S_ISDIR(mode):
                return None if _eligible_directory(directories, _physical(path)) else False
            if not stat.S_ISREG(mode):
                return None
        immediate = directory = os.path.dirname(path)
        while True:
            try:
                real = _physical(directory)
            except OSError as error:
                # Missing parents may be created by the writer. Never learn a parent hint
                # for the existing ancestor in place of the actual, missing immediate parent.
                if error.errno != errno.ENOENT or os.path.basename(directory) == ".." or _mode(directory) is not None:
                    return None
                parent = os.path.dirname(directory)
                if parent == directory:
                    return None
                directory = parent
                continue
            if not _eligible_directory(directories, real):
                return False
            return real if directory == immediate and (not directory_op or mode is not None) else None
    except OSError:
        return None


def _touch(channel_path, route, path, dir_fd, sync, directory_op):
    """Have the host snapshot `path` (a directory: every file below it, walked host-side) before it changes."""
    global _channel
    if isinstance(path, int):
        return
    path = _native(path)
    # Before Python 3.13, Windows isabs() also accepts paths rooted on an
    # unspecified drive. Resolve those against the cwd, never against a dir_fd.
    absolute = os.path.isabs(path) and (os.name != "nt" or os.path.splitdrive(path)[0])
    if not absolute and dir_fd not in (None, -1):
        # We can't report a path relative to a descriptor, but a metadata mutation
        # through it still invalidates this writer's hints.
        if _channel is not None and os.path.normcase(os.path.basename(os.path.normpath(path))) in (
            ".gitignore",
            ".git",
        ):
            _channel.policy_changed = True
            _channel.forget_policy()
        return
    if os.name != "nt" and _POSIX_PARENT.search(path):
        # Resolve `..` host-side, after following any symlink that precedes it.
        if not absolute:
            path = os.path.join(os.getcwd(), path)
    else:
        path = os.path.normpath(path) if absolute else os.path.abspath(path)
    if os.name == "nt" and _WINDOWS_DEVICE.match(path):
        # Inspecting a pipe opens it, which can take its only instance before the caller connects.
        return
    skip = _skipped(path)
    policy_write = _POLICY_FILE.search(path) and (not skip or not _skipped(os.path.dirname(path)))
    if skip and not policy_write:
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
            channel.prefix = struct.pack("BBB", 1, 10, len(route)) + route.encode("ascii")
        channel.forget_policy()
    if channel.failed:
        return
    if policy_write:
        # Send every .gitignore edit; previous directory hints and ACK 1 file ignores
        # describe the old rules, so neither kind of deduplication can survive the edit.
        channel.policy_changed = True
        channel.forget_policy()
    if skip:
        return
    parent = _candidate_parent(channel.directories, path, directory_op)
    if parent is False:
        return
    key = (parent, os.path.basename(path)) if not sync and parent is not None else None
    if key is not None and key in channel.seen:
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
        ack = _send(channel.conn, frame, deadline)
        acknowledged = ack in (b"\x00", b"\x01", b"\x03")
    except Exception:
        pass
    finally:
        # Interrupts propagate, but a partial frame or late ACK must die with
        # this connection. The operation didn't run, so a retry must report it.
        if not acknowledged:
            channel.disconnect()
    if not acknowledged:
        channel.failed = True
    elif ack == b"\x03" and parent is not None:
        # A symlinked parent might have been retargeted while awaiting the host.
        try:
            if _physical(os.path.dirname(path)) == parent:
                _remember_directory(channel.directories, parent, False)
        except OSError:
            pass  # Parent disappeared; discard the hint, not the next target.
    elif ack == b"\x01" and key is not None:
        channel.seen.add(key)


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

    # Unlike ntpath.realpath on old Python, resolve junctions and symlinks.
    _create_file = _kernel32.CreateFileW
    _create_file.restype = wintypes.HANDLE
    _create_file.argtypes = (
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    )
    _final_path = _kernel32.GetFinalPathNameByHandleW
    _final_path.argtypes = (wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD)
    _kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)

    def _physical(directory):
        # OPEN_EXISTING | FILE_FLAG_BACKUP_SEMANTICS opens directories too.
        handle = _create_file(directory, 0, 7, None, 3, 0x02000000, None)
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            size = _final_path(handle, None, 0, 0)
            if not size:
                raise ctypes.WinError(ctypes.get_last_error())
            buf = ctypes.create_unicode_buffer(size)
            result = _final_path(handle, buf, size, 0)
            if not result or result >= size:
                raise ctypes.WinError(ctypes.get_last_error())
            real = buf.value
            if real.startswith("\\\\?\\UNC\\"):
                return "\\\\" + real[8:]
            return real[4:] if real.startswith("\\\\?\\") else real
        finally:
            _kernel32.CloseHandle(handle)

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

    if sys.version_info >= (3, 10):

        def _physical(directory):
            return os.path.realpath(directory, strict=True)
    else:

        def _physical(directory):
            # Legacy realpath silently returns unresolved spellings for missing paths.
            os.stat(directory)
            return os.path.realpath(directory)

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
