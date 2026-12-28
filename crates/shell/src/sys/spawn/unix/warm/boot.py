# The interpreter side of a warm spare (`warm.rs` documents the protocol).
#
# The spawner starts `python [options] -c <this> PATH '' ...`, PATH being the
# program it executes, with the control socket on fd 3 and the pad variable
# last in the environment. Booted, the spare answers b"R" and waits for one
# job. It applies the job's descriptors,
# directory, umask, ignored signals and per-command variables, answers b"A"
# (or b"D": the spawner then starts the program itself), and on b"G" runs the
# program as CPython's own main would (Modules/main.c, Py_RunMain).
#
# Every name lives inside `_omp_warm`: the program's `__main__` sees none.


def _omp_warm():
    import sys

    main = sys.modules["__main__"]
    pristine = dict(vars(main))
    pristine.pop("_omp_warm", None)
    safe_path = getattr(sys.flags, "safe_path", False) or sys.flags.isolated
    if not safe_path and sys.path[:1] == [""]:
        # `-c` put the spare's directory first; the job's takes its place.
        del sys.path[0]
    startup = {name.partition(".")[0] for name in sys.modules}
    # Since 3.13 the main registers `-c` source for tracebacks: this
    # bootstrap's, under the keys the job's `-c` program will have.
    linecache = sys.modules.get("linecache")
    getattr(linecache, "_interactive_cache", {}).clear()

    import os

    if sys.version_info < (3, 10) or sys.implementation.name != "cpython":
        return
    # Started through a launcher (a version manager's shim), which chose this
    # interpreter for the spare's directory: a job elsewhere may need another.
    if sys.executable and not os.path.samefile(sys.executable, sys.argv[1]):
        return
    import _socket
    import ctypes
    import fcntl
    import io
    import signal
    import stat

    # Standard modules short scripts import, loaded before the job arrives.
    # None reads the environment or starts anything while it is imported.
    for name in (
        "argparse", "base64", "collections", "contextlib", "copy", "csv",
        "dataclasses", "datetime", "enum", "fnmatch", "functools", "glob",
        "hashlib", "importlib", "itertools", "json", "logging", "math",
        "pathlib", "random", "re", "runpy", "shlex", "shutil", "string",
        "struct", "subprocess", "tempfile", "textwrap", "time", "traceback",
        "typing", "urllib.parse",
    ):  # fmt: skip
        try:
            __import__(name)
        except Exception:
            pass

    # What the job's sys.path[0] could shadow: modules a fresh interpreter
    # would import only after that entry exists.
    shadowable = []
    for name in sorted({name.partition(".")[0] for name in sys.modules} - startup):
        spec = getattr(sys.modules.get(name), "__spec__", None)
        if getattr(spec, "origin", None) not in ("built-in", "frozen"):
            shadowable.append(name)

    # Where installs land: a change there (a new `.pth`, a package replaced)
    # makes this interpreter's start-up stale.
    def stamp(path):
        try:
            st = os.stat(path)
        except OSError:
            return None
        return st.st_ino, st.st_mtime_ns

    places = list(sys.path)
    if not sys.flags.no_site:
        import site

        places += site.getsitepackages()
        if site.ENABLE_USER_SITE:
            places.append(site.getusersitepackages())
    marks = [(place, stamp(place)) for place in dict.fromkeys(places)]

    darwin = sys.platform == "darwin"
    libc = ctypes.CDLL(None)
    api = ctypes.pythonapi
    void_p = ctypes.c_void_p
    api.PyRun_SimpleFileExFlags.argtypes = (void_p, ctypes.c_char_p, ctypes.c_int, void_p)
    api.PyRun_AnyFileExFlags.argtypes = (void_p, ctypes.c_char_p, ctypes.c_int, void_p)
    api.PyRun_SimpleStringFlags.argtypes = (ctypes.c_char_p, void_p)
    libc.fdopen.argtypes = (ctypes.c_int, ctypes.c_char_p)
    libc.fdopen.restype = void_p

    class CompilerFlags(ctypes.Structure):
        _fields_ = (("cf_flags", ctypes.c_int), ("cf_feature_version", ctypes.c_int))

    # The strings exec copied, which process listings read (ps, pgrep -f,
    # the session's leftover scan): the job's arguments replace the spare's,
    # and its per-command variables the pad variable. The environment
    # strings follow the argument strings.
    words = [os.fsencode(arg) for arg in sys.orig_argv]
    program = sys.orig_argv[0]
    span = sum(len(word) + 1 for word in words)
    if darwin:
        libc._NSGetArgv.restype = ctypes.POINTER(ctypes.POINTER(void_p))
        c_argv = libc._NSGetArgv().contents
        argv_at = c_argv[0]
        env_at = argv_at + span
        # No more than the variables start-up kept: what it set lives
        # elsewhere, what it unset (the launcher's) follows the pad.
        env_span = sum(len(name) + len(value) + 2 for name, value in os.environb.items())
    else:
        with open("/proc/self/stat", "rb") as file:
            fields = file.read().rpartition(b")")[2].split()
        argv_at = int(fields[45])
        env_at = int(fields[47])
        env_span = int(fields[48]) - env_at
    if not argv_at or ctypes.string_at(argv_at, span) != b"\0".join(words) + b"\0":
        return
    pad = b"~OMP_WARM_PAD"
    strings = ctypes.string_at(env_at, env_span)
    start = (b"\0" + strings).find(b"\0" + pad + b"=")
    end = strings.find(b"\0", start)
    if start < 0 or end < 0:
        return
    pad_at, pad_span = env_at + start, end - start + 1
    comm = None
    if sys.platform.startswith("linux"):
        comm = ctypes.create_string_buffer(16)
        libc.prctl(16, comm, 0, 0, 0)  # PR_GET_NAME

    def retitle(title):
        """Make `title` the argument vector process listings show; False when it does not fit."""
        if len(title) > len(words):
            title = title[: len(words) - 1] + [b" ".join(title[len(words) - 1 :])]
        blob = b"\0".join(title) + b"\0"
        if not darwin:
            if len(blob) > span:
                return False
            ctypes.memmove(argv_at, blob.ljust(span, b"\0"), span)
            return True
        # KERN_PROCARGS2 readers take the spare's argc strings after the NULs
        # that follow the executable path, then the environment: keep
        # exactly that many strings, with the slack in front.
        blob += b"\0" * (len(words) - len(title))
        if len(blob) > span:
            return False
        first = argv_at + span - len(blob)
        ctypes.memmove(argv_at, blob.rjust(span, b"\0"), span)
        at = first
        for slot in range(len(words)):
            c_argv[slot] = at
            at += len(title[slot]) + 1 if slot < len(title) else 1
        libc.setprogname(void_p(first))
        return True

    def rename(name):
        if comm is not None:
            libc.prctl(15, name, 0, 0, 0)  # PR_SET_NAME

    def importer_of(path):
        """PyImport_GetImporter: the importer when `path` is a directory or zip with a __main__."""
        cache = sys.path_importer_cache
        if path in cache:
            return cache[path]
        cache[path] = None
        for hook in sys.path_hooks:
            try:
                found = hook(path)
            except ImportError:
                continue
            cache[path] = found
            return found
        return None

    def dedent(text):
        """_PyUnicode_Dedent (3.14+): drop the longest space/tab indent common to the non-blank lines."""
        lines = text.split("\n")
        common = None
        for line in lines:
            body = line.lstrip(" \t")
            if not body:
                continue
            indent = line[: len(line) - len(body)]
            if not indent:
                return text
            if common is None:
                common = indent
                continue
            size = 0
            for ours, theirs in zip(common, indent):
                if ours != theirs:
                    break
                size += 1
            common = common[:size]
            if not common:
                return text
        if not common:
            return text
        last = len(lines) - 1
        return "\n".join(
            "" if index < last and not line.lstrip(" \t") else line[len(common) :]
            for index, line in enumerate(lines)
        )

    def stderr_write(text):
        if sys.stderr is not None:
            sys.stderr.write(text)

    def finish(failed):
        """Leave as pymain does after a PyRun_* that printed its own error."""
        if not failed:
            return
        last = getattr(sys, "last_exc" if sys.version_info >= (3, 12) else "last_value", None)
        if isinstance(last, KeyboardInterrupt):
            # The run flagged it: Py_RunMain exits by SIGINT once this returns.
            return
        raise SystemExit(1)

    def report(exc):
        """PyErr_Print for `exc`, raised below this frame."""
        tb = exc.__traceback__
        if sys.version_info >= (3, 12):
            sys.last_exc = exc
        sys.last_type, sys.last_value, sys.last_traceback = type(exc), exc, tb
        hook = getattr(sys, "excepthook", None)
        sys.audit("sys.excepthook", hook, type(exc), exc, tb)
        if hook is None:
            stderr_write("sys.excepthook is missing\n")
            sys.__excepthook__(type(exc), exc, tb)
            return
        try:
            hook(type(exc), exc, tb)
        except SystemExit:
            raise
        except BaseException as error:
            stderr_write("Error in sys.excepthook:\n")
            sys.__excepthook__(type(error), error, error.__traceback__)
            stderr_write("\nOriginal exception was:\n")
            sys.__excepthook__(type(exc), exc, tb)

    def exit_sigint():
        """Py_RunMain's exit after an unhandled KeyboardInterrupt: finalize, then die by SIGINT."""
        try:
            import threading

            threading._shutdown()
            import atexit

            atexit._run_exitfuncs()
        except BaseException:
            pass
        for stream in (sys.stdout, sys.stderr):
            try:
                stream.flush()
            except BaseException:
                pass
        signal.signal(signal.SIGINT, signal.SIG_DFL)
        os.kill(os.getpid(), signal.SIGINT)
        os._exit(130)

    def compiler_flags(flags):
        return ctypes.byref(CompilerFlags(flags, sys.version_info.minor))

    def run_file(filename):  # pymain_run_file_obj
        sys.audit("cpython.run_file", filename)
        try:
            fd = os.open(filename, os.O_RDONLY | os.O_CLOEXEC)
        except OSError as error:
            stderr_write(
                "%s: can't open file %r: [Errno %d] %s\n" % (program, filename, error.errno, error.strerror)
            )
            raise SystemExit(2)
        if stat.S_ISDIR(os.fstat(fd).st_mode):
            stderr_write("%s: %r is a directory, cannot continue\n" % (program, filename))
            os.close(fd)
            raise SystemExit(1)
        fp = libc.fdopen(fd, b"rb")
        finish(api.PyRun_SimpleFileExFlags(fp, os.fsencode(filename), 1, compiler_flags(0)) != 0)

    def run_command(text, code):  # pymain_run_command
        sys.audit("cpython.run_command", text)
        register = getattr(sys.modules.get("linecache"), "_register_code", None)
        if register is not None:
            # What _PyRun_SimpleString does with the name the public entry
            # point lacks: the source, for tracebacks.
            source = code.decode("utf-8")
            try:
                register(compile(source, "<string>", "exec", dont_inherit=True), source, "<string>")
            except Exception:
                pass
        finish(api.PyRun_SimpleStringFlags(code, compiler_flags(0x0800)) != 0)  # PyCF_IGNORE_COOKIE

    def run_stdin(fp):  # pymain_run_stdin
        sys.audit("cpython.run_stdin")
        finish(api.PyRun_AnyFileExFlags(fp, b"<stdin>", 0, compiler_flags(0)) != 0)

    def run_module(name, alter_argv):  # pymain_run_module
        sys.audit("cpython.run_module", name)
        try:
            import runpy

            runpy._run_module_as_main(name, alter_argv)
        except SystemExit:
            raise
        except BaseException as exc:
            exc.__traceback__ = exc.__traceback__.tb_next
            report(exc)
            if isinstance(exc, KeyboardInterrupt):
                exit_sigint()
            raise SystemExit(1)

    def stream(fd, name, model):
        """create_stdio: the standard stream over the job's `fd`, configured as start-up configured `model`."""
        try:
            os.fstat(fd)
        except OSError:
            return None
        write = fd != 0
        buffered = not model.write_through
        buffering = -1 if buffered or not write else 0
        buf = io.open(fd, "wb" if write else "rb", buffering, closefd=False)
        raw = buf.raw if buffering else buf
        raw.name = name
        text = io.TextIOWrapper(
            buf, model.encoding, model.errors, "\n", buffered and (raw.isatty() or fd == 2), not buffered
        )
        text.mode = "w" if write else "r"
        return text

    models = (sys.stdin, sys.stdout, sys.stderr)
    ctl = _socket.socket(fileno=3)
    retitle([b"omp: idle interpreter"])
    rename(b"omp-spare")

    def receive():
        """The job's bytes after the length prefix, its descriptors, and whether any were lost."""
        cloexec = getattr(_socket, "MSG_CMSG_CLOEXEC", 0)
        data, ancillary, msg_flags, _ = ctl.recvmsg(1 << 16, _socket.CMSG_SPACE(64 * 4), cloexec)
        fds = []
        for level, kind, payload in ancillary:
            if level == _socket.SOL_SOCKET and kind == _socket.SCM_RIGHTS:
                usable = len(payload) - len(payload) % 4
                fds += [int.from_bytes(payload[at : at + 4], sys.byteorder) for at in range(0, usable, 4)]
        while len(data) < 4 or len(data) < 4 + int.from_bytes(data[:4], "little"):
            more = ctl.recv(1 << 16)
            if not more:
                os._exit(0)
            data += more
        return memoryview(data)[4:], fds, msg_flags & _socket.MSG_CTRUNC

    def take():
        """Apply the job; the program to run, or None to decline."""
        nonlocal ctl
        data, fds, lost = receive()
        at = 0

        def u32():
            nonlocal at
            at += 4
            return int.from_bytes(data[at - 4 : at], "little")

        def blob():
            nonlocal at
            size = u32()
            at += size
            return bytes(data[at - size : at])

        def blobs():
            return [blob() for _ in range(u32())]

        mode = data[0]
        at = 1
        argv = blobs()
        job_words = blobs()
        operand = blob()
        cwd = blob()
        umask = u32()
        ignored = [u32() for _ in range(u32())]
        targets = [u32() for _ in range(u32())]
        closed = [u32() for _ in range(u32())]
        env = [(blob(), blob()) for _ in range(u32())]
        if lost or len(fds) != len(targets):
            return None

        # Descriptors: everything above every target first, so installing one
        # never clobbers another still to be installed.
        floor = max(targets + [3]) + 1
        moved = fcntl.fcntl(ctl.fileno(), fcntl.F_DUPFD_CLOEXEC, floor)
        os.close(ctl.detach())
        ctl = _socket.socket(fileno=moved)
        lifted = [fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, floor) for fd in fds]
        for fd in fds:
            os.close(fd)
        for target, fd in zip(targets, lifted):
            os.dup2(fd, target)
        for fd in lifted:
            os.close(fd)
        for target in closed:
            try:
                os.close(target)
            except OSError:
                pass
        os.chdir(cwd)
        os.umask(umask)
        for number in ignored:
            signal.signal(number, signal.SIG_IGN)
        sys.stdin = sys.__stdin__ = stream(0, "<stdin>", models[0])
        sys.stdout = sys.__stdout__ = stream(1, "<stdout>", models[1])
        sys.stderr = sys.__stderr__ = stream(2, "<stderr>", models[2])
        environb = os.environb
        del environb[pad]
        for name, value in env:
            environb[name] = value
        # The agent's PYTHONUNBUFFERED (`host/python.rs`) is the job's alone:
        # what the job starts inherits nothing. The touch hook's
        # sitecustomize leaves it to this point.
        if environb.get(b"PYTHONUNBUFFERED") == b"2":
            del environb[b"PYTHONUNBUFFERED"]

        if any(stamp(place) != mark for place, mark in marks):
            return None
        argv0 = os.fsdecode(argv[0])
        text = os.fsdecode(operand)
        if mode == 0:  # script
            filename = text if os.path.isabs(text) else os.path.join(os.getcwd(), text)
            if importer_of(filename) is not None:
                path0 = filename

                def run():
                    run_module("__main__", False)
            else:
                path0 = None if safe_path else os.path.dirname(os.path.realpath(argv0))

                def run():
                    run_file(filename)
        elif mode == 1:  # -c
            path0 = None if safe_path else ""
            code = (dedent(text) if sys.version_info >= (3, 14) else text).encode("utf-8")

            def run():
                run_command(text, code)
        elif mode == 2:  # -m
            path0 = None if safe_path else os.getcwd()

            def run():
                run_module(text, True)
        else:  # the program on stdin
            if os.isatty(0):
                return None  # the interactive interpreter
            fp = libc.fdopen(0, b"rb")
            if not fp:
                return None
            path0 = None
            if not safe_path:
                path0 = os.path.dirname(os.path.realpath(argv0)) if os.path.exists(argv0) else ""

            def run():
                run_stdin(fp)

        if path0 is not None:
            directory = path0 or os.curdir
            for name in shadowable:
                if os.path.exists(os.path.join(directory, name + ".py")) or os.path.exists(
                    os.path.join(directory, name, "__init__.py")
                ):
                    return None

        variables = b"".join(name + b"=" + value + b"\0" for name, value in env)
        if len(variables) > pad_span or not retitle(words[:1] + job_words[1:]):
            return None
        ctypes.memmove(pad_at, variables.ljust(pad_span, b"\0"), pad_span)
        rename(comm.value if comm is not None else None)

        def start():
            sys.argv = [os.fsdecode(arg) for arg in argv]
            sys.orig_argv = [program] + [os.fsdecode(word) for word in job_words[1:]]
            if path0 is not None:
                sys.path.insert(0, path0)
            namespace = vars(main)
            namespace.clear()
            namespace.update(pristine)
            run()

        return start

    try:
        ctl.sendall(b"R")
        try:
            job = take()
        except Exception:
            job = None
        ctl.sendall(b"A" if job else b"D")
        if job is None or ctl.recv(1) != b"G":
            os._exit(0)
        ctl.close()
    except BaseException:
        os._exit(0)
    job()


_omp_warm()
